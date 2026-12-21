import type { Digest } from "./events.ts";
import { errCode, log } from "./log.ts";
import { head, ICON, notice } from "./look.ts";

// Global quiet (R-95–R-99): one end time in state.json, one timer, an end digest. Message text is never logged.

const MIN_MS = 60_000;
const MAX_MS = 24 * 3_600_000;

type QuietArg = { until: number } | "off" | "usage";

/** `30m`, `8h` (1 min–24 h), `fino H:MM` (next local occurrence, never past 24 h), `off`. Pure. */
export function parseQuiet(arg: string, now: number): QuietArg {
  const a = arg.trim().toLowerCase();
  if (a === "off") return "off";
  const d = a.match(/^(\d{1,4})([mh])$/);
  if (d) {
    const ms = Number(d[1]) * (d[2] === "h" ? 3_600_000 : MIN_MS);
    return ms >= MIN_MS && ms <= MAX_MS ? { until: now + ms } : "usage";
  }
  const f = a.match(/^fino\s+(\d{1,2}):(\d{2})$/);
  if (f) {
    const h = Number(f[1]);
    const m = Number(f[2]);
    if (h > 23 || m > 59) return "usage";
    const at = new Date(now);
    at.setHours(h, m, 0, 0);
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
    // Clamp: a DST fall-back makes the next occurrence up to 25 h away.
    const until = Math.min(at.getTime(), now + MAX_MS);
    return until - now >= MIN_MS ? { until } : "usage"; // «fino» right now is under a minute
  }
  return "usage";
}

export const quietHhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
export const QUIET_USAGE =
  "uso: /silenzio 30m · 8h (da 1 minuto a 24 ore) · fino 7:30 · off";
// HTML (F-30): every quiet message starts with an icon and a bold title
export const QUIET_ENDED_TEXT = head("🔔", "Silenzio finito");
export const quietOnText = (until: number) =>
  head(ICON.quiet, "Silenzio", `fino alle ${quietHhmm(until)}`);
export const QUIET_ASK_TEXT = head(ICON.quiet, "Silenzio", "per quanto?");

type Timer = ReturnType<typeof setTimeout>;

export function createQuiet(o: {
  state: { quietUntil?: number };
  save: () => void;
  digest: Pick<Digest, "render" | "activitySince">;
  /** Posts in General; `ring` only for a digest after activity. */
  post: (html: string, ring: boolean) => Promise<void>;
  now?: () => number;
  timer?: { set(fn: () => void, ms: number): Timer; clear(t: Timer): void };
  onChange?: () => void; // dashboard line
}) {
  const now = o.now ?? Date.now;
  const timer = o.timer ?? {
    set: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    },
    clear: clearTimeout,
  };
  let t: Timer | undefined;
  let since = now();
  let extra = 0; // ringable events with no chat (PC alerts)

  const until = () => o.state.quietUntil;
  const isOn = (at = now()) => (until() ?? 0) > at;

  function arm() {
    if (t) timer.clear(t);
    t = undefined;
    const u = until();
    if (u !== undefined)
      t = timer.set(
        // The cap can fire before `until` (a stored end up to 25 h away): re-arm for the rest.
        () => (isOn() ? arm() : void end()),
        Math.min(Math.max(0, u - now()), MAX_MS + MIN_MS),
      );
  }

  /** `answered`: the caller (a button tap) already shows «silenzio finito», so no second silent post. */
  async function end(answered = false): Promise<void> {
    if (t) timer.clear(t);
    t = undefined;
    if (until() === undefined) return;
    o.state.quietUntil = undefined;
    o.save();
    o.onChange?.();
    const pc = extra;
    const active = o.digest.activitySince(since) + pc > 0;
    // The digest lists every event; it rings only for one that would have rung (R-100, decided by ring.ts) or a PC alert.
    const rings = o.digest.activitySince(since, true) + pc > 0;
    extra = 0;
    try {
      if (active) {
        const d = o.digest.render("all");
        if (!d.empty) {
          for (const [i, p] of d.parts.entries())
            await o.post(p, rings && i === d.parts.length - 1);
          d.commit(); // only after every part landed
          return;
        }
        if (pc > 0)
          return void (await o.post(
            head(
              "🔔",
              "Silenzio finito",
              `${pc} ${pc === 1 ? "avviso" : "avvisi"} del PC`,
            ),
            true,
          ));
      }
      if (!answered) await o.post(QUIET_ENDED_TEXT, false);
    } catch (e) {
      log("quiet.end_error", { code: errCode(e) });
    }
  }

  return {
    until,
    isOn,
    /** A new end replaces the old one; the counting window keeps its start. */
    set(at: number) {
      if (!isOn()) {
        since = now();
        extra = 0;
      }
      o.state.quietUntil = at;
      o.save();
      arm();
      o.onChange?.();
    },
    /** True when quiet was on; its end digest (or «silenzio finito») is posted in the background. */
    off(answered = false): boolean {
      const was = until() !== undefined;
      if (was) void end(answered);
      return was;
    },
    /** An event with no chat that rings anyway but counts for the end decision. */
    note() {
      if (isOn()) extra++;
    },
    /** Re-arm after a restart: a time already past ends quiet at once. */
    start: arm,
    stop() {
      if (t) timer.clear(t);
      t = undefined;
    },
  };
}
export type Quiet = ReturnType<typeof createQuiet>;

/** The HTML a typed `/silenzio <arg>` or a `q:<arg>` tap answers with; undefined when the end digest is the answer. */
export async function applyQuiet(
  quiet: Pick<Quiet, "set" | "off" | "isOn">,
  arg: string,
  now: number = Date.now(),
  answered = false,
): Promise<string | undefined> {
  const p = parseQuiet(arg === "f8" ? "fino 8:00" : arg, now);
  if (p === "usage") return notice(ICON.info, "Silenzio", QUIET_USAGE);
  if (p === "off")
    return quiet.off(answered)
      ? undefined
      : head("🔔", "Silenzio", "non attivo");
  quiet.set(p.until);
  return quietOnText(p.until);
}
/** F-30: explicit labels; the end time is in the confirmation, since quiet starts at the tap (callback data unchanged). */
export const QUIET_BUTTONS: [string, string][][] = [
  [
    ["1 ora", "q:1h"],
    ["8 ore", "q:8h"],
  ],
  [
    ["Fino alle 8:00", "q:f8"],
    ["Disattiva", "q:off"],
  ],
];
