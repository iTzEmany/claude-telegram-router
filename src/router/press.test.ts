import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import {
  checkWant,
  createPresser,
  formFromPane,
  shows,
  type Want,
} from "./press.ts";
import type { Session } from "./registry.ts";
import type { TerminalDeps } from "./terminal.ts";

let root: string;
beforeEach(() => {
  root = tmpDir("press-");
  for (const pid of [300, 400]) mkdirSync(join(root, String(pid)));
  writeFileSync(join(root, "300", "stat"), "300 (bash) S 1 0 0");
  writeFileSync(
    join(root, "400", "stat"),
    "400 (claude) S 300 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0",
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sess = (): Session => ({
  claudePid: 400,
  projectDir: "/p",
  tmuxSocket: "/tmp/s",
  tmuxPane: "%3",
  identity: { starttime: 777 },
  conn: { id: 1, send() {}, close() {} },
  threadId: 1,
  topicName: "t",
  startedAt: 0,
  lastActivity: 0,
});
const fx = (n: string) =>
  readFileSync(
    join(import.meta.dir, "fixtures", "dialog", `${n}-80.txt`),
    "utf8",
  );

// A tiny model of Claude Code's dialog (spike facts), rendered the way parseDialog reads it.
type Q = {
  header: string;
  question: string;
  multi: boolean;
  options: string[];
};
const RULE = "─".repeat(40);
class Sim {
  qi = 0;
  cursor = 0;
  editing = false;
  otherOpen = false; // multi-select: the digit checked the free-text row
  doneTabs: number[] = []; // extra tabs drawn as done
  wrap = 0; // a free text wraps after this many columns (0: never)
  text = "";
  checks: boolean[] = [];
  answers: string[] = [];
  closed = false;
  review = false;
  override: string | null = null;
  keys: string[] = [];
  constructor(public qs: Q[]) {}
  get q() {
    return this.qs[this.qi] as Q;
  }
  get other() {
    return this.q.options.length; // 0-based index of the free-text row
  }
  // arriving on a question that was answered before: its answer is still there
  private load() {
    this.cursor = 0;
    this.editing = false;
    this.otherOpen = false;
    this.text = "";
    this.checks = [];
    const a = this.answers[this.qi];
    if (a === undefined || this.qi >= this.qs.length) return;
    const q = this.q;
    if (!q.multi) {
      if (!q.options.includes(a)) this.text = a;
      return;
    }
    const parts = a.split(", ");
    this.checks = q.options.map((o) => parts.includes(o));
    this.text = parts.filter((x) => !q.options.includes(x)).join(", ");
  }
  private advance(answer: string) {
    this.answers[this.qi] = answer;
    this.qi++;
    this.load();
    if (this.qi === this.qs.length) {
      if (this.qs.length === 1) this.closed = true;
      else this.review = true;
    }
  }
  key(k: string) {
    this.keys.push(k);
    if (k === "Left") {
      const multiNext =
        !this.review && this.q.multi && this.cursor === this.other + 1;
      if (this.review) {
        this.review = false;
        this.qi = this.qs.length - 1;
        this.load();
      } else if (this.qi > 0 && !this.editing && !multiNext) {
        this.qi--;
        this.load();
      }
      return;
    }
    if (this.review) {
      if (k === "Down") this.cursor = 1;
      if (k === "Enter" && this.cursor === 0) this.closed = true;
      return;
    }
    const q = this.q;
    if (/^\d$/.test(k)) {
      const i = Number(k) - 1;
      if (i === this.other) {
        if (q.multi) this.otherOpen = true;
        else {
          this.editing = true;
          this.cursor = i;
        }
      } else if (q.multi) this.checks[i] = !this.checks[i];
      else this.advance(q.options[i] as string);
    } else if (k === "Up") this.cursor = Math.max(0, this.cursor - 1);
    else if (k === "Down")
      this.cursor = Math.min(
        this.cursor + 1,
        q.multi ? this.other + 1 : this.other,
      );
    else if (k === "Enter") {
      if (this.editing) {
        this.editing = false;
        if (q.multi) this.cursor = this.other + 1;
        else this.advance(this.text);
      } else if (q.multi && this.cursor === this.other + 1) {
        const picked = q.options.filter((_, i) => this.checks[i]);
        this.advance([...picked, ...(this.text ? [this.text] : [])].join(", "));
      }
    } else if (k === "Escape") this.closed = true;
  }
  type(t: string) {
    if (this.editing || this.otherOpen) {
      this.text = t;
      this.editing = true;
      this.cursor = this.other;
    }
  }
  pane(): string {
    if (this.override !== null) return this.override;
    if (this.closed) return fx("F-idle");
    const n = this.qs.length;
    const tabs =
      n === 1
        ? `  Ask · ${this.qs[0]?.header}`
        : `  Ask  ${this.qs
            .map(
              (x, i) =>
                `${x.header}${this.answers[i] !== undefined || this.doneTabs.includes(i) ? " ✔" : ""}`,
            )
            .join("   ")}   Submit`;
    const body: string[] = [];
    let footer: string;
    if (this.review) {
      body.push(
        ...this.qs.map((x, i) => `  ${x.header}:  ${this.answers[i]}`),
        "",
      );
      body.push(`  ${this.cursor === 0 ? "❯ " : "  "}1. Submit answers`);
      body.push(`  ${this.cursor === 1 ? "❯ " : "  "}2. Cancel`);
      footer = "↑/↓ to navigate · ←/→ to switch · enter to select";
    } else {
      const q = this.q;
      body.push(`  ${q.question}`);
      const labels = [...q.options, this.text || "Type something else"];
      labels.forEach((l0, i) => {
        const was = this.answers[this.qi];
        const l = !q.multi && was !== undefined && l0 === was ? `${l0} ✔` : l0;
        const box = q.multi
          ? `[${this.checks[i] || (i === this.other && (this.text || this.otherOpen)) ? "✔" : " "}] `
          : "";
        const k =
          this.wrap && l.length > this.wrap
            ? l.lastIndexOf(" ", this.wrap)
            : -1;
        const [first, rest] = k > 0 ? [l.slice(0, k), l.slice(k + 1)] : [l, ""];
        body.push(
          `  ${this.cursor === i ? "❯ " : "  "}${i + 1}. ${box}${first}`,
        );
        if (rest) body.push(`       ${rest}`);
        if (i < q.options.length) body.push(`       desc ${i + 1}`);
      });
      if (q.multi)
        body.push(
          `  ${this.cursor === this.other + 1 ? "❯ " : "  "}   ${n === 1 ? "Submit" : "Next"}`,
        );
      // real: the cursor passing the multi free-text row draws the edit footer though nothing is typed
      const passing =
        q.multi && this.cursor === this.other && !this.text && !this.otherOpen;
      const edit =
        this.editing || passing ? " · ctrl+g to edit in VS Code" : "";
      footer = passing
        ? `enter to confirm${edit}`
        : this.editing
          ? `${q.multi ? "enter to confirm" : "enter to submit"}${edit}`
          : q.multi
            ? this.cursor === this.other + 1
              ? "↑/↓ to navigate · enter to confirm"
              : `↑/↓ to navigate · ${n > 1 ? "←/→ to switch · " : ""}space to toggle`
            : `↑/↓ to navigate · ${n > 1 ? "←/→ to switch · " : ""}enter to select`;
    }
    return [
      "❯ prompt",
      RULE,
      tabs,
      "",
      ...body,
      "",
      `  ${footer} · esc to cancel`,
    ].join("\n");
  }
}

// Fake tmux over either a Sim or a list of captures (each capture consumes one; the last repeats).
function mk(
  src: Sim | string[],
  o: { onKey?: (n: number) => void; sleepMs?: number } = {},
) {
  const sent: string[][] = [];
  let caps = 0;
  const clock = { t: 0 };
  const deps: TerminalDeps = {
    procRoot: root,
    home: join(root, "home"),
    isLive: () => true,
    now: () => clock.t,
    run: async (argv) => {
      if (argv.includes("display-message")) return "300\n";
      if (argv.includes("capture-pane")) {
        if (src instanceof Sim) return src.pane();
        return src[Math.min(caps++, src.length - 1)] ?? "";
      }
      const tail = argv.slice(argv.indexOf("%3") + 1);
      sent.push(tail);
      if (src instanceof Sim) {
        if (tail[0] === "-l") src.type(tail[2] as string);
        else src.key(tail[0] as string);
      }
      o.onKey?.(sent.length);
      return "";
    },
  };
  const presser = createPresser({
    terminal: deps,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  return { presser, sent };
}

const Q_TOP: Q = {
  header: "Toppings",
  question: "Pick toppings?",
  multi: true,
  options: ["Cheese", "Ham", "Olives", "Basil"],
};
const Q_SIZE: Q = {
  header: "Size",
  question: "Pick size?",
  multi: false,
  options: ["Small", "Medium", "Large"],
};
const Q_FRUIT: Q = {
  header: "Fruit",
  question: "Pick a fruit?",
  multi: false,
  options: ["Apple", "Pear", "Plum"],
};
const want = (qs: Q[], answers: Want["answers"]): Want => ({
  questions: qs.map((q) => ({
    question: q.question,
    header: q.header,
    multiSelect: q.multi,
    options: q.options,
  })),
  answers,
});

describe("answer", () => {
  test("A: one single question, real fixtures: one digit, then the dialog is gone", async () => {
    const { presser, sent } = mk([
      fx("A-initial"),
      fx("A-initial"),
      fx("A-after"),
    ]);
    const w: Want = {
      questions: [
        {
          question: "Pick a color?",
          header: "Color",
          multiSelect: false,
          options: ["Red", "Green", "Blue"],
        },
      ],
      answers: [{ kind: "options", idx: [1] }],
    };
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sent).toEqual([["2"]]);
  });

  test("bottom rule and `│ ` question gutter: the tap presses", async () => {
    const { presser, sent } = mk([
      fx("R-single"),
      fx("R-single"),
      fx("A-after"),
    ]);
    const w: Want = {
      questions: [
        {
          question: "Pick a color?",
          header: "Color",
          multiSelect: false,
          options: ["Red", "Green", "Blue"],
        },
      ],
      answers: [{ kind: "options", idx: [1] }],
    };
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sent).toEqual([["2"]]);
  });

  test("padded dialog (CC 2.1.352): Red then Small, review, closed", async () => {
    const f = (n: string) =>
      readFileSync(
        join(import.meta.dir, "fixtures", "dialog", `${n}-190.txt`),
        "utf8",
      );
    const rep = (s: string, n: number) => Array<string>(n).fill(s);
    const { presser, sent } = mk([
      ...rep(f("P-q1"), 2),
      ...rep(f("P-q2"), 2),
      ...rep(f("P-review"), 2),
      ...rep(fx("F-idle"), 3),
    ]);
    const opts = (o: string[]) => ({
      multiSelect: false,
      options: o,
    });
    const w: Want = {
      questions: [
        {
          question: "Pick a color?",
          header: "Color",
          ...opts(["Red", "Green", "Blue"]),
        },
        {
          question: "Pick a size?",
          header: "Size",
          ...opts(["Small", "Large"]),
        },
      ],
      answers: [
        { kind: "options", idx: [0] },
        { kind: "options", idx: [0] },
      ],
    };
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sent).toEqual([["1"], ["1"], ["Enter"]]);
  });

  test("B: multi + single + review, one verified key at a time", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser, sent } = mk(sim);
    const w = want(
      [Q_TOP, Q_SIZE],
      [
        { kind: "options", idx: [2, 0] },
        { kind: "options", idx: [1] },
      ],
    );
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sim.keys).toEqual([
      "1",
      "3",
      "Down",
      "Down",
      "Down",
      "Down",
      "Down",
      "Enter",
      "2",
      "Enter",
    ]);
    expect(sim.answers).toEqual(["Cheese, Olives", "Medium"]);
    expect(sent.length).toBe(10);
  });

  test("a wrong box is unchecked before moving on", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    sim.checks = [false, true];
    const { presser } = mk(sim);
    const w = want(
      [Q_TOP, Q_SIZE],
      [
        { kind: "options", idx: [0] },
        { kind: "options", idx: [0] },
      ],
    );
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sim.keys.slice(0, 2)).toEqual(["1", "2"]);
    expect(sim.answers).toEqual(["Cheese", "Small"]);
  });

  test("C: free text on a single question", async () => {
    const sim = new Sim([Q_FRUIT]);
    const { presser, sent } = mk(sim);
    const w = want([Q_FRUIT], [{ kind: "other", text: "hello world" }]);
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sent).toEqual([["4"], ["-l", "--", "hello world"], ["Enter"]]);
    expect(sim.answers).toEqual(["hello world"]);
  });

  test("B2: multi free text (Enter to Next, Enter again) then a single", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser } = mk(sim);
    const w = want(
      [Q_TOP, Q_SIZE],
      [
        { kind: "other", text: "extra" },
        { kind: "options", idx: [2] },
      ],
    );
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sim.keys).toEqual(["5", "Enter", "Enter", "3", "Enter"]);
    expect(sim.answers).toEqual(["extra", "Large"]);
  });

  test("review that differs from the want is not submitted", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser } = mk(sim, {
      onKey: () => {
        if (sim.review) sim.answers[1] = "Small"; // Claude shows something else than we chose
      },
    });
    const w = want(
      [Q_TOP, Q_SIZE],
      [
        { kind: "options", idx: [0] },
        { kind: "options", idx: [1] },
      ],
    );
    expect(await presser.answer(sess(), w)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(sim.closed).toBe(false);
  });

  test("not the same form (other options / other question) sends nothing", async () => {
    for (const w of [
      want(
        [{ ...Q_FRUIT, options: ["Apple", "Pear", "Fig"] }],
        [{ kind: "options", idx: [0] }],
      ),
      want(
        [{ ...Q_FRUIT, question: "Pick a veg?" }],
        [{ kind: "options", idx: [0] }],
      ),
      want([{ ...Q_FRUIT, header: "Veg" }], [{ kind: "options", idx: [0] }]),
    ]) {
      const { presser, sent } = mk(new Sim([Q_FRUIT]));
      expect(await presser.answer(sess(), w)).toEqual({
        ok: false,
        reason: "mismatch",
      });
      expect(sent).toEqual([]);
    }
  });

  test("part-way at Q2 with the same earlier answer: goes back, answers again", async () => {
    const sim = new Sim([Q_FRUIT, Q_SIZE]);
    sim.qi = 1;
    sim.answers = ["Apple"];
    const { presser } = mk(sim);
    expect(
      await presser.answer(sess(), want([Q_FRUIT, Q_SIZE], [opt(0), opt(1)])),
    ).toEqual({ ok: true });
    expect(sim.keys).toEqual(["Left", "1", "2", "Enter"]);
  });

  test("part-way with a different earlier answer: replaced", async () => {
    const sim = new Sim([Q_FRUIT, Q_SIZE]);
    sim.qi = 1;
    sim.answers = ["Pear"];
    const { presser } = mk(sim);
    expect(
      await presser.answer(sess(), want([Q_FRUIT, Q_SIZE], [opt(0), opt(1)])),
    ).toEqual({ ok: true });
    expect(sim.answers).toEqual(["Apple", "Medium"]);
    expect(sim.keys[0]).toBe("Left");
  });

  test("from the review with one wrong answer: goes back to Q1, ok", async () => {
    const sim = new Sim([Q_FRUIT, Q_SIZE]);
    sim.qi = 2;
    sim.review = true;
    sim.answers = ["Apple", "Large"];
    const { presser } = mk(sim);
    expect(
      await presser.answer(sess(), want([Q_FRUIT, Q_SIZE], [opt(0), opt(1)])),
    ).toEqual({ ok: true });
    expect(sim.keys.slice(0, 2)).toEqual(["Left", "Left"]);
    expect(sim.answers).toEqual(["Apple", "Medium"]);
    expect(sim.closed).toBe(true);
  });

  test("multi as Q1 with a wrong box already checked: corrected", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    sim.qi = 1;
    sim.answers = ["Ham"];
    const { presser } = mk(sim);
    expect(
      await presser.answer(sess(), want([Q_TOP, Q_SIZE], [opt(0), opt(1)])),
    ).toEqual({ ok: true });
    expect(sim.keys.slice(0, 3)).toEqual(["Left", "1", "2"]);
    expect(sim.answers).toEqual(["Cheese", "Medium"]);
  });

  test("edit mode at Q2 with the wanted text already typed: completes in place", async () => {
    const sim = new Sim([Q_FRUIT, Q_SIZE]);
    sim.qi = 1;
    sim.answers = ["Apple"];
    sim.editing = true;
    sim.text = "hello";
    sim.cursor = sim.other;
    const { presser } = mk(sim);
    const w = want(
      [Q_FRUIT, Q_SIZE],
      [opt(0), { kind: "other", text: "hello" }],
    );
    expect(await presser.answer(sess(), w)).toEqual({ ok: true });
    expect(sim.keys).toEqual(["Enter", "Enter"]);
  });

  describe("multi retry starting on the free-text row (edit footer, nothing typed)", () => {
    const onRow = () => {
      const sim = new Sim([Q_TOP, Q_SIZE]);
      sim.cursor = sim.other;
      return sim;
    };
    const noDigitOnRow = (sim: Sim, n: number) =>
      expect(sim.keys.slice(0, n).some((k) => /^\d$/.test(k))).toBe(false);

    test("right boxes: Down to Next, then on", async () => {
      const sim = onRow();
      sim.checks = [true];
      const { presser } = mk(sim);
      expect(
        await presser.answer(sess(), want([Q_TOP, Q_SIZE], [opt(0), opt(1)])),
      ).toEqual({ ok: true });
      expect(sim.keys).toEqual(["Down", "Enter", "2", "Enter"]);
    });

    test("a wrong box: Up first, then the digit", async () => {
      const sim = onRow();
      sim.checks = [false, true];
      const { presser } = mk(sim);
      expect(
        await presser.answer(sess(), want([Q_TOP, Q_SIZE], [opt(0), opt(1)])),
      ).toEqual({ ok: true });
      expect(sim.keys[0]).toBe("Up");
      noDigitOnRow(sim, 1);
      expect(sim.answers).toEqual(["Cheese", "Medium"]);
    });

    test("a free text wanted: Up first, then the free-text digit", async () => {
      const sim = onRow();
      const { presser } = mk(sim);
      expect(
        await presser.answer(
          sess(),
          want([Q_TOP, Q_SIZE], [{ kind: "other", text: "extra" }, opt(1)]),
        ),
      ).toEqual({ ok: true });
      expect(sim.keys.slice(0, 2)).toEqual(["Up", "5"]);
      expect(sim.answers).toEqual(["extra", "Medium"]);
    });
  });

  test("a Left that changes nothing: timeout, no digit sent", async () => {
    const sim = new Sim([Q_FRUIT, Q_SIZE]);
    sim.qi = 1;
    sim.answers = ["Apple"];
    const { presser, sent } = mk([sim.pane()]);
    expect(
      await presser.answer(sess(), want([Q_FRUIT, Q_SIZE], [opt(0), opt(1)])),
    ).toEqual({ ok: false, reason: "timeout" });
    expect(sent).toEqual([["Left"]]);
  });

  test("bad want: wrong count, bad index, bad text, nothing sent", async () => {
    const { presser, sent } = mk(new Sim([Q_FRUIT]));
    const base = want([Q_FRUIT], [{ kind: "options", idx: [0] }]);
    expect(await presser.answer(sess(), { ...base, answers: [] })).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(
      await presser.answer(
        sess(),
        want([Q_FRUIT], [{ kind: "options", idx: [3] }]),
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(
      await presser.answer(
        sess(),
        want([Q_FRUIT], [{ kind: "options", idx: [0, 1] }]),
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
    for (const text of ["a\nb", "a\x1bb", " ", "x".repeat(701)])
      expect(
        await presser.answer(
          sess(),
          want([Q_FRUIT], [{ kind: "other", text }]),
        ),
      ).toEqual({ ok: false, reason: "bad_text" });
    expect(sent).toEqual([]);
  });

  test("races: another dialog or idle at the check, no key", async () => {
    const w = want([Q_FRUIT], [{ kind: "options", idx: [0] }]);
    const dlg = new Sim([Q_FRUIT]).pane();
    for (const other of [fx("E-permission"), fx("F-idle")]) {
      // the first capture shows our dialog, the next (inside the send) already something else
      const { presser, sent } = mk([dlg, other]);
      expect(await presser.answer(sess(), w)).toEqual({
        ok: false,
        reason: "no_dialog",
      });
      expect(sent).toEqual([]);
    }
    // not even a dialog at the start
    const { presser, sent } = mk([fx("E-permission")]);
    expect(await presser.answer(sess(), w)).toEqual({
      ok: false,
      reason: "no_dialog",
    });
    expect(sent).toEqual([]);
  });

  test("K-45: the pane changes between capture and key: nothing is sent, the run looks again", async () => {
    const sim = new Sim([Q_FRUIT]);
    const second = new Sim([Q_FRUIT]);
    second.cursor = 1; // same dialog, the cursor moved under us
    const { presser, sent } = mk([sim.pane(), second.pane()]);
    const r = await presser.answer(
      sess(),
      want([Q_FRUIT], [{ kind: "options", idx: [0] }]),
    );
    // the re-check differs once, then the (repeating) second pane is consistent: exactly one key, on that pane
    expect(sent).toEqual([["1"]]);
    expect(r).toEqual({ ok: false, reason: "timeout" }); // nothing redraws in this script
  });

  test("K-45 b: after a key the next one is decided from the new pane only", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser, sent } = mk(sim, {
      // after the first key a permission dialog takes over
      onKey: (n) => {
        if (n === 1) sim.override = fx("E-permission");
      },
    });
    const r = await presser.answer(
      sess(),
      want(
        [Q_TOP, Q_SIZE],
        [
          { kind: "options", idx: [0, 1] },
          { kind: "options", idx: [0] },
        ],
      ),
    );
    expect(r).toEqual({ ok: false, reason: "no_dialog" });
    expect(sent).toEqual([["1"]]);
  });

  test("K-46: free text after Esc / on an idle box: nothing typed", async () => {
    for (const after of [fx("D-afterEsc"), fx("F-idle")]) {
      const sim = new Sim([Q_FRUIT]);
      const { presser, sent } = mk(sim, {
        onKey: () => {
          sim.override = after;
        },
      });
      const r = await presser.answer(
        sess(),
        want([Q_FRUIT], [{ kind: "other", text: "SECRET" }]),
      );
      expect(r).toEqual({ ok: false, reason: "no_dialog" });
      expect(sent).toEqual([["4"]]);
    }
  });

  test("a key that changes nothing: timeout (injected clock)", async () => {
    const sim = new Sim([Q_FRUIT]);
    sim.key = () => {}; // Claude ignores the key
    const { presser, sent } = mk(sim);
    expect(
      await presser.answer(
        sess(),
        want([Q_FRUIT], [{ kind: "options", idx: [0] }]),
      ),
    ).toEqual({ ok: false, reason: "timeout" });
    expect(sent.length).toBe(1);
  });

  test("the dialog is still there after the last key: mismatch, not success", async () => {
    const sim = new Sim([Q_FRUIT]);
    const { presser } = mk(sim, {
      onKey: () => {
        sim.closed = false;
        sim.override = new Sim([Q_SIZE]).pane();
      },
    });
    expect(
      await presser.answer(
        sess(),
        want([Q_FRUIT], [{ kind: "options", idx: [0] }]),
      ),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  test("tmux failure and a dead pane map to tmux / gone", async () => {
    const bad = createPresser({
      terminal: {
        procRoot: root,
        isLive: () => true,
        run: async (argv) => {
          if (argv.includes("display-message")) return "300\n";
          throw new Error("boom");
        },
      },
    });
    expect(
      await bad.answer(
        sess(),
        want([Q_FRUIT], [{ kind: "options", idx: [0] }]),
      ),
    ).toEqual({ ok: false, reason: "tmux" });
    const gone = createPresser({
      terminal: { procRoot: root, isLive: () => true, run: async () => "" },
    });
    expect(
      await gone.answer(
        { ...sess(), tmuxPane: undefined },
        want([Q_FRUIT], [{ kind: "options", idx: [0] }]),
      ),
    ).toEqual({ ok: false, reason: "gone" });
  });
});

describe("withdraw", () => {
  test("the matching dialog gets one Escape", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser, sent } = mk(sim);
    const w = want(
      [Q_TOP, Q_SIZE],
      [
        { kind: "options", idx: [0] },
        { kind: "options", idx: [0] },
      ],
    );
    expect(await presser.withdraw(sess(), w)).toEqual({ ok: true });
    expect(sent).toEqual([["Escape"]]);
  });

  test("another form, a permission dialog or an idle pane: no Escape", async () => {
    const w = want(
      [Q_TOP, Q_SIZE],
      [
        { kind: "options", idx: [0] },
        { kind: "options", idx: [0] },
      ],
    );
    const cases: [string, string][] = [
      [new Sim([Q_FRUIT]).pane(), "mismatch"],
      [fx("E-permission"), "no_dialog"],
      [fx("F-idle"), "no_dialog"],
    ];
    for (const [pane, reason] of cases) {
      const { presser, sent } = mk([pane]);
      expect(await presser.withdraw(sess(), w)).toEqual({
        ok: false,
        reason: reason as "mismatch",
      });
      expect(sent).toEqual([]);
    }
  });

  test("the pane changes between the check and the Escape: no Escape", async () => {
    const w = want([Q_FRUIT], [{ kind: "options", idx: [0] }]);
    const { presser, sent } = mk([
      new Sim([Q_FRUIT]).pane(),
      fx("E-permission"),
    ]);
    expect((await presser.withdraw(sess(), w)).ok).toBe(false);
    expect(sent).toEqual([]);
  });
});

const other = (text: string): Want["answers"] => [{ kind: "other", text }];
const opt = (...idx: number[]): Want["answers"][number] => ({
  kind: "options",
  idx,
});

describe("follow-up 2 and fixes", () => {
  test("one-question multi-select: toggles, Down to Submit, Enter, no review", async () => {
    const sim = new Sim([Q_TOP]);
    const { presser } = mk(sim);
    expect(await presser.answer(sess(), want([Q_TOP], [opt(0, 2)]))).toEqual({
      ok: true,
    });
    expect(sim.keys).toEqual([
      "1",
      "3",
      "Down",
      "Down",
      "Down",
      "Down",
      "Down",
      "Enter",
    ]);
    expect(sim.answers).toEqual(["Cheese, Olives"]);
  });

  test("one-question multi with free text: digit checks the row, text, Enter, Enter", async () => {
    const sim = new Sim([Q_TOP]);
    const { presser, sent } = mk(sim);
    expect(await presser.answer(sess(), want([Q_TOP], other("abc")))).toEqual({
      ok: true,
    });
    expect(sent).toEqual([["5"], ["-l", "--", "abc"], ["Enter"], ["Enter"]]);
    expect(sim.answers).toEqual(["abc"]);
  });

  test("real panes I: free text in a one-question multi-select", async () => {
    const Drinks: Want["questions"] = [
      {
        question: "Pick drinks?",
        header: "Drinks",
        multiSelect: true,
        options: ["Tea", "Coffee", "Water"],
      },
    ];
    const { presser, sent } = mk([
      fx("I-press4"),
      fx("I-press4"),
      fx("I-typed"),
      fx("I-typed"),
      fx("I-afterEnter"),
      fx("I-afterEnter"),
      fx("G-afterEnter"),
    ]);
    expect(
      await presser.answer(sess(), {
        questions: Drinks,
        answers: other("abc"),
      }),
    ).toEqual({ ok: true });
    expect(sent).toEqual([["-l", "--", "abc"], ["Enter"], ["Enter"]]);
  });

  test("wrapped option labels and wrapped free text (80-column wrap lands in description)", async () => {
    const long = {
      ...Q_SIZE,
      options: [
        "A rather long first option label",
        "Second option that wraps as well",
        "Short",
      ],
    };
    const sim = new Sim([long]);
    sim.wrap = 20;
    const { presser } = mk(sim);
    expect(await presser.answer(sess(), want([long], [opt(1)]))).toEqual({
      ok: true,
    });
    const sim2 = new Sim([long]);
    sim2.wrap = 20;
    const text = "this free text is long enough to wrap";
    const m = mk(sim2);
    expect(
      await m.presser.answer(sess(), want([long], other(`  ${text}  `))),
    ).toEqual({ ok: true });
    expect(sim2.answers).toEqual([`  ${text}  `]);
  });

  test("single: an option is never pressed while the free-text field is open", async () => {
    const sim = new Sim([Q_FRUIT]);
    sim.editing = true;
    sim.cursor = 3;
    const { presser, sent } = mk(sim);
    expect(await presser.answer(sess(), want([Q_FRUIT], [opt(0)]))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(sent).toEqual([]);
  });

  test("single free text: text already in the field is not typed twice (Riprova)", async () => {
    const sim = new Sim([Q_FRUIT]);
    sim.editing = true;
    sim.cursor = 3;
    sim.text = "hello";
    const { presser, sent } = mk(sim);
    expect(
      await presser.answer(sess(), want([Q_FRUIT], other("hello"))),
    ).toEqual({ ok: true });
    expect(sent).toEqual([["Enter"]]);
  });

  test("single free text: other text in the field, a truncated field, a left edit mode: no Enter, no second digit", async () => {
    const a = new Sim([Q_FRUIT]);
    a.editing = true;
    a.cursor = 3;
    a.text = "zzz";
    const ma = mk(a);
    expect(
      await ma.presser.answer(sess(), want([Q_FRUIT], other("hello"))),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(ma.sent).toEqual([]);
    const b = new Sim([Q_FRUIT]);
    const mb = mk(b, {
      onKey: () => {
        if (b.text) b.text = "hel";
      },
    });
    expect(
      await mb.presser.answer(sess(), want([Q_FRUIT], other("hello"))),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(mb.sent.map((x) => x[0])).toEqual(["4", "-l"]);
    const c = new Sim([Q_FRUIT]);
    const mc = mk(c, {
      onKey: (n) => {
        if (n === 1) c.editing = false;
      },
    });
    expect(
      await mc.presser.answer(sess(), want([Q_FRUIT], other("hello"))),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(mc.sent).toEqual([["4"]]);
  });

  test("multi free text: Riprova with the text in the field; no text wanted but the row holds one; field changed after Enter", async () => {
    const a = new Sim([Q_TOP]);
    Object.assign(a, {
      otherOpen: true,
      text: "abc",
      editing: true,
      cursor: 4,
    });
    const ma = mk(a);
    expect(
      await ma.presser.answer(sess(), want([Q_TOP], other("abc"))),
    ).toEqual({ ok: true });
    expect(ma.sent).toEqual([["Enter"], ["Enter"]]);
    const b = new Sim([Q_TOP]);
    Object.assign(b, { otherOpen: true, text: "abc", cursor: 5 });
    const mbb = mk(b);
    expect(await mbb.presser.answer(sess(), want([Q_TOP], [opt(0)]))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(mbb.sent).toEqual([]);
    const c = new Sim([Q_TOP]);
    const mc = mk(c, {
      onKey: () => {
        if (c.cursor === 5 && !c.editing) c.text = "other";
      },
    });
    expect(
      await mc.presser.answer(sess(), want([Q_TOP], other("abc"))),
    ).toEqual({ ok: false, reason: "mismatch" });
    expect(mc.sent.map((x) => x[0])).toEqual(["5", "-l", "Enter"]);
  });

  test("review: Enter only on the Submit row", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser, sent } = mk(sim, {
      onKey: () => {
        if (sim.review) sim.cursor = 1;
      },
    });
    const r = await presser.answer(
      sess(),
      want([Q_TOP, Q_SIZE], [opt(0), opt(0)]),
    );
    expect(r).toEqual({ ok: false, reason: "mismatch" });
    expect(sent.at(-1)).toEqual(["1"]); // the last key was the size digit; no Enter on Cancel
    expect(sim.closed).toBe(false);
  });

  test("a later tab already done while Q1 is on screen: answered normally", async () => {
    const sim = new Sim([Q_TOP, Q_SIZE]);
    sim.doneTabs = [1];
    const { presser, sent } = mk(sim);
    expect(
      await presser.answer(sess(), want([Q_TOP, Q_SIZE], [opt(0), opt(0)])),
    ).toEqual({ ok: true });
    expect(sent[0]).toEqual(["1"]);
  });

  test("the finishing key is never decided twice on a redraw", async () => {
    const p1 = new Sim([Q_FRUIT]).pane();
    const redraw = new Sim([Q_FRUIT]);
    redraw.cursor = 1;
    const { presser, sent } = mk([p1, p1, redraw.pane()]);
    expect(await presser.answer(sess(), want([Q_FRUIT], [opt(0)]))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(sent).toEqual([["1"]]);
  });

  test("a pane that differs on every capture ends (bounded keys), nothing sent", async () => {
    const sim = new Sim([Q_FRUIT]);
    let n = 0;
    const base = sim.pane().split("\n");
    const live = new Proxy(sim, {
      get: (o, k) =>
        k === "pane" ? () => `${++n}${base.join("\n")}` : Reflect.get(o, k),
    });
    const m = mk(live);
    expect(await m.presser.answer(sess(), want([Q_FRUIT], [opt(0)]))).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(m.sent).toEqual([]);
    expect(n).toBeLessThan(500);
  });

  test("checkWant: every answer is vetted before any key", async () => {
    const bad = want([Q_TOP, Q_SIZE], [opt(0), opt(5)]);
    expect(checkWant(bad)).toBe("mismatch");
    expect(checkWant(want([Q_SIZE], [opt(0, 1)]))).toBe("mismatch");
    expect(checkWant(want([Q_TOP], [opt(1, 1)]))).toBe("mismatch");
    expect(checkWant(want([Q_TOP], [opt()]))).toBe("mismatch");
    expect(checkWant(want([Q_SIZE], other("👩‍💻 dev")))).toBe("bad_text");
    expect(checkWant(want([Q_SIZE], other("x".repeat(701))))).toBe("bad_text");
    expect(checkWant(want([Q_SIZE], other("x".repeat(700))))).toBeNull();
    expect(checkWant(want([Q_TOP, Q_SIZE], [opt(0, 3), opt(2)]))).toBeNull();
    const sim = new Sim([Q_TOP, Q_SIZE]);
    const { presser, sent } = mk(sim);
    expect(await presser.answer(sess(), bad)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(sent).toEqual([]);
  });

  test("withdraw: refused in edit mode; a dialog that stays after the Escape is a timeout", async () => {
    const w = want([Q_FRUIT], [opt(0)]);
    const e = new Sim([Q_FRUIT]);
    e.editing = true;
    e.cursor = 3;
    const me = mk(e);
    expect(await me.presser.withdraw(sess(), w)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(me.sent).toEqual([]);
    const s = new Sim([Q_FRUIT]);
    s.key = () => {};
    const ms = mk(s);
    expect(await ms.presser.withdraw(sess(), w)).toEqual({
      ok: false,
      reason: "timeout",
    });
    expect(ms.sent).toEqual([["Escape"]]);
  });

  test("withdraw: an Escape refused by the 2 s window is retried once after waiting it out", async () => {
    const w = want([Q_FRUIT], [opt(0)]);
    const sim = new Sim([Q_FRUIT]);
    const { presser, sent } = mk(sim);
    const me = sess();
    expect(await presser.withdraw(me, w)).toEqual({ ok: true });
    sim.closed = false; // the dialog is back right after
    expect(await presser.withdraw(me, w)).toEqual({ ok: true });
    expect(sent).toEqual([["Escape"], ["Escape"]]);
  });

  test("withdraw: a replaced dialog between check and Escape gets no Escape", async () => {
    const w = want([Q_FRUIT], [opt(0)]);
    const other2 = new Sim([Q_SIZE]).pane();
    const { presser, sent } = mk([new Sim([Q_FRUIT]).pane(), other2]);
    expect((await presser.withdraw(sess(), w)).ok).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("shows and formFromPane", () => {
  const colors: Want = {
    questions: [
      {
        question: "Pick a color?",
        header: "Color",
        multiSelect: false,
        options: ["Red", "Green", "Blue", "Type something else"],
      },
    ],
    answers: [{ kind: "options", idx: [0] }],
  };
  test("shows: the same form yes; another form, no dialog no", () => {
    const pane = fx("A-initial");
    const other = {
      ...colors,
      questions: [
        {
          ...(colors.questions[0] as Want["questions"][number]),
          header: "Size",
        },
      ],
    };
    expect(shows(pane, other)).toBe(false);
    expect(shows("just a prompt", colors)).toBe(false);
    expect(
      shows(pane, {
        ...colors,
        questions: [
          {
            ...(colors.questions[0] as Want["questions"][number]),
            question: "Other?",
          },
        ],
      }),
    ).toBe(false);
  });
  test("formFromPane: a form with option descriptions; null without a dialog; multi for several questions", () => {
    const f = formFromPane(fx("A-initial"));
    expect(f).toMatchObject({
      question: "Pick a color?",
      header: "Color",
      multiSelect: false,
    });
    expect(typeof f === "object" && f?.options[0]).toEqual({
      label: "Red",
      description: "warm red",
    });
    expect(formFromPane("just a prompt")).toBeNull();
    expect(formFromPane(fx("B2-review"))).toBe("multi");
    expect(formFromPane(fx("B2-q1-down5"))).toBe("multi");
  });
});
