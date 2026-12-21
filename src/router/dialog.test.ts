import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDialog } from "./dialog";

const fx = (n: string, w: number) =>
  readFileSync(
    join(import.meta.dir, "fixtures", "dialog", `${n}-${w}.txt`),
    "utf8",
  );

const both = (name: string, fn: (w: number) => void) => {
  for (const w of [80, 200]) test(`${name} @${w}`, () => fn(w));
};

const q = (n: string, w: number) => {
  const d = parseDialog(fx(n, w));
  if (!d || d.screen !== "question")
    throw new Error(`${n}-${w}: not a question`);
  return d;
};
const r = (n: string, w: number) => {
  const d = parseDialog(fx(n, w));
  if (!d || d.screen !== "review") throw new Error(`${n}-${w}: not a review`);
  return d;
};

describe("parseDialog", () => {
  both("A-initial (golden)", (w) => {
    expect(parseDialog(fx("A-initial", w))).toEqual({
      screen: "question",
      tabs: [{ header: "Color", done: false }],
      active: 0,
      question: "Pick a color?",
      multi: false,
      rows: [
        { n: 1, label: "Red", description: "warm red", kind: "option" },
        { n: 2, label: "Green", description: "leafy green", kind: "option" },
        { n: 3, label: "Blue", description: "cool blue", kind: "option" },
        {
          n: 4,
          label: "Type something else",
          kind: "other",
          placeholder: true,
        },
      ],
      cursor: 0,
      editing: false,
      footer: "↑/↓ to navigate · enter to select · esc to cancel",
    });
  });

  both(
    "bottom rule and `│ ` question gutter parse like the plain draw",
    (w) => {
      expect(parseDialog(fx("R-single", w))).toEqual(
        parseDialog(fx("A-initial", w)),
      );
      expect(parseDialog(fx("R-multi", w))).toEqual(
        parseDialog(fx("B-q1-initial", w)),
      );
      // the rule under the footer may end with the session name (`claude --name`)
      expect(parseDialog(fx("R-named", w))).toEqual(
        parseDialog(fx("B-q1-initial", w)),
      );
    },
  );

  test("anything but a bare rule under the footer is still refused", () => {
    expect(parseDialog(`${fx("R-single", 80)}\n  x`)).toBeNull();
    expect(parseDialog(`${fx("R-single", 80)}\n── a ─ b ─`)).toBeNull();
  });

  both("A-down", (w) => expect(q("A-down", w).cursor).toBe(1));

  both("B-q1-initial (golden)", (w) => {
    expect(parseDialog(fx("B-q1-initial", w))).toEqual({
      screen: "question",
      tabs: [
        { header: "Toppings", done: false },
        { header: "Size", done: false },
        { header: "Submit", done: false },
      ],
      active: 0,
      question: "Pick toppings?",
      multi: true,
      rows: [
        {
          n: 1,
          label: "Cheese",
          description: "Classic mozzarella",
          kind: "option",
          checked: false,
        },
        {
          n: 2,
          label: "Ham",
          description: "Cooked ham slices",
          kind: "option",
          checked: false,
        },
        {
          n: 3,
          label: "Olives",
          description: "Black olives",
          kind: "option",
          checked: false,
        },
        {
          n: 4,
          label: "Basil",
          description: "Fresh basil leaves",
          kind: "option",
          checked: false,
        },
        {
          n: 5,
          label: "Type something else",
          kind: "other",
          checked: false,
          placeholder: true,
        },
        { n: null, label: "Next", kind: "next" },
      ],
      cursor: 0,
      editing: false,
      footer:
        "↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel",
    });
  });

  both("B-q1-press1 / press3 checks", (w) => {
    const a = q("B-q1-press1", w);
    expect(a.rows.map((x) => x.checked)).toEqual([
      true,
      false,
      false,
      false,
      false,
      undefined,
    ]);
    expect(a.tabs[0]?.done).toBe(true);
    const b = q("B-q1-press3", w);
    expect(b.rows.map((x) => x.checked)).toEqual([
      true,
      false,
      true,
      false,
      false,
      undefined,
    ]);
  });

  both("B-q2-afterRight", (w) => {
    const d = q("B-q2-afterRight", w);
    expect(d.active).toBe(1);
    expect(d.tabs.map((t) => t.done)).toEqual([true, false, false]);
    expect(d.question).toBe("Pick size?");
    expect(d.multi).toBe(false);
  });

  both("B-review (golden)", (w) => {
    expect(parseDialog(fx("B-review", w))).toEqual({
      screen: "review",
      tabs: [
        { header: "Toppings", done: true },
        { header: "Size", done: true },
        { header: "Submit", done: false },
      ],
      answers: [
        { header: "Toppings", answer: "Cheese, Olives" },
        { header: "Size", answer: "Medium" },
      ],
      rows: [
        { n: 1, label: "Submit answers", kind: "submit" },
        { n: 2, label: "Cancel", kind: "cancel" },
      ],
      cursor: 0,
      footer:
        "↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel",
    });
  });

  both("B2 Next row cursor", (w) => {
    for (const n of ["B2-q1-down5", "B2-q1-down6"]) {
      const d = q(n, w);
      expect(d.cursor).toBe(5);
      expect(d.rows[5]).toEqual({ n: null, label: "Next", kind: "next" });
      expect(d.footer).toContain("enter to confirm");
    }
    expect(q("B2-q1-afterLeft", w).cursor).toBe(0);
  });

  both("B2-q1-typed editing", (w) => {
    const d = q("B2-q1-typed", w);
    expect(d.editing).toBe(true);
    expect(d.cursor).toBe(4);
    expect(d.rows[4]).toEqual({
      n: 5,
      label: "extra",
      kind: "other",
      checked: true,
    });
  });

  both("B2-review", (w) => {
    expect(r("B2-review", w).answers).toEqual([
      { header: "Toppings", answer: "Cheese, extra" },
      { header: "Size", answer: "Large" },
    ]);
  });

  both("C-typed / C-press4", (w) => {
    const t = q("C-typed", w);
    expect(t.editing).toBe(true);
    expect(t.cursor).toBe(3);
    expect(t.rows[3]).toEqual({ n: 4, label: "hello world", kind: "other" });
    const p = q("C-press4", w);
    expect(p.editing).toBe(true);
    expect(p.rows[3]?.label).toBe("Type something else");
  });

  both("D-initial", (w) => {
    const d = q("D-initial", w);
    expect(d.tabs.map((t) => t.header)).toEqual(["Pet", "Car", "Submit"]);
    expect(d.rows).toHaveLength(3);
  });

  for (const n of [
    "E-permission",
    "F-idle",
    "A-after",
    "D-afterEsc",
    "D-nextprompt",
  ]) {
    both(`${n} is null`, (w) => expect(parseDialog(fx(n, w))).toBeNull());
  }

  both("truncated pane (top cut) is null", (w) => {
    const l = fx("B-q1-initial", w).split("\n");
    const ask = l.findIndex((x) => x.startsWith("  Ask"));
    expect(parseDialog(l.slice(ask + 1).join("\n"))).toBeNull(); // tab row scrolled off
    expect(parseDialog(l.slice(ask).join("\n"))).toBeNull(); // rule scrolled off
  });

  both("bottom cut (no footer) is null", (w) => {
    const l = fx("A-initial", w).trimEnd().split("\n");
    expect(parseDialog(l.slice(0, -3).join("\n"))).toBeNull();
  });

  both("two cursor rows is null", (w) => {
    const s = fx("A-initial", w).replace("    2. Green", "  ❯ 2. Green");
    expect(parseDialog(s)).toBeNull();
  });

  both("unknown footer is null", (w) => {
    const s = fx("A-initial", w).replace("enter to select", "enter to pick");
    expect(parseDialog(s)).toBeNull();
  });

  test("garbage and empty", () => {
    expect(parseDialog("")).toBeNull();
    expect(parseDialog("hello\nworld\n  Ask · x\n")).toBeNull();
  });
});

describe("parseDialog, follow-up 2", () => {
  both("G: one-question multi-select ends with a Submit row", (w) => {
    const d = q("G-initial", w);
    expect(d.multi).toBe(true);
    expect(d.rows.at(-1)).toEqual({ n: null, label: "Submit", kind: "submit" });
    expect(d.footer).toBe("↑/↓ to navigate · space to toggle · esc to cancel");
    const on = q("G-onNext", w);
    expect(on.cursor).toBe(on.rows.length - 1);
    expect(on.rows.filter((r) => r.checked).map((r) => r.label)).toEqual([
      "Cheese",
      "Ham",
    ]);
  });
  both("G: Next with one tab and Submit with several are refused", (w) => {
    expect(
      parseDialog(fx("G-initial", w).replace("   Submit\n", "   Next\n")),
    ).toBeNull();
    expect(
      parseDialog(fx("B-q1-initial", w).replace("   Next\n", "   Submit\n")),
    ).toBeNull();
  });
  both("H: review with Not answered", (w) => {
    const d = r("H-emptyEnter", w);
    expect(d.answers).toEqual([{ header: "Sides", answer: "Not answered" }]);
    expect(d.rows[d.cursor]?.kind).toBe("submit");
  });
  both(
    "I: the free-text row of a multi-select is checked by its digit",
    (w) => {
      const p = q("I-press4", w);
      expect(p.editing).toBe(false);
      expect(p.rows.find((x) => x.kind === "other")).toMatchObject({
        label: "Type something else",
        checked: true,
      });
      const t = q("I-typed", w);
      expect(t.editing).toBe(true);
      expect(t.rows[t.cursor]).toMatchObject({
        n: 4,
        label: "abc",
        kind: "other",
        checked: true,
      });
      const a = q("I-afterEnter", w);
      expect(a.rows[a.cursor]?.kind).toBe("submit");
      expect(a.rows.find((x) => x.kind === "other")).toMatchObject({
        label: "abc",
        checked: true,
      });
    },
  );
  both("J: a previously chosen option loses its trailing check", (w) => {
    const d = q("J-backToQ1", w);
    expect(d.rows[1]).toMatchObject({ label: "Dog", chosen: true });
    expect(d.rows[0]?.chosen).toBeUndefined();
  });
  both("trailing spaces of a -J capture are ignored", (w) => {
    const pane = fx("A-initial", w)
      .split("\n")
      .map((l) => `${l}   `)
      .join("\n");
    expect(parseDialog(pane)).toEqual(parseDialog(fx("A-initial", w)));
  });
});

describe("blank lines between the footer and the bottom rule (CC 2.1.352)", () => {
  test("q1 (tallest question): no blanks", () => {
    const d = q("P-q1", 190);
    expect(d.tabs.map((t) => t.header)).toEqual(["Color", "Size", "Submit"]);
    expect(d.question).toBe("Pick a color?");
  });
  test("q2 (shorter question): padded", () => {
    const d = q("P-q2", 190);
    expect(d.question).toBe("Pick a size?");
    expect(d.tabs[0]?.done).toBe(true);
    expect(
      d.rows.filter((x) => x.kind === "option").map((x) => x.label),
    ).toEqual(["Small", "Large"]);
  });
  test("review: padded", () => {
    expect(JSON.stringify(r("P-review", 190).answers)).toContain("Small");
    expect(JSON.stringify(r("P-review", 190).answers)).toContain("Red");
  });
  test("text below the footer, then blanks and a rule, is still null", () => {
    const pane = fx("P-q2", 190).replace(/\n+$/, "");
    const rule = pane.split("\n").pop();
    const body = pane.split("\n").slice(0, -1).join("\n");
    expect(parseDialog(`${body}\n  stray text\n\n\n${rule}\n`)).toBeNull();
  });
});

test("the free-text row is flagged only while it shows its placeholder", () => {
  const rows = (n: string) => q(n, 80).rows;
  expect(rows("A-initial").filter((r) => r.placeholder)).toHaveLength(1);
  expect(rows("B2-q1-typed").some((r) => r.placeholder)).toBe(false);
});

describe("multi-select free-text row passed by the cursor (CC 2.1.353)", () => {
  test("cursor on the unchecked row: edit footer, nothing typed", () => {
    const d = q("P-multi-other", 120);
    expect(d.editing).toBe(true);
    const o = d.rows[d.cursor];
    expect(o?.kind).toBe("other");
    expect(o?.checked).toBe(false);
    expect(o?.placeholder).toBe(true);
  });
  test("one Down more: Next row, plain footer", () => {
    const d = q("P-multi-next", 120);
    expect(d.editing).toBe(false);
    expect(d.rows[d.cursor]?.n).toBeNull();
  });
});
