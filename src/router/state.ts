import { chmodSync, readFileSync, renameSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "../shared/atomic.ts";
import { errCode, errorFields, log } from "./log.ts";

const topicSchema = z.object({
  root: z.string().max(4096),
  base: z.string().max(128),
  n: z.number().int().positive(),
  name: z.string().max(128),
  threadId: z.number().int().positive(),
  open: z.boolean(),
  claudePid: z.number().int().positive().optional(),
  label: z.string().max(128).optional(), // the owner's /nome label (R-113)
  titleStale: z.boolean().optional(), // the rename back at chat end failed: the Telegram title may still carry the label
  statsMessageId: z.number().int().positive().optional(), // the topic's pinned stats message (a topic pin cannot be read back)
});
const endedSchema = z.object({
  threadId: z.number().int().positive(),
  name: z.string().max(128),
  label: z.string().max(128).optional(),
  startedAt: z.number(),
  endedAt: z.number(),
  how: z.enum(["finita", "interrotta", "caduta", "chiusa"]),
  costUsd: z.number().nonnegative(),
});
export const MAX_ENDED = 20;
const stateSchema = z
  .object({
    v: z.literal(1),
    topics: z.array(topicSchema),
    dashboardMessageId: z.number().int().positive().optional().catch(undefined), // the pinned dashboard in General
    ended: z.array(endedSchema).max(MAX_ENDED).optional().catch(undefined), // today's ended chats, newest first (R-110)
    endedDay: z.string().optional().catch(undefined), // local YYYY-MM-DD of `ended`
    restartAsked: z.object({ at: z.number() }).optional().catch(undefined), // /riavvia was tapped at `at` (R-111)
    quietUntil: z.number().int().positive().optional().catch(undefined), // global quiet end, epoch ms (R-99)
  })
  .refine(
    (s) => new Set(s.topics.map((t) => t.threadId)).size === s.topics.length,
    "duplicate threadId",
  )
  .refine(
    (s) =>
      new Set(s.topics.map((t) => `${t.base}\0${t.n}`)).size ===
      s.topics.length,
    "duplicate base+n",
  );

export type EndedChat = z.infer<typeof endedSchema>;
export type TopicRecord = z.infer<typeof topicSchema>;
export type RouterState = z.infer<typeof stateSchema>;

const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** Today's ended chats, newest first; prunes: a list from another local day is emptied in place. */
export function pruneEnded(s: RouterState, now = Date.now()): EndedChat[] {
  if (s.endedDay !== localDay(now)) {
    s.ended = undefined;
    s.endedDay = undefined;
  }
  return s.ended ?? [];
}

export function appendEnded(
  s: RouterState,
  row: EndedChat,
  now = Date.now(),
): void {
  // same chat twice (a crash between save and release): one row
  const rest = pruneEnded(s, now).filter(
    (e) => !(e.threadId === row.threadId && e.startedAt === row.startedAt),
  );
  s.ended = [row, ...rest].slice(0, MAX_ENDED);
  s.endedDay = localDay(now);
}

// No getUpdates offset here: grammY's polling confirms updates on the next call.
export function emptyState(): RouterState {
  return { v: 1, topics: [] };
}

export function loadState(path: string): RouterState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (errCode(e) === "ENOENT") return emptyState();
    throw e; // unreadable is not corrupt: keep the file so topics are not forgotten
  }
  try {
    const raw: unknown = JSON.parse(text);
    const s = stateSchema.parse(raw);
    const rawEnded = (raw as { ended?: unknown }).ended;
    if (rawEnded !== undefined && s.ended === undefined)
      log("state.ended_ignored", {}); // an invalid list was dropped by .catch
    // Past the 24 h cap (plus a DST margin): not ours, and a huge setTimeout would overflow.
    if (
      s.quietUntil !== undefined &&
      s.quietUntil > Date.now() + 25 * 3_600_000
    ) {
      log("state.quiet_ignored", {});
      s.quietUntil = undefined;
    }
    pruneEnded(s); // a different day empties it
    return s;
  } catch (e) {
    const moved = `${path}.corrupt-${Date.now()}`;
    renameSync(path, moved);
    log("state.corrupt", { moved, ...errorFields(e) });
    return emptyState();
  }
}

export function saveState(path: string, s: RouterState): void {
  writeFileAtomic(path, `${JSON.stringify(s, null, 2)}\n`, 0o600);
  chmodSync(path, 0o600);
}
