import type { Session } from "./registry.ts";

// The one place that decides whether a router message rings (R-100). Every `disable_notification` comes from here.

/** What a message is, for the ring rule (R-100 table rows). */
export type Kind =
  | "final"
  | "peer_final" // D-121: a peer-started turn's final never rings
  | "form"
  | "milestone_pr"
  | "milestone" // CI rossa, CI verde e PR unita, fase finita
  | "milestone_blocked"
  | "context_warning"
  | "permission"
  | "reminder"
  | "stuck"
  | "pc_alert"
  | "cost_warning" // 80 % of a spending cap: silent
  | "cost_cap" // 100 % of a spending cap: always rings
  | "silent"; // progress, working message, command answers, copies, dashboard, stats

type Rules = { presence?: true; mute?: true; quiet?: true };
// false = never rings, true = rings under every rule, else the rules that silence it.
const TABLE: Record<Kind, boolean | Rules> = {
  final: { presence: true, mute: true, quiet: true },
  peer_final: false,
  form: { quiet: true },
  milestone_pr: false,
  milestone: { mute: true, quiet: true },
  milestone_blocked: true,
  context_warning: { mute: true, quiet: true },
  permission: true,
  reminder: true,
  stuck: true,
  pc_alert: true,
  cost_warning: false,
  cost_cap: true,
  silent: false,
};

const DEFAULT_PRESENCE_MINUTES = 5;
const PHONE_TYPED_MS = 30_000;

/** Spread into a Telegram send's options: `{ ...notify(ring.rings("form", s)) }`. */
export const notify = (rings: boolean) => ({ disable_notification: !rings });
/** A message that never rings. */
export const SILENT = notify(false);

type Who = Pick<Session, "claudePid">;

export function createRing(
  o: {
    presenceMinutes?: number; // 0 disables the window (R-91)
    isMuted?: (s: Who) => boolean; // /mute (R-42)
    quietUntil?: () => number | undefined; // global quiet end (R-95), plugged by Phase 15 step 3
    now?: () => number;
  } = {},
) {
  const now = o.now ?? Date.now;
  const promptAt = new Map<number, number>(); // pid -> last terminal prompt; memory only
  const phoneUntil = new Map<number, number>(); // pid -> end of the «next prompt comes from the phone» mark
  const minutes = () => o.presenceMinutes ?? DEFAULT_PRESENCE_MINUTES;
  return {
    /** `s` may be absent for the always-ring kinds that belong to no chat (PC alerts). */
    rings(
      kind: Kind,
      s?: Who,
      at: number = now(),
      ignoreQuiet = false, // «would it ring outside quiet?», for the quiet-end digest
    ): boolean {
      const r = TABLE[kind];
      if (typeof r === "boolean") return r;
      if (!ignoreQuiet && r.quiet && (o.quietUntil?.() ?? 0) > at) return false;
      if (!s) return true;
      if (r.mute && o.isMuted?.(s)) return false;
      const p = promptAt.get(s.claudePid);
      if (r.presence && p !== undefined && at - p < minutes() * 60_000)
        return false;
      return true;
    },
    /** A prompt typed in the chat's terminal opens (or restarts) its presence window. */
    terminalPrompt(s: Who, at: number = now()) {
      const m = phoneUntil.get(s.claudePid);
      phoneUntil.delete(s.claudePid);
      if (m !== undefined && at < m) return; // typed from the phone (typeLine): not the owner at the PC
      promptAt.set(s.claudePid, at);
    },
    /** An owner text or voice message from the phone ends the window. */
    phoneMessage(s: Who) {
      promptAt.delete(s.claudePid);
    },
    /** A line is being typed into the terminal from the phone: its hook `prompt` record must not open the window (R-91). */
    phoneTyping(s: Who, on: boolean, at: number = now()) {
      if (!on) phoneUntil.delete(s.claudePid);
      else {
        promptAt.delete(s.claudePid);
        phoneUntil.set(s.claudePid, at + PHONE_TYPED_MS);
      }
    },
    drop(s: Who) {
      promptAt.delete(s.claudePid);
      phoneUntil.delete(s.claudePid);
    },
  };
}
export type Ring = ReturnType<typeof createRing>;
