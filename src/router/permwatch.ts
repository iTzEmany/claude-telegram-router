// Terminal answers (R-86): Claude Code sends no notification when a permission dialog is answered in the
// terminal, so while a chat has pending Telegram requests its pane is polled (read-only). Claude Code shows
// one dialog at a time in request order (gotchas, K-26), so the dialog on screen belongs to the OLDEST
// pending request (the head). A dialog is identified by a normalized signature (title and content, without
// the cursor, options, footer or wrapping) and matched to a request by the text the request carries.
//   «Yes»: the head's dialog was seen, then a different dialog (another pending request's) shows on two
//          consecutive checks. An idle pane proves nothing (a slow first tool): the next dialog or the
//          mirror's final/prompt (`turnEnded`) resolves it later.
//   «No»:  the head's dialog was seen, then it is gone and a new «Interrupted · What should Claude do
//          instead?» line shows on two checks: the head is answered, the rest was cancelled with it.
//   Turn end: after `turnEnded(s)` (mirror final/prompt, which may arrive late) the requests pending at that
//          moment are all answered once two consecutive captures show an idle pane (no dialog marker, input
//          box back). A dialog on screen keeps the per-head rules; later requests are never touched by it.
// Captures are never logged.

import { parseDialog } from "./dialog.ts";
import type { Registry, Session } from "./registry.ts";
import {
  captureScreen,
  findDialog,
  paneState,
  type TerminalDeps,
} from "./terminal.ts";

/** `needles`: normalized fragments of what the request's dialog shows (description, command, path). */
export type PendingRequest = {
  seq: number;
  tool: string;
  messageId?: number;
  needles?: string[];
};
type Permwatch = {
  start(): void;
  stop(): void;
  /** Forget a session's watch state (chat ended). */
  drop(s: Session): void;
  /** The session's turn ended (final/prompt): resolve the requests pending now once the pane is idle. */
  turnEnded(s: Session): void;
  /** A permission dialog showing one of `needles` (none = false: nothing proves it) is on the session's pane now; unreadable = false. */
  shows(s: Session, needles: string[]): Promise<boolean>;
  /** `shows` for several needle sets with one pane read. */
  showsEach(s: Session, sets: string[][]): Promise<boolean[]>;
};

type Watch = {
  seq: number;
  seen: boolean; // the head's dialog was on screen
  sig?: string; // fallback (no needles): the first signature seen while this request is head
  other: number; // consecutive checks showing another request's dialog
  otherSig?: string;
  denied: number; // consecutive checks with a new «Interrupted» line and no dialog
  interrupted: number; // «Interrupted» lines on screen at the last check with a dialog
  skip: boolean; // fallback: the first capture after a head change may still show the previous dialog
};

const INTERRUPTED = /Interrupted · What should Claude do instead\?/g;
const flatten = (s: string) => s.replace(/\s+/g, " "); // captures carry no escapes (no -e)

/** The dialog's title and content: no cursor, no options, no footer, wrapping joined. */
function signature(screen: string): string {
  const lines = findDialog(screen)
    .replace(/❯/g, " ")
    .split("\n")
    .map((l) => l.trim());
  const opt = lines.findIndex((l) => /^1\.\s/.test(l));
  const body = (opt >= 0 ? lines.slice(0, opt) : lines).filter(
    (l) => !/^Esc /.test(l),
  );
  return body.join(" ").replace(/\s+/g, " ").trim().slice(0, 120);
}

export function createPermwatch(deps: {
  registry: Pick<Registry, "all">;
  pendingFor: (s: Session) => PendingRequest[];
  onAnswered: (s: Session, seq: number) => void;
  /** The head was answered with «No»: the session's other parallel calls were cancelled, no dialog will come. */
  onCancelled?: (s: Session, seqs: number[]) => void;
  /** Visible pane text; undefined = unreadable (no change of state). Default: `captureScreen` with `terminal`. */
  capture?: (s: Session) => Promise<string | undefined>;
  terminal?: TerminalDeps;
  /** `shows` gives up on a pane read after this long (default 2 s). */
  readTimeoutMs?: number;
  intervalMs?: number;
  setInterval?: (fn: () => unknown, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}): Permwatch {
  const capture =
    deps.capture ??
    (async (s: Session) => {
      if (!deps.terminal) return undefined;
      const r = await captureScreen(s, deps.terminal);
      return r.ok ? r.text : undefined;
    });
  const every = deps.setInterval ?? ((f, ms) => setInterval(f, ms));
  const clear = deps.clearInterval ?? ((h) => clearInterval(h as never));
  const watches = new Map<number, Watch>();
  const ended = new Map<number, { seqs: Set<number>; idle: number }>(); // requests pending at the turn end
  let handle: unknown;
  let busy = false;

  const fresh = (seq: number): Watch => ({
    seq,
    seen: false,
    other: 0,
    denied: 0,
    interrupted: 0,
    skip: true,
  });
  const has = (sig: string, r: PendingRequest) =>
    (r.needles ?? []).some((n) => sig.includes(n));

  async function check(s: Session) {
    const list = deps.pendingFor(s);
    const head = list[0];
    if (!head) {
      watches.delete(s.claudePid);
      ended.delete(s.claudePid);
      return;
    }
    let w = watches.get(s.claudePid);
    if (!w || w.seq !== head.seq) {
      w = fresh(head.seq); // a Telegram answer or a new head: start over
      watches.set(s.claudePid, w);
    }
    const raw = await capture(s);
    if (raw === undefined) return;
    // re-check after the await: a Telegram answer during the capture changed what this check may act on
    if (
      deps.pendingFor(s)[0]?.seq !== head.seq ||
      watches.get(s.claudePid) !== w
    )
      return;
    const flat = flatten(raw);
    const interrupted = (flat.match(INTERRUPTED) ?? []).length;
    const skip = w.skip;
    w.skip = false;
    const pane = paneState(raw);
    if (!pane.dialog) {
      w.other = 0;
      w.denied = w.seen && interrupted > w.interrupted ? w.denied + 1 : 0;
      if (w.denied >= 2) {
        watches.delete(s.claudePid);
        deps.onAnswered(s, head.seq);
        if (list.length > 1)
          deps.onCancelled?.(
            s,
            list.slice(1).map((r) => r.seq),
          );
        return;
      }
      const e = ended.get(s.claudePid);
      if (e && pane.inputBox && !pane.running) {
        e.idle++;
        if (e.idle >= 2) {
          ended.delete(s.claudePid);
          watches.delete(s.claudePid);
          for (const r of list)
            if (e.seqs.has(r.seq)) deps.onAnswered(s, r.seq);
        }
      } else if (e) e.idle = 0;
      return;
    }
    w.denied = 0;
    const e = ended.get(s.claudePid);
    if (e) e.idle = 0;
    // a native AskUserQuestion dialog is never a permission request's dialog
    if (parseDialog(raw) !== null) return;
    const sig = signature(raw);
    const rest = list.slice(1);
    const needles = list.some((r) => r.needles?.length);
    let mine: boolean | undefined; // true = the head's dialog, false = another request's, undefined = unknown
    if (has(sig, head)) mine = true;
    else if (rest.some((r) => has(sig, r))) mine = false;
    else if (!needles) {
      if (skip) return; // may be the previous request's dialog still on screen
      w.sig ??= sig;
      mine = sig === w.sig;
    }
    if (mine === undefined) return;
    if (mine) {
      w.seen = true;
      w.interrupted = interrupted;
      w.other = 0;
      return;
    }
    // another dialog: the head was answered (seen before, or answered before the first poll when a newer
    // request's dialog is on screen and the request carries the text to prove it)
    if (!w.seen) return; // another request's needle can sit inside the head's own diff
    w.other = w.otherSig === sig ? w.other + 1 : 1;
    w.otherSig = sig;
    if (w.other < 2) return;
    watches.delete(s.claudePid);
    deps.onAnswered(s, head.seq);
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      for (const s of deps.registry.all()) {
        try {
          await check(s);
        } catch {
          // one bad session must not stop the others
        }
      }
    } finally {
      busy = false;
    }
  }

  const showsEach = async (s: Session, sets: string[][]) => {
    const none = sets.map(() => false);
    if (sets.every((n) => n.length === 0)) return none; // nothing to prove it by
    let timer: unknown;
    const raw = await Promise.race([
      capture(s).catch(() => undefined),
      new Promise<undefined>((r) => {
        timer = setTimeout(r, deps.readTimeoutMs ?? 2000);
      }),
    ]).finally(() => clearTimeout(timer as never));
    if (
      raw === undefined ||
      !paneState(raw).dialog ||
      parseDialog(raw) !== null
    )
      return none;
    const sig = signature(raw);
    return sets.map((n) => n.some((x) => sig.includes(x)));
  };
  return {
    start() {
      handle ??= every(tick, deps.intervalMs ?? 3000);
    },
    stop() {
      if (handle !== undefined) clear(handle);
      handle = undefined;
    },
    drop(s) {
      watches.delete(s.claudePid);
      ended.delete(s.claudePid);
    },
    async shows(s, needles) {
      return (await showsEach(s, [needles]))[0] === true;
    },
    showsEach,
    turnEnded(s) {
      const seqs = new Set(deps.pendingFor(s).map((r) => r.seq));
      if (seqs.size) ended.set(s.claudePid, { seqs, idle: 0 });
    },
  };
}
