// Answers a native AskUserQuestion dialog by pressing its keys (Phase 35, R-133/R-134/R-139).
// Every key is decided from a fresh capture of the pane and sent only if the pane is still exactly that
// capture (terminal.ts re-checks inside the typing serial). Anything unexpected stops the run: never a blind key.
// Never logs question, answer or pane text.
import { type Dialog, type DialogRow, parseDialog } from "./dialog.ts";
import { log } from "./log.ts";
import type { Session } from "./registry.ts";
import {
  captureScreen,
  type DialogKey,
  dialogTextOk,
  perSession,
  sendDialogKey,
  sendDialogText,
  type TerminalDeps,
  type TypeResult,
} from "./terminal.ts";

export type Want = {
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: string[];
  }[];
  answers: (
    | { kind: "options"; idx: number[] }
    | { kind: "other"; text: string }
  )[];
};
export type PressFail =
  | "mismatch"
  | "no_dialog"
  | "tmux"
  | "timeout"
  | "gone"
  | "bad_text";
export type PressResult = { ok: true } | { ok: false; reason: PressFail };

const MAX_KEYS = 60;
const ESC_WINDOW_MS = 2000; // terminal.ts refuses a second Escape inside this window
const POLL_MS = 50;

type St = {
  cur: number; // question being answered (monotonic, derived from the pane)
  finished: boolean; // the key that completes `cur` was sent
  typed: boolean; // the free text of `cur` was sent
  opened: boolean; // the digit of the free-text row was sent
  downs: number;
  submitted: boolean; // the last key of the whole dialog was sent
  started: boolean; // answering began: the run never rewinds (Left) again
};
type Step =
  | { key: DialogKey; commit?: () => void }
  | { text: string; commit: () => void }
  | { done: true }
  | { fail: PressFail };
const fail = (reason: PressFail): Step => ({ fail: reason });

/** Does the dialog belong to this form: tab headers, and the shown question/answers. */
function sameForm(d: Dialog, want: Want): boolean {
  const n = want.questions.length;
  const heads = want.questions.map((q) => q.header);
  const exp = n === 1 ? heads : [...heads, "Submit"];
  if (
    d.tabs.length !== exp.length ||
    d.tabs.some((t, i) => t.header !== exp[i])
  )
    return false;
  if (d.screen === "review")
    return (
      n > 1 &&
      d.answers.length === n &&
      d.answers.every((a, i) => a.header === heads[i])
    );
  const hits = want.questions.filter((q) => q.question === d.question);
  const q = hits[0];
  return (
    hits.length === 1 &&
    q !== undefined &&
    d.multi === q.multiSelect &&
    sameLabels(d, q.options)
  );
}
/** The pane shows this form's dialog (the check every key is decided under). */
export const shows = (pane: string, want: Want): boolean => {
  const d = parseDialog(pane);
  return d !== null && sameForm(d, want);
};

/** The one-question dialog on the pane as a form; "multi" = several questions (not rebuildable); null = no dialog. */
export function formFromPane(pane: string):
  | {
      question: string;
      header: string;
      multiSelect: boolean;
      options: { label: string; description?: string }[];
    }
  | "multi"
  | null {
  const d = parseDialog(pane);
  if (!d) return null;
  if (d.screen !== "question" || d.tabs.length > 1) return "multi";
  return {
    question: d.question,
    header: d.tabs[0]?.header ?? "",
    multiSelect: d.multi,
    options: d.rows
      .filter((r) => r.kind === "option")
      .map((r) => ({
        label: r.label,
        ...(r.description ? { description: r.description } : {}),
      })),
  };
}
// Wrapped labels land in `description` (the parser cannot tell them apart): compare whitespace-normalised
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const fieldOf = (r: DialogRow) =>
  norm(r.description ? `${r.label} ${r.description}` : r.label);
const isPlaceholder = (r: DialogRow) => r.placeholder === true;
function sameLabels(
  d: Extract<Dialog, { screen: "question" }>,
  opts: string[],
) {
  const rows = d.rows.filter((r) => r.kind === "option");
  return (
    rows.length === opts.length &&
    rows.every((r, i) => {
      const o = norm(opts[i] as string);
      const l = norm(r.label);
      return l === o || (o.startsWith(l) && fieldOf(r).startsWith(o));
    })
  );
}

const wanted = (
  q: Want["questions"][number],
  a: Want["answers"][number],
): string =>
  norm(
    a.kind === "other"
      ? a.text
      : [...a.idx]
          .sort((x, y) => x - y)
          .map((i) => q.options[i])
          .join(", "),
  );

/** Every answer against its question, before the first key; for forms.ts to vet an «Altro» text up front. */
export function checkWant(want: Want): PressFail | null {
  const { questions, answers } = want;
  if (questions.length === 0 || answers.length !== questions.length)
    return "mismatch";
  for (const [i, q] of questions.entries()) {
    const a = answers[i] as Want["answers"][number];
    if (q.options.length < 1 || q.options.length > 8) return "mismatch"; // a digit selects each row
    if (a.kind === "other") {
      if (!dialogTextOk(a.text)) return "bad_text";
    } else if (
      a.idx.length === 0 ||
      new Set(a.idx).size !== a.idx.length ||
      a.idx.some(
        (x) => !Number.isInteger(x) || x < 0 || x >= q.options.length,
      ) ||
      (!q.multiSelect && a.idx.length !== 1)
    )
      return "mismatch";
  }
  return null;
}

function decide(d: Dialog | null, want: Want, st: St): Step {
  if (!d) return st.submitted ? { done: true } : fail("no_dialog");
  if (st.submitted || !sameForm(d, want)) return fail("mismatch");
  const n = want.questions.length;
  // R-136: a part-way dialog is rewound to question 1 (Left, one verified key at a time) and answered from there
  const back = !st.started && d.footer.includes("←");
  if (d.screen === "review") {
    if (back) return { key: "Left" };
    if (st.cur !== n - 1 || !st.finished) return fail("mismatch");
    const ok = want.questions.every(
      (q, i) =>
        norm(d.answers[i]?.answer ?? "") ===
        wanted(q, want.answers[i] as Want["answers"][number]),
    );
    if (!ok || d.rows[d.cursor]?.kind !== "submit") return fail("mismatch");
    return {
      key: "Enter",
      commit: () => {
        st.submitted = true;
      },
    };
  }
  // the active question, by its text (the parser's `active` is inferred)
  const qi = want.questions.findIndex((q) => q.question === d.question);
  if (back && qi > 0) return { key: "Left" };
  if (!st.started) {
    st.started = true;
    st.cur = qi; // no way back (edit mode, multi Next row) or question 1: start where the screen is
  }
  if (qi !== st.cur && !(qi === st.cur + 1 && st.finished))
    return fail("mismatch");
  if (qi !== st.cur)
    Object.assign(st, {
      cur: qi,
      finished: false,
      typed: false,
      opened: false,
      downs: 0,
    });
  // the key that completes a question is never decided twice, whatever the redraw shows
  if (st.finished) return fail("mismatch");
  if (n > 1 && d.tabs.some((t, j) => j < n && j < qi && !t.done))
    return fail("mismatch");
  const q = want.questions[qi] as Want["questions"][number];
  const a = want.answers[qi];
  if (!a || checkWant(want)) return fail("mismatch");
  const last = qi === n - 1;
  const finish = (): (() => void) => () => {
    st.finished = true;
    if (last && n === 1) st.submitted = true;
  };
  const other = d.rows.findIndex((r) => r.kind === "other");
  const o = d.rows[other];
  if (!o || o.n === null) return fail("mismatch");
  const digit = (n: number) => String(n) as DialogKey;
  const type = (text: string): Step => ({
    text,
    commit: () => {
      st.typed = true;
    },
  });
  const eq = a.kind === "other" && fieldOf(o) === norm(a.text);

  if (!q.multiSelect) {
    if (a.kind === "options") {
      if (d.editing) return fail("mismatch");
      return { key: digit((a.idx[0] as number) + 1), commit: finish() };
    }
    if (!d.editing) {
      if (st.opened || st.typed) return fail("mismatch");
      return {
        key: digit(o.n),
        commit: () => {
          st.opened = true;
        },
      };
    }
    if (d.cursor !== other) return fail("mismatch");
    if (!st.typed && isPlaceholder(o)) return type(a.text);
    if (eq) return { key: "Enter", commit: finish() };
    return fail("mismatch");
  }

  // multi-select: toggles, then the free text (if wanted), then Down to Next/Submit and Enter
  const down = (): Step =>
    st.downs >= d.rows.length
      ? fail("mismatch")
      : {
          key: "Down",
          commit: () => {
            st.downs++;
          },
        };
  const pick = a.kind === "options" ? new Set(a.idx) : new Set<number>();
  const opts = d.rows.filter((r) => r.kind === "option");
  const wrong = opts.findIndex((r, i) => !!r.checked !== pick.has(i));
  // Down onto the free-text row draws the edit footer though nothing is typed: a digit there would be typed as text
  if (d.editing && d.cursor === other && !o.checked && isPlaceholder(o)) {
    if (a.kind === "options" && wrong < 0) return down();
    return { key: "Up" }; // then the boxes are fixed, or the free-text digit sent; never back Down before that
  }
  if (a.kind === "options" && (o.checked || d.editing)) return fail("mismatch");
  if (wrong >= 0) {
    if (d.editing) return fail("mismatch");
    return { key: digit(opts[wrong]?.n as number) };
  }
  if (a.kind === "other") {
    if (o.checked && isPlaceholder(o)) {
      // its digit checked the row; typing lands there (edit mode or not)
      if (st.typed || (d.editing && d.cursor !== other))
        return fail("mismatch");
      return type(a.text);
    }
    if (o.checked && eq) {
      if (d.editing)
        return d.cursor === other ? { key: "Enter" } : fail("mismatch");
    } else if (!o.checked && !d.editing && !st.opened) {
      return {
        key: digit(o.n),
        commit: () => {
          st.opened = true;
        },
      };
    } else return fail("mismatch");
  } else if (o.checked || d.editing) return fail("mismatch");
  const adv = d.rows.findIndex((r) => r.n === null);
  if (adv < 0) return fail("mismatch");
  if (d.cursor === adv) return { key: "Enter", commit: finish() };
  return down();
}

const fromTerminal = (r: Exclude<TypeResult, { ok: true }>): PressFail =>
  r.reason === "tmux_error"
    ? "tmux"
    : r.reason === "bad_text" ||
        r.reason === "multiline" ||
        r.reason === "too_long"
      ? "bad_text"
      : "gone";

export function createPresser(d: {
  terminal: TerminalDeps;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  settleMs?: number;
}) {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => Bun.sleep(ms));
  const settleMs = d.settleMs ?? 1500;
  const locked = perSession();
  const cap = async (
    s: Session,
  ): Promise<{ text: string } | { reason: PressFail }> => {
    const r = await captureScreen(s, d.terminal);
    return r.ok ? { text: r.text } : { reason: fromTerminal(r) };
  };
  const end = (s: Session, r: PressResult): PressResult => {
    if (!r.ok) log("press.failed", { pid: s.claudePid, reason: r.reason });
    return r;
  };

  async function answer(s: Session, want: Want): Promise<PressResult> {
    const bad = checkWant(want);
    if (bad) return { ok: false, reason: bad };
    const st: St = {
      cur: 0,
      finished: false,
      typed: false,
      opened: false,
      downs: 0,
      submitted: false,
      started: false,
    };
    const first = await cap(s);
    if ("reason" in first) return { ok: false, ...first };
    let pane = first.text;
    for (let keys = 0; keys < MAX_KEYS; ) {
      const step = decide(parseDialog(pane), want, st);
      if ("done" in step) return { ok: true };
      if ("fail" in step) return { ok: false, reason: step.fail };
      const r =
        "text" in step
          ? await sendDialogText(s, step.text, d.terminal, pane)
          : await sendDialogKey(s, step.key, d.terminal, pane);
      keys++;
      if (!r.ok && r.reason === "dialog") {
        // the pane moved between the capture and the key: nothing was sent; look again
        const p = await cap(s);
        if ("reason" in p) return { ok: false, ...p };
        pane = p.text;
        continue;
      }
      if (!r.ok) return { ok: false, reason: fromTerminal(r) };
      step.commit?.();
      // wait for the pane to change (Claude Code redraws asynchronously)
      let changed = false;
      for (const t0 = now(); now() - t0 < settleMs; ) {
        await sleep(POLL_MS);
        const p = await cap(s);
        if ("reason" in p) return { ok: false, ...p };
        if (p.text !== pane) {
          pane = p.text;
          changed = true;
          break;
        }
      }
      if (!changed) return { ok: false, reason: "timeout" };
    }
    return { ok: false, reason: "mismatch" };
  }

  async function withdraw(s: Session, want: Want): Promise<PressResult> {
    let r: TypeResult = { ok: true };
    // an Escape refused as "dialog" may be terminal.ts's 2 s window: wait it out and look again, once
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(ESC_WINDOW_MS);
      const c = await cap(s);
      if ("reason" in c) return { ok: false, ...c };
      const pane = c.text;
      const dlg = parseDialog(pane);
      if (!dlg) return { ok: false, reason: "no_dialog" };
      // Esc in edit mode was never observed: not our call
      if (dlg.screen === "question" && dlg.editing)
        return { ok: false, reason: "mismatch" };
      if (!sameForm(dlg, want)) return { ok: false, reason: "mismatch" };
      r = await sendDialogKey(s, "Escape", d.terminal, pane);
      if (r.ok || r.reason !== "dialog") break;
    }
    if (!r.ok)
      return {
        ok: false,
        reason: r.reason === "dialog" ? "mismatch" : fromTerminal(r),
      };
    // the dialog must really be gone
    for (const t0 = now(); now() - t0 < settleMs; ) {
      await sleep(POLL_MS);
      const p = await cap(s);
      if ("reason" in p) return { ok: false, ...p };
      if (!parseDialog(p.text)) return { ok: true };
    }
    return { ok: false, reason: "timeout" };
  }

  return {
    answer: (s: Session, want: Want) =>
      locked(s, async () => end(s, await answer(s, want))),
    withdraw: (s: Session, want: Want) =>
      locked(s, async () => end(s, await withdraw(s, want))),
  };
}
