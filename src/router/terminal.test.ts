import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import type { Session } from "./registry.ts";
import {
  captureScreen,
  findDialog,
  hasInputBox,
  hasMarker,
  paneState,
  readBox,
  sendDialogKey,
  sendDialogText,
  sendEscape,
  type TerminalDeps,
  type TypeResult,
  typeLine,
} from "./terminal.ts";

let root: string;
const stat = (starttime: number) =>
  `400 (claude) S 300 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${starttime} 0`;
beforeEach(() => {
  root = tmpDir("term-");
  for (const pid of [300, 400]) mkdirSync(join(root, String(pid)));
  writeFileSync(join(root, "300", "stat"), "300 (bash) S 1 0 0");
  writeFileSync(join(root, "400", "stat"), stat(777));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sess = (o: Partial<Session> = {}): Session => ({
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
  ...o,
});
const fx = (n: string) =>
  readFileSync(join(import.meta.dir, "fixtures", n), "utf8");
const IDLE = fx("pane-e-idle-80.txt");

// Fake tmux: pane_pid = 300 (an ancestor of 400); capture answers come from `screens` (the last one repeats).
function mk(
  screens: string | string[],
  o: {
    fail?: string;
    onRun?: (argv: string[]) => void;
    live?: () => boolean;
    echo?: boolean; // false: the pane never shows what was typed
    cursor?: number; // cursor_x answered to display-message
    now?: () => number;
  } = {},
) {
  const list = Array.isArray(screens) ? screens : [screens];
  let n = 0;
  let typed = "";
  const argvs: string[][] = [];
  const deps: TerminalDeps = {
    procRoot: root,
    home: join(root, "home"),
    isLive: o.live ?? (() => true),
    now: o.now,
    run: async (argv) => {
      argvs.push(argv);
      o.onRun?.(argv);
      if (o.fail && argv.includes(o.fail)) throw new Error(`tmux ${argv}`);
      if (argv.includes("#{cursor_x}")) return `${o.cursor ?? 2}\n`;
      if (argv.includes("display-message")) return "300\n";
      if (argv.includes("Enter")) typed = "";
      if (argv.includes("-l")) typed = argv[argv.length - 1] ?? "";
      if (argv.includes("capture-pane")) {
        const scr = list[Math.min(n++, list.length - 1)] ?? "";
        if (!typed || o.echo === false) return scr;
        // the typed text shows in the input box (the last "❯" row that is not a menu option)
        const rows = scr.split("\n");
        for (let i = rows.length - 1; i >= 0; i--)
          // biome-ignore lint/suspicious/noControlCharactersInRegex: SGR
          if (/^(\x1b\[\d+m)?❯(?!\s*\d+\.)/.test(rows[i] ?? "")) {
            rows[i] = `❯ ${typed.replace(/\\;$/, ";")}`;
            break;
          }
        return rows.join("\n");
      }
      return "";
    },
  };
  return { deps, argvs };
}
const sent = (argvs: string[][]) =>
  argvs.filter((a) => a.includes("send-keys"));
const refused = (reason: Exclude<TypeResult, { ok: true }>["reason"]) => ({
  ok: false as const,
  reason,
});

test("refuses multiline, CR and over-long text before any tmux call", async () => {
  const { deps, argvs } = mk(IDLE);
  for (const t of ["a\nb", "a\rb"])
    expect(await typeLine(sess(), t, deps)).toEqual(refused("multiline"));
  expect(await typeLine(sess(), "x".repeat(701), deps)).toEqual(
    refused("too_long"),
  );
  expect(argvs).toEqual([]);
  expect((await typeLine(sess(), "x".repeat(700), deps)).ok).toBe(true);
});

test("bad_text: control characters, empty and blank text; the log never holds the text", async () => {
  const err = spyOn(process.stderr, "write").mockImplementation(() => true);
  const { deps, argvs } = mk(IDLE);
  for (const t of [
    "a\0SECRET",
    "a\x1bSECRET",
    "a\x03SECRET",
    "a\x04SECRET",
    "a\tSECRET",
    "a\x7fSECRET",
    "a\x9bSECRET",
    "a\u2028SECRET",
    "a\u200bSECRET",
    "a\u202eSECRET",
    "a\ufeffSECRET",
    "\u200b",
    " \u200d\u200b ",
    "",
    "   ",
  ])
    expect(await typeLine(sess(), t, deps)).toEqual(refused("bad_text"));
  expect(argvs).toEqual([]);
  expect(err.mock.calls.join("")).not.toContain("SECRET");
});

test("refuses without a pane, without identity, or with no connection", async () => {
  const { deps, argvs } = mk(IDLE);
  for (const s of [sess({ tmuxPane: undefined }), sess({ conn: null })])
    expect(await typeLine(s, "hi", deps)).toEqual(refused("not_ready"));
  for (const identity of [null, undefined])
    expect(await typeLine(sess({ identity }), "hi", deps)).toEqual(
      refused("no_identity"),
    );
  expect(argvs).toEqual([]);
});

test("refuses a pane that is not Claude's", async () => {
  const { deps, argvs } = mk(IDLE);
  const wrong: TerminalDeps = { ...deps, run: async () => "999\n" };
  expect(await typeLine(sess(), "hi", wrong)).toEqual(refused("pane_mismatch"));
  expect(await sendEscape(sess(), wrong)).toEqual(refused("pane_mismatch"));
  expect(sent(argvs)).toEqual([]);
});

test("refuses when the process was replaced (starttime) or the session is gone", async () => {
  const a = mk(IDLE, { live: () => false });
  expect(await typeLine(sess(), "hi", a.deps)).toEqual(refused("dead"));
  expect(sent(a.argvs)).toEqual([]);
  const b = mk(IDLE, {
    onRun: (argv) => {
      if (argv.includes("capture-pane"))
        writeFileSync(join(root, "400", "stat"), stat(778));
    },
  });
  expect(await typeLine(sess(), "hi", b.deps)).toEqual(refused("dead"));
  expect(sent(b.argvs)).toEqual([]);
  expect(
    await sendEscape(sess({ identity: { starttime: 1 } }), mk(IDLE).deps),
  ).toEqual(refused("dead"));
});

test("tmux failure is reported, not thrown, and never logs the text", async () => {
  const err = spyOn(process.stderr, "write").mockImplementation(() => true);
  for (const fail of ["capture-pane", "Enter", "--"]) {
    const { deps } = mk(IDLE, { fail });
    expect(await typeLine(sess(), "SECRETTEXT", deps)).toEqual(
      refused("tmux_error"),
    );
  }
  expect(err.mock.calls.join("")).not.toContain("SECRETTEXT");
});

test("a failed Enter clears the typed line with C-u", async () => {
  const { deps, argvs } = mk(IDLE, { fail: "Enter" });
  expect((await typeLine(sess(), "hi", deps)).ok).toBe(false);
  expect(sent(argvs).at(-1)).toEqual([
    "tmux",
    "-S",
    "/tmp/s",
    "send-keys",
    "-t",
    "%3",
    "C-u",
  ]);
});

const WIDTHS = ["80", "200"];

test("real panes: the idle prompt and mid-turn allow typing, at 80 and 200 columns", async () => {
  for (const w of WIDTHS)
    for (const k of ["idle", "mid"]) {
      const scr = fx(
        k === "idle" ? `pane-e-idle-${w}.txt` : `pane-mid-${w}.txt`,
      );
      expect(hasInputBox(scr)).toBe(true);
      const { deps, argvs } = mk(scr);
      expect((await typeLine(sess(), "hello", deps)).ok).toBe(true);
      expect(sent(argvs).length).toBe(2);
    }
});

test("real panes: every dialog and panel is refused, at 80 and 200 columns", async () => {
  for (const w of WIDTHS)
    for (const k of [
      "dlg",
      "bash",
      "plan",
      "config",
      "usage",
      "resume",
      "model",
      "theme",
      "ask",
      "write",
    ]) {
      const scr = fx(`pane-${k}-${w}.txt`);
      expect(hasInputBox(scr)).toBe(false);
      const { deps, argvs } = mk(scr);
      const r = await typeLine(sess(), "hello", deps);
      expect([k, w, r.ok]).toEqual([k, w, false]);
      if (!r.ok) {
        expect(r.reason).toBe("dialog");
        expect((r.dialog ?? "").length).toBeLessThanOrEqual(300);
        expect(r.dialog).not.toContain("redacted prompt");
      }
      expect(sent(argvs)).toEqual([]);
    }
});

test("input box shape: mutants of the idle screen", () => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: SGR
  const lines = IDLE.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  expect(hasInputBox(IDLE)).toBe(true);
  // an extra line under the footer, no prompt glyph, an option instead of the prompt, no upper rule
  expect(hasInputBox(`${IDLE}a\nb\nc\n`)).toBe(false);
  expect(hasInputBox(IDLE.replace("❯", "x"))).toBe(false);
  expect(hasInputBox(IDLE.replace(/❯.*/, "❯ 1. Yes"))).toBe(false);
  const ri = lines.findIndex((l) => /^─+$/.test(l));
  expect(hasInputBox(lines.slice(ri + 1).join("\n"))).toBe(false);
  expect(hasInputBox("")).toBe(false);
});

test("a session name in the upper rule keeps the input box (Claude Code 2.1.346, ctg --name)", async () => {
  const lines = IDLE.split("\n");
  const top = lines.findIndex(
    (l, i) => l.includes("─") && lines[i + 1]?.includes("❯"),
  );
  lines[top] = (lines[top] as string).replace(/─{14}$/, "─ demo-chat ─");
  const named = lines.join("\n");
  expect(named).toContain("─ demo-chat ─");
  expect(hasInputBox(named)).toBe(true);
  expect(await typeLine(sess(), "/pilot", mk(named).deps)).toEqual({
    ok: true,
  });
  // a label on the lower rule is not a box edge
  const low = lines.findLastIndex((l) => l.includes("──────"));
  lines[low] = (lines[low] as string).replace(/─{14}$/, "─ heading ─");
  expect(hasInputBox(lines.join("\n"))).toBe(false);
});

// Claude Code lists background agents under the footer (a blank line, then "● main", "◯ <agent> …"): the box is still live.
test("an agents panel under the footer keeps the input box", async () => {
  const panel = `${IDLE.replace(/\n*$/, "")}\n\n  ● main\n  ◯ general-purpose  Fixing the build\n  ◯ Explore  Searching\n`;
  expect(hasInputBox(panel)).toBe(true);
  expect(readBox(panel)?.prompt).toBe("❯");
  const t = mk(panel);
  expect(await typeLine(sess(), "/pilot", t.deps)).toEqual({ ok: true });
  // the same rows without the blank separator, or other text, are not a panel
  expect(
    hasInputBox(`${IDLE.replace(/\n*$/, "")}\n  ● main\n  ◯ a\n  ◯ b\n`),
  ).toBe(false);
  const base = IDLE.replace(/\n*$/, "");
  // a picker drawn as ● / ◯ options, assistant bullets under an old box, an oversized panel: not a panel
  expect(hasInputBox(`${base}\n\n  ● Sonnet\n  ◯ Opus\n`)).toBe(false);
  expect(hasInputBox(`${base}\n\n  ● Done.\n  ● more\n`)).toBe(false);
  expect(hasInputBox(`${base}\n\n  ● main\n${"  ◯ x\n".repeat(12)}`)).toBe(
    false,
  );
});

test("a marker refuses even with an input box, mid-line and on a wrapped footer", async () => {
  for (const m of [
    "Do you want to proceed?",
    "Would you like to proceed?",
    "Esc to cancel",
    "Esc to close",
    "Esc to go back",
    "Esc to exit",
    "Esc to dismiss",
    "Enter to confirm",
    "Esc to\nclose", // hard-wrapped by the renderer: -J does not join it
    "foo · Esc to cancel · bar", // mid-line
  ]) {
    const { deps, argvs } = mk(`  ${m}\n${IDLE}`);
    expect((await typeLine(sess(), "x", deps)).ok).toBe(false);
    expect(sent(argvs)).toEqual([]);
  }
});

test("typing uses capture-pane -p -e -J", async () => {
  const { deps, argvs } = mk(IDLE);
  await typeLine(sess(), "x", deps);
  expect(argvs.find((a) => a.includes("capture-pane"))).toEqual([
    "tmux",
    "-S",
    "/tmp/s",
    "capture-pane",
    "-p",
    "-e",
    "-J",
    "-t",
    "%3",
  ]);
});

test("a dialog opening between the text and Enter: no Enter, text left in the input", async () => {
  const { deps, argvs } = mk([IDLE, fx("pane-bash-80.txt")]);
  const r = await typeLine(sess(), "hello", deps);
  expect(r).toMatchObject({ ok: false, reason: "dialog", leftInInput: true });
  expect(sent(argvs).length).toBe(1);
  expect(sent(argvs)[0]?.at(-1)).toBe("hello");
});

test("after typing, a grown input box (upper rule scrolled off) still gets Enter", () => {
  const grown = `❯ aaa\n  bbb\n────\n  footer\n`;
  expect(hasInputBox(grown, true)).toBe(true);
  expect(hasInputBox(grown)).toBe(false);
});

const dialogOf = (k: string, w: string) => findDialog(fx(`pane-${k}-${w}.txt`));
test("dialog text: question or title, no earlier conversation", () => {
  for (const w of WIDTHS) {
    const ask = dialogOf("ask", w);
    expect(ask).toContain("Qual");
    expect(ask).toContain("Colore");
    const model = dialogOf("model", w);
    expect(model).toContain("Select model");
    const bash = dialogOf("bash", w);
    expect(bash).toContain("Bash command");
    expect(bash).toContain("Do you want to proceed?");
    for (const d of [ask, model, bash]) {
      expect(d).not.toContain("redacted prompt");
      expect(d.length).toBeLessThanOrEqual(300);
    }
  }
  // no top edge at all: the last 8 non-empty lines
  const plain = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
  expect(findDialog(plain).split("\n")).toEqual([
    "l12",
    "l13",
    "l14",
    "l15",
    "l16",
    "l17",
    "l18",
    "l19",
  ]);
  // a blank gap of two lines bounds the block
  expect(findDialog("old\n\n\nTitle\nEsc to cancel")).toBe(
    "Title\nEsc to cancel",
  );
});

test("success sends the text verbatim as one argument, then Enter", async () => {
  for (const text of [
    "-rf",
    "a; rm -x",
    'it\'s "q" $(id) `x`',
    "/context",
    "ciao è 🙂",
  ]) {
    const { deps, argvs } = mk(IDLE);
    expect(await typeLine(sess(), text, deps)).toEqual({ ok: true });
    expect(sent(argvs)).toEqual([
      ["tmux", "-S", "/tmp/s", "send-keys", "-t", "%3", "-l", "--", text],
      ["tmux", "-S", "/tmp/s", "send-keys", "-t", "%3", "Enter"],
    ]);
  }
});

test("concurrent calls for one session run one after another", async () => {
  const order: string[] = [];
  const { deps } = mk(IDLE, {
    onRun: (argv) => {
      if (argv.includes("send-keys")) order.push(argv.at(-1) ?? "");
    },
  });
  const slow: TerminalDeps = {
    ...deps,
    run: async (argv, ms) => {
      await Bun.sleep(argv.includes("capture-pane") ? 5 : 1);
      return deps.run(argv, ms);
    },
  };
  const s = sess();
  await Promise.all([1, 2, 3].map((i) => typeLine(s, `m${i}`, slow)));
  expect(order).toEqual(["m1", "Enter", "m2", "Enter", "m3", "Enter"]);
});

test("sendEscape sends Escape even with a dialog open", async () => {
  let now = 1000;
  const { deps, argvs } = mk(fx("pane-dlg-80.txt"), { now: () => now });
  const s = sess();
  expect(await sendEscape(s, deps)).toEqual({ ok: true });
  expect(sent(argvs)).toEqual([
    ["tmux", "-S", "/tmp/s", "send-keys", "-t", "%3", "Escape"],
  ]);
  // a second Escape within 2 s would open Claude's rewind picker: ignored
  expect(await sendEscape(s, deps)).toEqual({ ok: true, skipped: true });
  expect(sent(argvs).length).toBe(1);
  now = 3500;
  expect(await sendEscape(s, deps)).toEqual({ ok: true });
  expect(await sendEscape(sess({ identity: null }), deps)).toEqual(
    refused("no_identity"),
  );
  expect(await sendEscape(sess(), mk("", { fail: "Escape" }).deps)).toEqual(
    refused("tmux_error"),
  );
});

const setting = (dir: string, name: string, body: string) => {
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(join(dir, ".claude", name), body);
};

test("vim editor mode from any settings file refuses; the most specific file wins", async () => {
  const proj = join(root, "proj");
  const home = join(root, "home");
  const vim = '{"editorMode":"vim"}';
  const normal = '{"editorMode":"normal"}';
  const go = async () => {
    const { deps, argvs } = mk(IDLE);
    const r = await typeLine(sess({ projectDir: proj }), "x", deps);
    return { r, n: sent(argvs).length };
  };
  expect((await go()).r).toEqual({ ok: true });
  setting(home, "settings.json", vim);
  expect(await go()).toEqual({ r: refused("vim_mode"), n: 0 });
  setting(proj, "settings.json", normal);
  expect((await go()).r).toEqual({ ok: true });
  setting(proj, "settings.json", vim);
  setting(home, "settings.json", normal);
  expect((await go()).r).toEqual(refused("vim_mode"));
  setting(proj, "settings.local.json", normal);
  expect((await go()).r).toEqual({ ok: true });
  setting(proj, "settings.local.json", vim);
  expect((await go()).r).toEqual(refused("vim_mode"));
});

test("an invalid settings file is ignored", async () => {
  const proj = join(root, "proj");
  setting(proj, "settings.local.json", "{nope");
  setting(join(root, "home"), "settings.json", '{"editorMode":"normal"}');
  const { deps } = mk(IDLE);
  expect(await typeLine(sess({ projectDir: proj }), "x", deps)).toEqual({
    ok: true,
  });
});

test("a vim footer refuses with no keys sent", async () => {
  for (const m of ["-- INSERT --", "-- NORMAL --"]) {
    const { deps, argvs } = mk(`${IDLE}\n${m}`);
    expect(await typeLine(sess(), "x", deps)).toEqual(refused("vim_mode"));
    expect(sent(argvs)).toEqual([]);
  }
});

test("a marker in the after-text re-capture: no Enter, text left in the input", async () => {
  const { deps, argvs } = mk([IDLE, `Esc to cancel\n${IDLE}`]);
  const r = await typeLine(sess(), "hello", deps);
  expect(r).toMatchObject({ ok: false, reason: "dialog", leftInInput: true });
  expect(sent(argvs).length).toBe(1);
});

const e = (n: string) => fx(`pane-e-${n}.txt`);

test("draft: owner text in the box refuses before typing; placeholder (dim) does not", async () => {
  for (const w of WIDTHS) {
    expect(readBox(e(`idle-${w}`))).toEqual({ prompt: "❯", text: "" });
    expect(readBox(e(`draft-${w}`))).toEqual({
      prompt: "❯",
      text: "hello draft",
    });
    const { deps, argvs } = mk(e(`draft-${w}`));
    expect(await typeLine(sess(), "x", deps)).toEqual(refused("draft"));
    expect(sent(argvs)).toEqual([]);
  }
  expect(readBox(e("wrap-200"), true)?.text.replace(/ /g, "").length).toBe(250);
});

test("shell mode: waits for the normal box, else shell_mode with nothing typed", async () => {
  for (const w of WIDTHS) expect(readBox(e(`shell-${w}`))?.prompt).toBe("!");
  const a = mk(e("shell-80"));
  const t0 = Date.now();
  expect(await typeLine(sess(), "x", a.deps)).toEqual(refused("shell_mode"));
  expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
  expect(sent(a.argvs)).toEqual([]);
  const b = mk([e("shell-200"), e("idle-200")]);
  expect(await typeLine(sess(), "x", b.deps)).toEqual({ ok: true });
});

test("echo check: Enter only when the box shows exactly the text", async () => {
  const slow = mk(IDLE, { echo: false });
  const r = await typeLine(sess(), "hello", slow.deps);
  expect(r).toEqual({ ok: false, reason: "not_echoed", leftInInput: true });
  expect(sent(slow.argvs).length).toBe(1); // text only, no Enter
  // text shows up late: still typed
  const late = mk([IDLE, IDLE, e("draft-80").replace("hello draft", "hello")], {
    echo: false,
  });
  expect(await typeLine(sess(), "hello", late.deps)).toEqual({ ok: true });
  // merged with a draft that appeared meanwhile
  const merged = mk([IDLE, e("draft-80").replace("hello draft", "old hello")], {
    echo: false,
  });
  expect(await typeLine(sess(), "hello", merged.deps)).toEqual({
    ok: false,
    reason: "draft",
    leftInInput: true,
  });
  expect(sent(merged.argvs).length).toBe(1);
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: SGR
const SGRS = /\x1b\[[0-9;]*m/g;

test("findDialog gets the same text with or without SGR codes", () => {
  for (const w of WIDTHS)
    for (const k of ["dlg", "bash", "ask", "model"]) {
      const plain = fx(`pane-${k}-${w}.txt`);
      const sgr = plain
        .split("\n")
        .map((l) => `\x1b[38;5;244m${l}\x1b[39m`)
        .join("\n");
      expect(findDialog(sgr)).toBe(findDialog(plain));
      expect(findDialog(sgr)).not.toContain("\x1b");
      expect(hasInputBox(sgr)).toBe(false);
    }
});

test("real placeholder (dim) is an empty box; the same text typed for real is a draft", async () => {
  for (const w of WIDTHS) {
    const ph = fx(`pane-ph-idle-${w}.txt`);
    expect(ph).toContain("\x1b[2m");
    expect(ph.replace(SGRS, "")).toContain("Try");
    expect(readBox(ph)).toEqual({ prompt: "❯", text: "" });
    expect(await typeLine(sess(), "x", mk(ph).deps)).toEqual({ ok: true });
  }
  const typedPh = fx("pane-ph-typed-80.txt");
  expect(readBox(typedPh)?.text).toContain("Try");
  const { deps, argvs } = mk(typedPh);
  expect(await typeLine(sess(), "x", deps)).toEqual(refused("draft"));
  expect(sent(argvs)).toEqual([]);
  expect(await typeLine(sess(), "x", mk(e("draft-80")).deps)).toEqual(
    refused("draft"),
  );
});

test("whitespace-only draft (cursor past the prompt) refuses; the placeholder's cursor does not", async () => {
  const { deps, argvs } = mk(fx("pane-ph-idle-80.txt"), { cursor: 5 });
  expect(await typeLine(sess(), "x", deps)).toEqual(refused("draft"));
  expect(sent(argvs)).toEqual([]);
});

test("pasted-text fold: junk cleared with C-u, too_long", async () => {
  const { deps, argvs } = mk(fx("pane-ph-paste-80.txt"), { echo: false });
  // the box is already a "[Pasted text" draft: refused before typing
  expect(await typeLine(sess(), "x", deps)).toEqual(refused("draft"));
  const m = mk([IDLE, fx("pane-ph-paste-80.txt")], { echo: false });
  expect(await typeLine(sess(), "hello", m.deps)).toEqual(refused("too_long"));
  expect(m.argvs.some((a) => a.at(-1) === "C-u")).toBe(true);
  expect(sent(m.argvs).some((a) => a.at(-1) === "Enter")).toBe(false);
  expect(argvs.length).toBeGreaterThan(0);
});

test("leading !: sent alone, shell box awaited, rest echoed in it, then Enter", async () => {
  const shellWith = (t: string) => e("shell-80").replace(/^!.*$/m, `! ${t}`);
  const a = mk([IDLE, e("shell-80"), shellWith("pwd")], { echo: false });
  expect(await typeLine(sess(), "!pwd", a.deps)).toEqual({ ok: true });
  expect(sent(a.argvs).map((x) => x.at(-1))).toEqual(["!", "pwd", "Enter"]);
  // shell mode never appears: undone with C-u, nothing else typed
  const b = mk(IDLE, { echo: false });
  expect(await typeLine(sess(), "!pwd", b.deps)).toEqual(refused("not_echoed"));
  expect(sent(b.argvs).map((x) => x.at(-1))).toEqual(["!", "C-u"]);
  // "!" alone is not a command
  expect(await typeLine(sess(), " ! ", mk(IDLE).deps)).toEqual(
    refused("bad_text"),
  );
});

test("echo compare ignores whitespace and wrap; a screen without the box gets no Enter", async () => {
  const wrapped = IDLE.replace(/^.*❯.*$/m, "❯ hel\n  lo   wor\n  ld");
  const w = mk([IDLE, wrapped], { echo: false });
  expect(await typeLine(sess(), "hello world", w.deps)).toEqual({ ok: true });
  const gone = mk([IDLE, "just text, no box\n"], { echo: false });
  const r = await typeLine(sess(), "hello", gone.deps);
  expect(r).toMatchObject({ ok: false, reason: "dialog", leftInInput: true });
  expect(sent(gone.argvs).some((x) => x.at(-1) === "Enter")).toBe(false);
});

test("a grown box (upper rule scrolled off) after typing still echoes and gets Enter", async () => {
  const grown = "❯ hello\n──────────\n  footer\n";
  const g = mk([IDLE, grown], { echo: false });
  expect(await typeLine(sess(), "hello", g.deps)).toEqual({ ok: true });
});

test("sendEscape debounce boundary: 1999 ms skipped, 2001 ms sent", async () => {
  let t = 10_000;
  const { deps, argvs } = mk(IDLE, { now: () => t });
  const s = sess();
  expect(await sendEscape(s, deps)).toEqual({ ok: true });
  t += 1999;
  expect(await sendEscape(s, deps)).toEqual({ ok: true, skipped: true });
  t += 2; // 2001 ms after the first
  expect(await sendEscape(s, deps)).toEqual({ ok: true });
  expect(sent(argvs).length).toBe(2);
});

test("a real ghost suggestion (dim, cursor at the prompt) is not a draft", async () => {
  const ghost = fx("pane-ph-ghost-200.txt");
  expect(ghost).toContain("echo hi300");
  expect(readBox(ghost)).toEqual({ prompt: "❯", text: "" });
  expect(await typeLine(sess(), "x", mk(ghost).deps)).toEqual({ ok: true });
});

test("captureScreen: visible part only, no escapes, never types; verifyPane failure -> no capture", async () => {
  const { deps, argvs } = mk(IDLE);
  const r = await captureScreen(sess(), deps);
  expect(r).toEqual({ ok: true, text: IDLE });
  const cap = argvs.find((a) => a.includes("capture-pane")) as string[];
  expect(cap).toEqual([
    "tmux",
    "-S",
    "/tmp/s",
    "capture-pane",
    "-p",
    "-J",
    "-t",
    "%3",
  ]);
  expect(sent(argvs)).toEqual([]);
  const bad = mk(IDLE);
  expect(await captureScreen(sess({ claudePid: 999 }), bad.deps)).toEqual(
    refused("pane_mismatch"),
  );
  expect(bad.argvs.some((a) => a.includes("capture-pane"))).toBe(false);
  expect(await captureScreen(sess({ identity: undefined }), bad.deps)).toEqual(
    refused("no_identity"),
  );
  const boom = mk(IDLE, { fail: "capture-pane" });
  expect(await captureScreen(sess(), boom.deps)).toEqual(refused("tmux_error"));
});

test("paneState reads only the bottom of the screen", async () => {
  const { paneState } = await import("./terminal.ts");
  const idleMention = `esc to interrupt\nInterrupted · What should Claude do instead?\nEsc to cancel\n${"talk\n".repeat(20)}${IDLE}`;
  expect(paneState(idleMention)).toMatchObject({
    dialog: false,
    inputBox: true,
    running: false,
    interrupted: false,
  });
  expect(paneState(fx("pane-mid-80.txt"))).toMatchObject({
    running: true,
    dialog: false,
  });
  expect(paneState(fx("pane-dlg-80.txt")).dialog).toBe(true);
  expect(
    paneState(`${IDLE}\nInterrupted · What should Claude do instead?`)
      .interrupted,
  ).toBe(true);
});

test("paneState: dialog needs no input box; running matches the spinner shape, not quoted text", async () => {
  const { paneState } = await import("./terminal.ts");
  // an answer ending with a marker phrase, three lines above an idle box
  const idleLines = IDLE.split("\n");
  const ruleAt = idleLines.findIndex((l) => l.includes("───"));
  const above = ["● ok", "Do you want to proceed?", "Esc to cancel", ""];
  const marked = [
    ...idleLines.slice(0, ruleAt),
    ...above,
    ...idleLines.slice(ruleAt),
  ].join("\n");
  expect(paneState(marked)).toMatchObject({ dialog: false, inputBox: true });
  for (const f of [
    "pane-dlg-80",
    "pane-bash-80",
    "pane-ask-200",
    "pane-plan-80",
    "pane-write-80",
  ])
    expect(paneState(fx(`${f}.txt`))).toMatchObject({
      dialog: true,
      inputBox: false,
    });
  // a todo list (10 lines) between the spinner and the box
  const mid = fx("pane-mid-80.txt").split("\n");
  const at = mid.findIndex((l) => l.includes("Synthesizing"));
  const todo = Array.from({ length: 10 }, (_, i) => `  ☐ task ${i}`);
  const withTodo = [
    ...mid.slice(0, at + 1),
    ...todo,
    ...mid.slice(at + 1),
  ].join("\n");
  const spin = `✻ Working… (3s · esc to interrupt)\n${todo.join("\n")}\n${IDLE}`;
  expect(paneState(spin).running).toBe(true);
  expect(paneState(withTodo).running).toBe(true);
  // quoted phrase in the conversation, with and without the glyph, far above or near the box
  expect(paneState(`● press esc to interrupt to stop\n${IDLE}`).running).toBe(
    false,
  );
  expect(
    paneState(`  see "esc to interrupt" in the docs\n${IDLE}`).running,
  ).toBe(false);
  // window boundary: the spinner line 25th from the bottom counts, the 26th does not
  const fill = (n: number) =>
    Array.from({ length: n }, (_, i) => `row ${i}`).join("\n");
  expect(paneState(`✻ Working… (esc to interrupt)\n${fill(24)}`).running).toBe(
    true,
  );
  expect(paneState(`✻ Working… (esc to interrupt)\n${fill(25)}`).running).toBe(
    false,
  );
  // dialog window: marker 12th from the bottom counts, 13th does not (no box)
  expect(paneState(`Esc to cancel\n${fill(11)}`).dialog).toBe(true);
  expect(paneState(`Esc to cancel\n${fill(12)}`).dialog).toBe(false);
  // Interrupted: last 4 lines only
  const I = "Interrupted · What should Claude do instead?";
  expect(paneState(`${I}\n${fill(3)}`).interrupted).toBe(true);
  expect(paneState(`${I}\n${fill(4)}`).interrupted).toBe(false);
});

// Startup transient: the box rules are on screen but the ❯ line is not (yet).
for (const w of ["80", "200"]) {
  const START = fx(`pane-start-${w}.txt`);
  const noPrompt = START.split("\n")
    .filter((l) => !l.includes("❯"))
    .join("\n");

  test(`typeLine waits for the input box to appear (${w} cols)`, async () => {
    expect(hasInputBox(noPrompt)).toBe(false);
    expect(hasMarker(noPrompt)).toBe(false);
    const { deps, argvs } = mk([noPrompt, START]);
    expect(await typeLine(sess(), "/kickoff", deps)).toEqual({ ok: true });
    expect(sent(argvs)[0]?.at(-1)).toBe("/kickoff");
  });

  test(`typeLine refuses «dialog» when the box never appears (${w} cols)`, async () => {
    const { deps, argvs } = mk(noPrompt);
    const t0 = Date.now();
    expect(await typeLine(sess(), "/kickoff", deps)).toMatchObject(
      refused("dialog"),
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    expect(sent(argvs)).toEqual([]);
  });
}

test("typeLine refuses at once on a visible marker, without waiting", async () => {
  const { deps, argvs } = mk(fx("pane-dlg-80.txt"));
  const t0 = Date.now();
  expect(await typeLine(sess(), "x", deps)).toMatchObject(refused("dialog"));
  expect(Date.now() - t0).toBeLessThan(500);
  expect(argvs.filter((a) => a.includes("capture-pane")).length).toBe(1);
});

test("a blank redraw after typing is waited out, not refused as a dialog", async () => {
  // captures: pre-typing box, blank redraw after typing, box again
  const seq = [IDLE, "", IDLE];
  const m = mk(seq);
  expect(await typeLine(sess(), "ciao", m.deps)).toEqual({ ok: true });
  expect(sent(m.argvs).at(-1)).toEqual([
    "tmux",
    "-S",
    "/tmp/s",
    "send-keys",
    "-t",
    "%3",
    "Enter",
  ]);
});

const dfx = (n: string) =>
  readFileSync(
    join(import.meta.dir, "fixtures", "dialog", `${n}-80.txt`),
    "utf8",
  );

const A = dfx("A-initial");

test("sendDialogKey: only whitelisted keys, only on a parsed dialog, argv without a shell", async () => {
  const { deps, argvs } = mk(A);
  expect(await sendDialogKey(sess(), "2", deps, A)).toEqual({ ok: true });
  expect(sent(argvs)).toEqual([
    ["tmux", "-S", "/tmp/s", "send-keys", "-t", "%3", "2"],
  ]);
  for (const k of ["Down", "Up", "Enter", "Escape", "0", "9"] as const)
    expect((await sendDialogKey(sess(), k, deps, A)).ok).toBe(true);
  const n = argvs.length;
  expect(await sendDialogKey(sess(), "C-c" as never, deps, A)).toEqual(
    refused("bad_text"),
  );
  expect(await sendDialogKey(sess(), "10" as never, deps, A)).toEqual(
    refused("bad_text"),
  );
  expect(argvs.length).toBe(n);
});

test("sendDialogKey: no key on an idle pane, a permission dialog or a changed pane", async () => {
  for (const pane of [IDLE, dfx("E-permission"), dfx("D-afterEsc")]) {
    const { deps, argvs } = mk(pane);
    expect(await sendDialogKey(sess(), "Enter", deps, pane)).toEqual(
      refused("dialog"),
    );
    expect(sent(argvs)).toEqual([]);
  }
  const { deps, argvs } = mk(dfx("A-down"));
  expect(await sendDialogKey(sess(), "Enter", deps, A)).toEqual(
    refused("dialog"),
  );
  expect(sent(argvs)).toEqual([]);
});

test("sendDialogKey: refused for a wrong pane or a dead session", async () => {
  const { deps, argvs } = mk(A);
  expect(
    await sendDialogKey(sess({ tmuxPane: undefined }), "1", deps, A),
  ).toEqual(refused("not_ready"));
  expect(
    await sendDialogKey(sess(), "1", { ...deps, isLive: () => false }, A),
  ).toEqual(refused("dead"));
  expect(sent(argvs)).toEqual([]);
});

test("sendDialogKey: an Escape counts for sendEscape's debounce", async () => {
  const { deps, argvs } = mk(A);
  const s = sess();
  expect(await sendDialogKey(s, "Escape", deps, A)).toEqual({ ok: true });
  expect(await sendEscape(s, deps)).toEqual({ ok: true, skipped: true });
  expect(sent(argvs).length).toBe(1);
});

test("sendDialogText: literal, only where typing lands, one clean line", async () => {
  const C = dfx("C-press4");
  const { deps, argvs } = mk(C);
  expect(await sendDialogText(sess(), "a;", deps, C)).toEqual({ ok: true });
  expect(sent(argvs)).toEqual([
    ["tmux", "-S", "/tmp/s", "send-keys", "-t", "%3", "-l", "--", "a\\;"],
  ]);
  const idle = mk(A); // a dialog, but nothing takes text
  expect(await sendDialogText(sess(), "x", idle.deps, A)).toEqual(
    refused("dialog"),
  );
  expect(sent(idle.argvs)).toEqual([]);
  // multi-select: its digit checked the free-text row, the cursor is still elsewhere
  const I = dfx("I-press4");
  const multi = mk(I);
  expect(await sendDialogText(sess(), "abc", multi.deps, I)).toEqual({
    ok: true,
  });
  // text already in that row: nothing more is typed
  const T = dfx("I-typed");
  expect((await sendDialogText(sess(), "abc", mk(T).deps, T)).ok).toBe(true); // still edit mode
  const done = dfx("I-afterEnter");
  expect(await sendDialogText(sess(), "abc", mk(done).deps, done)).toEqual(
    refused("dialog"),
  );
});

test("sendDialogText: bad text and the MAX_CHARS boundary", async () => {
  const C = dfx("C-press4");
  const bad = mk(C);
  for (const t of ["a\nb", "a\x1bb", "", " ", "x".repeat(701)])
    expect(await sendDialogText(sess(), t, bad.deps, C)).toEqual(
      refused("bad_text"),
    );
  expect(bad.argvs).toEqual([]);
  expect((await sendDialogText(sess(), "x".repeat(700), bad.deps, C)).ok).toBe(
    true,
  );
});

test("a native dialog (lower-case footer) is a dialog for paneState and hasMarker; an idle pane is not", () => {
  expect(hasMarker(A)).toBe(true);
  expect(paneState(A).dialog).toBe(true);
  const idle = fx("pane-idle-80.txt");
  expect(hasMarker(idle)).toBe(false);
  expect(paneState(idle).dialog).toBe(false);
});

test("a dialog Escape right after another Escape is refused (rewind picker); after 2 s it goes", async () => {
  let now = 1000;
  const { deps, argvs } = mk(A, { now: () => now });
  const s = sess();
  expect((await sendDialogKey(s, "Escape", deps, A)).ok).toBe(true);
  expect(await sendDialogKey(s, "Escape", deps, A)).toEqual(refused("dialog"));
  expect(await sendEscape(s, deps)).toEqual({ ok: true, skipped: true });
  expect(sent(argvs).length).toBe(1);
  now = 3000;
  expect((await sendDialogKey(s, "Escape", deps, A)).ok).toBe(true);
});
