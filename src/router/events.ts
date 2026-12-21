import type { Digest } from "./digest.ts";
import type { Session } from "./registry.ts";
import type { Kind, Ring } from "./ring.ts";

// The one door for router events: the R-100 ring decision (table in ring.ts), the digest count and payload, and
// quiet's note of a PC alert. Callers import the flag helpers and the Ring/Digest types from here.
export { notify, SILENT } from "./ring.ts";
export type { Digest, Kind, Ring };

type DigestKind = Parameters<Digest["count"]>[1];
// Every counted kind and the digest bucket it lands in (the others, `silent` and `pc_alert`, only count in quiet).
const COUNTED: Partial<Record<Kind, DigestKind>> = {
  final: "final",
  peer_final: "final",
  form: "form",
  permission: "permission",
  reminder: "reminder",
  stuck: "stuck",
  context_warning: "alert",
  cost_warning: "alert",
  cost_cap: "alert",
  milestone_pr: "milestone",
  milestone: "milestone",
  milestone_blocked: "milestone",
};

type Payload = {
  line?: string; // final: first line for the digest
  text?: string; // milestone: text for the digest
  messageId?: number; // final, milestone: the posted message
};

export type EventsDigest = Pick<
  Digest,
  "count" | "final" | "milestone" | "cost"
>;

type Counted = Exclude<Kind, "pc_alert" | "silent">;
type Quiet = { note(): void };
// A counted kind needs its session; `pc_alert` and `silent` belong to no chat.
type Emit = {
  (kind: Counted, s: Session, p?: Payload): { rings: boolean };
  (kind: "silent" | "pc_alert", s?: Session, p?: Payload): { rings: boolean };
};

export function createEvents(o: {
  digest: EventsDigest;
  ring: Pick<Ring, "rings">; // required: no permissive default, a missing ring would silently ignore mute and quiet
  quiet: Quiet;
}) {
  const ring = o.ring;
  const emit = (
    kind: Kind,
    s?: Session,
    p: Payload = {},
  ): { rings: boolean } => {
    const bucket = COUNTED[kind];
    if (s && bucket) {
      if (bucket === "milestone" && p.text !== undefined)
        o.digest.milestone(s, p.text, p.messageId);
      o.digest.count(s, bucket, ring.rings(kind, s, undefined, true));
      if (bucket === "final" && p.line !== undefined)
        o.digest.final(s, p.line, p.messageId);
    }
    if (kind === "pc_alert") o.quiet.note(); // rings under quiet, counted for the end digest
    return { rings: ring.rings(kind, s) };
  };
  return {
    /** The ring decision alone, for a caller that sends first and records after (`emit` then). */
    rings: (kind: Kind, s?: Session) => ring.rings(kind, s),
    /** Decide the ring and record the event: digest count and payload, quiet's note for a PC alert. */
    emit: emit as Emit,
    /** The posted message of a final already counted by `emit`. */
    finalSent: (s: Session, line: string, messageId: number) =>
      o.digest.final(s, line, messageId),
    /** A positive spend delta of the chat. */
    cost: (s: Session, delta: number) => o.digest.cost(s, delta),
  };
}
export type Events = ReturnType<typeof createEvents>;
