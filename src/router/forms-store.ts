import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "../shared/atomic.ts";
import type { Form, Q } from "./forms-native.ts";
import { codeFields, errCode, log } from "./log.ts";
import type { Session } from "./registry.ts";

// forms.json: open forms and pending answers. Text is never logged, so a parse error is logged without its message.
const MAX_OPTIONS = 8; // a saved native question: 4 options + room for the terminal rows
const APPLIED_MAX = 500;
const savedQ = z.object({
  def: z.object({
    question: z.string(),
    header: z.string().optional(),
    options: z.array(z.string()).max(MAX_OPTIONS),
    multiSelect: z.boolean().optional(),
    descriptions: z.array(z.string()).max(MAX_OPTIONS).optional(),
  }),
  chosen: z.array(z.number().int().nonnegative()),
  gone: z.boolean().optional(),
  answer: z.string().optional(),
  shown: z.string().optional(),
  mid: z.number().int().positive().optional(), // absent in a v1 file: the form `mid` below
  seq: z.number().int().positive().optional(),
  copy: z.number().int().positive().optional(),
  at: z.number().optional(),
  other: z.boolean().optional(), // a pending «Altro» at the save
});
const savedId = z.string().regex(/^[0-9a-z]{1,24}$/);
// Unknown keys (`next`/`prev` of files written before the tap set) are stripped on load.
const savedFile = z.object({
  v: z.literal(1),
  forms: z.array(
    z.object({
      id: savedId,
      pid: z.number().int().positive(),
      sid: z.string().optional(), // Claude Code session id at the last hello: /clear or /resume while down = not ours
      threadId: z.number().int().nullable(),
      toolUseId: z.string().max(128).optional(), // native dialog form (absent in older files)
      qs: z.array(savedQ).min(1),
      mid: z.number().int().positive().optional(), // v1: the single form message
      at: z.number().optional(),
      rem: z.object({ mid: z.number().int(), at: z.number() }).optional(),
      since: z.number().optional(),
    }),
  ),
  applied: z.array(z.string()).optional(), // callback query ids already applied, oldest first
});

/** Message ids whose taps count on a question: its current message, the copy of a move in flight, the old one being deleted. */
export const ownsMid = (q: Q | undefined, mid: number) =>
  q !== undefined && (q.mid === mid || q.mids?.has(mid) === true);
export const tapAdd = (q: Q, mid: number) => {
  q.mids = q.mids ?? new Set();
  q.mids.add(mid);
};
export const tapDel = (q: Q, mid: number) => {
  q.mids?.delete(mid);
};

/** Callback query ids already applied, saved with the state they changed (a redelivered toggle must not flip back). */
export function markApplied(applied: Set<string>, id: string) {
  applied.add(id);
  if (applied.size > APPLIED_MAX)
    applied.delete(applied.values().next().value as string);
}

// A queued-only form has no mid yet; the pre-Phase-31 reader wants one: int32 max never names a message (400, harmless).
export const PLACEHOLDER_MID = 2147483647;

/** The persisted shape of the open forms; a form with neither a posted nor a queued question is not written at all. */
export function snapshot(
  forms: Iterable<Form>,
  pendingOther: (f: Form) => number | undefined,
  applied: Iterable<string>,
) {
  return {
    v: 1,
    forms: [...forms].flatMap((f) => {
      // The pre-Phase-31 reader requires form-level `mid` and `at` (else forms_corrupt drops every form after a
      // rollback): keep writing them from the first posted question. An old router routes taps by this mid:
      // prefer an open question's.
      const first =
        f.qs.find((q) => q.mid !== undefined && q.answer === undefined) ??
        f.qs.find((q) => q.mid !== undefined);
      const queued = f.qs.some((q) => q.seq !== undefined);
      // a queued post has no mid yet: the old reader still wants one
      return !first && !queued
        ? []
        : [
            {
              id: f.id,
              mid: first?.mid ?? PLACEHOLDER_MID,
              at: first?.at ?? 0,
              pid: f.session.claudePid,
              sid: f.session.sessionId,
              threadId: f.session.threadId,
              toolUseId: f.toolUseId,
              qs: f.qs.map((q, i) => ({
                ...q,
                hint: undefined,
                mids: undefined, // in-flight taps do not survive a restart
                chosen: [...q.chosen],
                other: pendingOther(f) === i ? true : undefined,
              })),
              rem: f.rem,
              since: f.since,
            },
          ];
    }),
    pending: [], // the pre-Phase-36 reader requires the key
    applied: [...applied],
  };
}

/** Atomic 0600 write; false = it failed (the forms stay in memory). */
export function writeForms(file: string, data: unknown, wasFailing: boolean) {
  try {
    writeFileAtomic(file, JSON.stringify(data), 0o600);
    return true;
  } catch (e) {
    if (!wasFailing) log("router.forms_save_error", codeFields(e));
    return false;
  }
}

/** Reads forms.json: the forms whose claude process is alive (unbound, stub session), the applied ids, the dropped count. */
export function loadForms(
  file: string,
  o: {
    isAlive?: (pid: number) => boolean;
    stale: (since: number | undefined) => boolean;
    now: () => number;
  },
):
  | {
      forms: Form[];
      applied: string[];
      dropped: number;
      orphans: { seq: number; session: Session }[];
    }
  | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (errCode(e) !== "ENOENT") log("router.forms_load_error", codeFields(e));
    return;
  }
  let data: z.infer<typeof savedFile>;
  try {
    data = savedFile.parse(JSON.parse(raw));
  } catch {
    return void log("router.forms_corrupt"); // the next write replaces it
  }
  const alive = o.isAlive ?? ((pid: number) => existsSync(`/proc/${pid}`));
  let dropped = 0;
  const orphans: { seq: number; session: Session }[] = []; // queued posts of the dropped forms
  const forms: Form[] = [];
  for (const e of data.forms) {
    const session: Session = {
      claudePid: e.pid,
      sessionId: e.sid,
      threadId: e.threadId,
      conn: null,
      projectDir: "",
      topicName: null,
      startedAt: 0,
      lastActivity: 0,
    };
    if (!alive(e.pid) || o.stale(e.since)) {
      dropped++;
      for (const q of e.qs)
        if (q.seq !== undefined) orphans.push({ seq: q.seq, session });
      continue;
    }
    // a pending «Altro» does not survive a restart: its question says to tap ✏️ again
    const v1 = e.qs.every((x) => x.mid === undefined && x.seq === undefined);
    const qs: Q[] = e.qs.map(({ other: p, ...q }) => ({
      ...q,
      // a real v1 file (no question has its own mid): every question lives in the one form message
      mid: v1 ? e.mid : q.mid,
      at: v1 ? e.at : q.at,
      chosen: new Set(q.chosen),
      hint: p === true && q.answer === undefined ? true : undefined,
    }));
    forms.push({
      id: e.id,
      session,
      qs,
      rem: e.rem,
      seq: 0,
      last: 0,
      toolUseId: e.toolUseId,
      pane: e.toolUseId?.startsWith("pane:") || undefined,
      unbound: true,
      since: e.since ?? o.now(),
    });
  }
  return { forms, applied: data.applied ?? [], dropped, orphans };
}
