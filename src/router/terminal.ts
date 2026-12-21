// Types one line into a chat's tmux pane (Phase 3). Only while Claude Code's normal input box is at the
// bottom of the screen and no dialog marker is visible; never into a pane that is not the chat's Claude
// Code. The text is never logged.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { home as homeDir } from "../shared/paths.ts";
import { readStat } from "../shared/proc.ts";
import { cut } from "../shared/text.ts";
import { parseDialog } from "./dialog.ts";
import { log } from "./log.ts";
import { canType, type PaneDeps, verifyPane } from "./pane.ts";
import type { Session } from "./registry.ts";

export type TerminalDeps = PaneDeps & {
  isLive: (s: Session) => boolean;
  /** Test seams for the vim check: settings home (default `$HOME`) and file reader. */
  home?: string;
  readFile?: (path: string) => string;
  /** Test seam: clock for the Escape debounce (default `Date.now`). */
  now?: () => number;
};
export type TypeResult =
  | { ok: true /** a second Escape within 2 s was ignored */; skipped?: true }
  | {
      ok: false;
      reason:
        | "multiline"
        | "too_long"
        | "bad_text"
        | "not_ready"
        | "no_identity"
        | "draft"
        | "not_echoed"
        | "shell_mode"
        | "pane_mismatch"
        | "dead"
        | "dialog"
        | "vim_mode"
        | "tmux_error";
      dialog?: string;
      /** The text was typed but Enter was withheld because a dialog opened: it is still in the terminal. */
      leftInInput?: true;
    };

// Claude folds longer input into "[Pasted text #N]", which cannot be echo-checked
export const MAX_CHARS = 700;
const TMUX_MS = 1000;
// Claude Code 2.1.332 dialog footers and titles (fixtures/pane-*.txt); a second line of defence behind
// the input-box check, matched on the whitespace-collapsed screen so wrapped footers still match.
const MARKERS = [
  "Do you want to proceed?",
  "Would you like to proceed?",
  "Esc to cancel",
  "Esc to close",
  "Esc to go back",
  "Esc to exit",
  "Esc to dismiss",
  "Enter to confirm",
];
// NUL..US, DEL, C1, U+2028/2029: would be keys (Ctrl-C, Esc, ...) or break the line
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const BAD_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/u;
const INVISIBLE = /[\s\p{Cf}]/gu;
const RULE = /^[─▔]{3,}$/;
// Claude Code 2.1.346 writes the session name (`--name`, every ctg chat) into the box's upper rule only: `──── name ─`
const TOP_RULE = /^[─▔]{3,}(?: \S(?:.*\S)? [─▔]+)?$/u;
// shortcut: the background-agents panel as seen on Claude Code 2.1.346 ("● main", then "◯ <agent> …" rows); extend if it changes
const PANEL_MAX = 10;
const INPUT_MAX_LINES = 100; // a long typed line wraps over many rows

// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences
const SGR = /\x1b\[[0-9;:]*m/g;
// Claude's placeholder (and prompt suggestion) is SGR 2 (dim) up to the next reset: real panes, fixtures pane-e-*.
// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences
const DIM = /\x1b\[2m.*?(?:\x1b\[(?:0|22)?m|$)/g;
const plainOf = (raw: string) => raw.replace(SGR, "");

// Where the box sits: indexes of the rules and of its first row (lines are plain, trimmed).
function locate(lines: string[], grown: boolean) {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  // background agents panel under the footer (blank line, "● main", "◯ <agent> …" rows): not part of the box
  let p = end;
  while (p > 0 && end - p < PANEL_MAX && /^◯\s/u.test(lines[p - 1] ?? "")) p--;
  if (lines[p - 1] === "● main" && lines[p - 2] === "") {
    end = p - 2;
    while (end > 0 && lines[end - 1] === "") end--;
  }
  let low = end - 1;
  while (low >= 0 && !RULE.test(lines[low] ?? "")) low--;
  if (low < 0 || end - 1 - low > 2) return null; // footer: one or two lines under the lower rule
  let top = low - 1;
  while (top >= 0 && !TOP_RULE.test(lines[top] ?? "")) top--;
  const first = top + 1;
  if (low - first < 1 || low - first > INPUT_MAX_LINES) return null;
  if (top < 0 && !grown) return null;
  return { top, first, low };
}

/** Box prompt and the typed text in it (placeholder and dim ghost text left out); null: no box. */
export function readBox(
  raw: string,
  grown = false,
): { prompt: string; text: string } | null {
  const rawLines = raw.split("\n");
  const box = locate(
    rawLines.map((l) => plainOf(l).trim()),
    grown,
  );
  if (!box) return null;
  const rows = rawLines
    .slice(box.first, box.low)
    .map((l) => l.replace(DIM, "").replace(SGR, "").trim());
  const m = /^([❯!])\s*(.*)$/su.exec(rows[0] ?? "");
  if (!m) return { prompt: rows[0]?.[0] ?? "", text: "" };
  return { prompt: m[1] ?? "", text: [m[2], ...rows.slice(1)].join(" ") };
}

/**
 * The input box: [rule, `❯ input` (+ wrapped lines), rule, footer (1-2 lines)] at the bottom of the screen
 * (fixtures pane-idle-*, pane-mid-*, 80 and 200 columns). `grown`: after typing, the box may reach past the
 * top of the screen, so its upper rule can be missing.
 */
export function hasInputBox(screen: string, grown = false): boolean {
  const lines = plainOf(screen)
    .split("\n")
    .map((l) => l.trim());
  const box = locate(lines, grown);
  if (!box) return false;
  if (box.top < 0) return true;
  const prompt = lines[box.first] ?? "";
  return prompt.startsWith("❯") && !/^❯\s*\d+\./.test(prompt);
}

/** The dialog's text: from the bottom up to its top edge, else the last 8 non-empty lines; cut to 300. */
export function findDialog(screen: string): string {
  const lines = plainOf(screen)
    .split("\n")
    .map((l) => l.trim());
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end--;
  const nonEmpty = (from: number) =>
    lines.slice(from, end).filter((l) => l !== "").length;
  let top = -1;
  for (let i = end - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    // a rule with at most the footer under it sits inside the box (AskUserQuestion), not at its top
    if (RULE.test(l) && nonEmpty(i + 1) > 2) {
      top = i;
      break;
    }
    if (l === "" && lines[i - 1] === "" && nonEmpty(i) > 0) {
      top = i;
      break;
    }
  }
  const block =
    top >= 0
      ? lines.slice(top + 1, end)
      : lines
          .slice(0, end)
          .filter((l) => l !== "")
          .slice(-8);
  return cut(
    block.filter((l) => l !== "" && !/^[─▔╌]+$/.test(l)).join("\n"),
    300,
  );
}

// typeLine's gate: the whole screen, stricter on purpose (a marker anywhere refuses typing).
export function hasMarker(screen: string): boolean {
  const flat = plainOf(screen).replace(/\s+/g, " ");
  // a native dialog with a lower-case footer carries none of the markers
  return MARKERS.some((m) => flat.includes(m)) || parseDialog(screen) !== null;
}

const DIALOG_LINES = 12; // fixtures pane-*: a dialog's title or footer sits within its last 12 non-empty lines
const FOOTER_LINES = 4; // the input box and the status line under it sit in the last 4
const SPINNER_LINES = 25; // a todo list or agents panel can sit between the spinner and the input box
const INTERRUPTED_LINE = /Interrupted · What should Claude do instead\?/;
const ESC_INT = /esc to interrupt/i;
// the spinner / mode-line shape: starts with a glyph (✻ Working… (3s · esc to interrupt), ⏸ manual mode on · …)
const SPINNER_SHAPE = /^[✻✶✳✢✽✺·*⏸⏵]\s.*esc to interrupt/i;

/**
 * What the pane shows now. Every predicate reads only the bottom non-empty lines, never the whole conversation:
 * `dialog` = a marker in the last DIALOG_LINES with no input box (a dialog replaces the box; a marker phrase
 * ending an answer sits above a live box); `running` = «esc to interrupt» on the last line (status footer) or
 * on a glyph-led line in the last SPINNER_LINES (a quoted phrase in conversation text has no glyph).
 */
export function paneState(screen: string): {
  dialog: boolean;
  inputBox: boolean;
  running: boolean;
  interrupted: boolean;
} {
  const lines = plainOf(screen)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const flat = lines.slice(-DIALOG_LINES).join(" ").replace(/\s+/g, " ");
  const inputBox = hasInputBox(screen);
  return {
    dialog:
      !inputBox &&
      (MARKERS.some((m) => flat.includes(m)) || parseDialog(screen) !== null),
    inputBox,
    running:
      ESC_INT.test(lines.at(-1) ?? "") ||
      lines.slice(-SPINNER_LINES).some((l) => SPINNER_SHAPE.test(l)),
    interrupted: lines
      .slice(-FOOTER_LINES)
      .some((l) => INTERRUPTED_LINE.test(l)),
  };
}

// In vim editor mode NORMAL looks like idle and typed text would run as vim commands. The most specific
// settings file that sets `editorMode` wins; missing or invalid files are skipped. Read-only.
function usesVim(s: Session, deps: TerminalDeps): boolean {
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const home = deps.home ?? homeDir();
  for (const f of [
    join(s.projectDir, ".claude", "settings.local.json"),
    join(s.projectDir, ".claude", "settings.json"),
    join(home, ".claude", "settings.json"),
  ]) {
    try {
      const mode = (JSON.parse(read(f)) as { editorMode?: unknown }).editorMode;
      if (mode !== undefined) return mode === "vim";
    } catch {}
  }
  return false;
}

/** One call per session at a time. Each caller owns a chain (press.ts wraps whole runs, whose keys use ours: no nesting). */
export function perSession() {
  const tails = new WeakMap<Session, Promise<unknown>>();
  return <T>(s: Session, fn: () => Promise<T>): Promise<T> => {
    const run = (tails.get(s) ?? Promise.resolve()).then(fn, fn);
    tails.set(
      s,
      run.catch(() => {}),
    );
    return run;
  };
}
// text + Enter of one message finish before the next starts
const serial = perSession();

const refuse = (
  s: Session,
  reason: Exclude<TypeResult, { ok: true }>["reason"],
  extra: { dialog?: string; leftInInput?: true } = {},
): TypeResult => {
  log("terminal.refused", { pid: s.claudePid, reason });
  return { ok: false, reason, ...extra };
};

// Checks shared by typeLine and sendEscape: ready, right pane.
async function gate(
  s: Session,
  deps: TerminalDeps,
): Promise<{ pane: string; sock: string } | TypeResult> {
  if (!canType(s).ok || !s.tmuxSocket || !s.tmuxPane)
    return refuse(s, "not_ready");
  if (!s.identity) return refuse(s, "no_identity");
  if (!(await verifyPane(s, deps))) return refuse(s, "pane_mismatch");
  return { pane: s.tmuxPane, sock: s.tmuxSocket };
}

function alive(s: Session, deps: TerminalDeps): boolean {
  const st = s.identity?.starttime;
  return (
    st !== undefined &&
    deps.isLive(s) &&
    readStat(s.claudePid, deps.procRoot)?.starttime === st
  );
}

const squash = (t: string) => t.replace(INVISIBLE, "");
// tmux reads a final argument ending in ";" as a command separator, even after "--": `\;` is a literal ";".
const tmuxArg = (t: string) => (t.endsWith(";") ? `${t.slice(0, -1)}\\;` : t);
const ECHO_MS = 800;
const SHELL_MS = 1500;
const BOX_MS = 1500; // a fresh or redrawing pane may show the box rules before the prompt line
const POLL_MS = 50;

export function typeLine(
  s: Session,
  text: string,
  deps: TerminalDeps,
): Promise<TypeResult> {
  if (/[\r\n]/.test(text)) return Promise.resolve(refuse(s, "multiline"));
  if (text.length > MAX_CHARS) return Promise.resolve(refuse(s, "too_long"));
  if (!dialogTextOk(text) || text.trim() === "!")
    return Promise.resolve(refuse(s, "bad_text"));
  return serial(s, () => doType(s, text, deps));
}

async function doType(
  s: Session,
  text: string,
  deps: TerminalDeps,
): Promise<TypeResult> {
  const g = await gate(s, deps);
  if (!("pane" in g)) return g;
  const tmux = ["tmux", "-S", g.sock];
  const capture = () =>
    deps.run(
      [...tmux, "capture-pane", "-p", "-e", "-J", "-t", g.pane],
      TMUX_MS,
    );
  let typed = false;
  if (usesVim(s, deps)) return refuse(s, "vim_mode");
  try {
    let screen = await capture();
    if (/-- (INSERT|NORMAL) --/.test(screen)) return refuse(s, "vim_mode");
    // `!` box: shell mode (a leftover of the owner); give it a moment to leave, never type into it
    for (
      const t0 = Date.now();
      readBox(screen)?.prompt === "!" && Date.now() - t0 < SHELL_MS;
    ) {
      await Bun.sleep(POLL_MS);
      screen = await capture();
    }
    if (readBox(screen)?.prompt === "!") return refuse(s, "shell_mode");
    // no box and no marker: a startup/redraw transient; wait for the box (a visible marker refuses at once)
    for (
      const t0 = Date.now();
      !hasInputBox(screen) && !hasMarker(screen) && Date.now() - t0 < BOX_MS;
    ) {
      await Bun.sleep(POLL_MS);
      screen = await capture();
    }
    if (!hasInputBox(screen) || hasMarker(screen))
      return refuse(s, "dialog", { dialog: findDialog(screen) });
    if (squash(readBox(screen)?.text ?? "") !== "") return refuse(s, "draft");
    // a whitespace-only draft is invisible in the capture: the cursor sits past the prompt ("❯ " = 2 cells)
    const cx = await deps.run(
      [...tmux, "display-message", "-p", "-t", g.pane, "#{cursor_x}"],
      TMUX_MS,
    );
    if (Number(cx) > 2) return refuse(s, "draft");
    if (!alive(s, deps)) return refuse(s, "dead");
    const send = (t: string) =>
      deps.run(
        [...tmux, "send-keys", "-t", g.pane, "-l", "--", tmuxArg(t)],
        TMUX_MS,
      );
    const clear = () =>
      deps
        .run([...tmux, "send-keys", "-t", g.pane, "C-u"], TMUX_MS)
        .catch(() => {});
    // Claude consumes a leading "!" to enter shell mode: send it alone, wait for the `!` box, then the rest.
    let prompt = "❯";
    let body = text;
    typed = true;
    if (text.startsWith("!")) {
      await send("!");
      body = text.slice(1);
      prompt = "!";
      let shell = false;
      for (const t0 = Date.now(); !shell; ) {
        const sc = await capture();
        shell = readBox(sc, true)?.prompt === "!" && !hasMarker(sc);
        if (shell) break;
        if (Date.now() - t0 >= ECHO_MS) break;
        await Bun.sleep(POLL_MS);
      }
      if (!shell) {
        await clear();
        return refuse(s, "not_echoed");
      }
    }
    await send(body);
    // Enter only once the box shows exactly our text (send-keys is async to the app), and no dialog opened.
    const want = squash(body);
    let after = "";
    for (const t0 = Date.now(); ; ) {
      after = await capture();
      const box = readBox(after, true);
      // a marker refuses at once; a missing box without one is a redraw: keep polling until ECHO_MS
      const gone =
        prompt === "❯" ? !hasInputBox(after, true) : box?.prompt !== "!";
      if (hasMarker(after) || (gone && Date.now() - t0 >= ECHO_MS))
        return refuse(s, "dialog", {
          dialog: findDialog(after),
          leftInInput: true,
        });
      if (gone) {
        await Bun.sleep(POLL_MS);
        continue;
      }
      if (/\[Pasted text/.test(box?.text ?? "")) {
        await clear();
        return refuse(s, "too_long");
      }
      const got = squash(box?.text ?? "");
      if (got === want) break;
      if (got.includes(want)) return refuse(s, "draft", { leftInInput: true });
      if (Date.now() - t0 >= ECHO_MS)
        return refuse(s, "not_echoed", { leftInInput: true });
      await Bun.sleep(POLL_MS);
    }
    await deps.run([...tmux, "send-keys", "-t", g.pane, "Enter"], TMUX_MS);
  } catch {
    // never log the error: Bun's spawn errors echo the arguments, i.e. the text
    log("terminal.tmux_error", { pid: s.claudePid, reason: "tmux" });
    if (typed)
      await deps
        .run([...tmux, "send-keys", "-t", g.pane, "C-u"], TMUX_MS)
        .catch(() => {});
    return { ok: false, reason: "tmux_error" };
  }
  return { ok: true };
}

const lastEsc = new WeakMap<Session, number>();

/** Esc without a marker check: /stop must work with a dialog open. */
export function sendEscape(
  s: Session,
  deps: TerminalDeps,
): Promise<TypeResult> {
  return serial(s, async () => {
    const g = await gate(s, deps);
    if (!("pane" in g)) return g;
    if (!alive(s, deps)) return refuse(s, "dead");
    // two Escapes in a row open Claude's rewind picker
    if ((deps.now ?? Date.now)() - (lastEsc.get(s) ?? -Infinity) < 2000)
      return { ok: true, skipped: true };
    try {
      await deps.run(
        ["tmux", "-S", g.sock, "send-keys", "-t", g.pane, "Escape"],
        TMUX_MS,
      );
    } catch {
      log("terminal.tmux_error", { pid: s.claudePid, reason: "tmux" });
      return { ok: false, reason: "tmux_error" };
    }
    lastEsc.set(s, (deps.now ?? Date.now)());
    return { ok: true };
  });
}

/** Read-only (R-68): the visible part of the chat's pane, no escapes (no `-e`), no scrollback (no `-S`); never types. */
export async function captureScreen(
  s: Session,
  deps: TerminalDeps,
): Promise<{ ok: true; text: string } | Extract<TypeResult, { ok: false }>> {
  const g = await gate(s, deps);
  if (!("pane" in g)) return g as Extract<TypeResult, { ok: false }>;
  try {
    const text = await deps.run(
      ["tmux", "-S", g.sock, "capture-pane", "-p", "-J", "-t", g.pane],
      TMUX_MS,
    );
    return { ok: true, text };
  } catch {
    log("terminal.tmux_error", { pid: s.claudePid, reason: "tmux" });
    return { ok: false, reason: "tmux_error" };
  }
}

// --- Keys for an AskUserQuestion dialog (Phase 35, R-134). Exported only for press.ts: typeLine stays the only
// path for prompts. Each call re-captures the pane inside the typing serial and sends only while the pane is a
// parsed dialog (and, when `expect` is given, still byte-identical to the pane the caller decided on).
export type DialogKey =
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "Down"
  | "Up"
  | "Left"
  | "Enter"
  | "Escape";
const DIALOG_KEYS: ReadonlySet<string> = new Set([
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "Down",
  "Up",
  "Left",
  "Enter",
  "Escape",
]);

/** Text allowed into a dialog's free-text row: one line, no control characters, not blank, ≤ MAX_CHARS. */
export const dialogTextOk = (t: string): boolean =>
  !/[\r\n]/.test(t) &&
  t.length <= MAX_CHARS &&
  squash(t) !== "" &&
  !BAD_CHARS.test(t);

// Free-text target: the row is in edit mode, or (multi-select) its digit just checked it and typing lands there.
const textTarget = (d: NonNullable<ReturnType<typeof parseDialog>>) =>
  d.screen === "question" &&
  (d.editing ||
    d.rows.some(
      (r) => r.kind === "other" && r.checked === true && r.placeholder,
    ));

function dialogSend(
  s: Session,
  args: string[],
  deps: TerminalDeps,
  expect: string,
  text?: true,
): Promise<TypeResult> {
  return serial(s, async () => {
    const g = await gate(s, deps);
    if (!("pane" in g)) return g;
    if (!alive(s, deps)) return refuse(s, "dead");
    const tmux = ["tmux", "-S", g.sock];
    try {
      const pane = await deps.run(
        [...tmux, "capture-pane", "-p", "-J", "-t", g.pane],
        TMUX_MS,
      );
      const d = parseDialog(pane);
      // two Escapes in a row open Claude's rewind picker
      if (
        args[0] === "Escape" &&
        (deps.now ?? Date.now)() - (lastEsc.get(s) ?? -Infinity) < 2000
      )
        return refuse(s, "dialog");
      if (!d || pane !== expect || (text && !textTarget(d)))
        return refuse(s, "dialog");
      await deps.run([...tmux, "send-keys", "-t", g.pane, ...args], TMUX_MS);
    } catch {
      log("terminal.tmux_error", { pid: s.claudePid, reason: "tmux" });
      return { ok: false, reason: "tmux_error" };
    }
    // a /stop right after must not send a second Escape (rewind picker)
    if (args[0] === "Escape") lastEsc.set(s, (deps.now ?? Date.now)());
    return { ok: true };
  });
}

export function sendDialogKey(
  s: Session,
  key: DialogKey,
  deps: TerminalDeps,
  expect: string,
): Promise<TypeResult> {
  if (!DIALOG_KEYS.has(key)) return Promise.resolve(refuse(s, "bad_text"));
  return dialogSend(s, [key], deps, expect);
}

/** Literal text into the free-text row; only while that row takes typing. */
export function sendDialogText(
  s: Session,
  text: string,
  deps: TerminalDeps,
  expect: string,
): Promise<TypeResult> {
  if (!dialogTextOk(text)) return Promise.resolve(refuse(s, "bad_text"));
  return dialogSend(s, ["-l", "--", tmuxArg(text)], deps, expect, true);
}
