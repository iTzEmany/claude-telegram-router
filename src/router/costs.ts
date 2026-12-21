import { readFileSync, renameSync } from "node:fs";
import { uptime } from "node:os";
import { z } from "zod";
import { writeFileAtomic } from "../shared/atomic.ts";
import { errCode, errorFields, log } from "./log.ts";

const KEEP_DAYS = 30;
const PID_TTL_MS = 24 * 3_600_000;
const usd = z.number().finite().nonnegative();
// Arrays, not records: a chat named "__proto__" or "constructor" must stay plain data.
const costsSchema = z.object({
  v: z.literal(1),
  days: z.array(
    z.object({
      day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      chats: z.array(z.tuple([z.string(), usd])),
      flags: z.array(z.string().max(40)).optional(), // day-cap warnings already sent; old files have none
    }),
  ),
  // Per claudePid: last status-line value and the running total of its chat; survives a router restart.
  pids: z.array(
    z.object({
      pid: z.number().int().positive(),
      last: usd,
      total: usd,
      chat: z.string(),
      session: z.string().max(100).optional(),
      at: z.number().finite(),
    }),
  ),
});
type PidRec = Omit<z.infer<typeof costsSchema>["pids"][number], "pid">;

const dayKey = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
// Whole local days between a key and `ms` (DST-safe: both sides are local midnights, rounded).
const ageDays = (key: string, ms: number) => {
  const [y, m, d] = key.split("-").map(Number) as [number, number, number];
  const t = new Date(ms);
  const today = new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  return Math.round((today - new Date(y, m - 1, d).getTime()) / 86_400_000);
};
const sum = (m: Map<string, number> | undefined) =>
  [...(m?.values() ?? [])].reduce((a, b) => a + b, 0);

type Loaded = {
  days: Map<string, Map<string, number>>;
  flags: Map<string, Set<string>>;
  pids: Map<number, PidRec>;
  writable: boolean;
};

/** System boot time: pid records older than it belong to processes that no longer exist. */
const bootMs = (nowMs: number) => nowMs - uptime() * 1000;

function load(path: string, nowMs: number, boot: number): Loaded {
  const out: Loaded = {
    days: new Map(),
    flags: new Map(),
    pids: new Map(),
    writable: true,
  };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (errCode(e) !== "ENOENT") {
      log("costs.read_error", errorFields(e));
      out.writable = false; // keep the unreadable file untouched
    }
    return out;
  }
  try {
    const f = costsSchema.parse(JSON.parse(text));
    for (const d of f.days) {
      out.days.set(d.day, new Map(d.chats));
      if (d.flags?.length) out.flags.set(d.day, new Set(d.flags));
    }
    for (const { pid, ...r } of f.pids)
      if (nowMs - r.at <= PID_TTL_MS && r.at >= boot) out.pids.set(pid, r);
  } catch (e) {
    try {
      renameSync(path, `${path}.bad-${nowMs}`);
    } catch (e2) {
      log("costs.bad_move_error", errorFields(e2));
    }
    log("costs.corrupt", errorFields(e));
    return {
      days: new Map(),
      flags: new Map(),
      pids: new Map(),
      writable: true,
    };
  }
  return out;
}

/** Spend per chat and day from the status-line `cost.total_cost_usd` (list-price estimate), persisted in costs.json. */
export function createCosts(opts: {
  path: string;
  now?: () => number;
  debounceMs?: number;
  bootMs?: number; // system boot time, epoch ms (tests inject it)
}) {
  const now = opts.now ?? Date.now;
  const debounceMs = opts.debounceMs ?? 30_000;
  const data = load(opts.path, now(), opts.bootMs ?? bootMs(now()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let stopped = false;

  const prune = () => {
    for (const k of data.days.keys())
      if (ageDays(k, now()) > KEEP_DAYS) {
        data.days.delete(k);
        data.flags.delete(k);
        dirty = true;
      }
  };
  prune();

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!dirty || !data.writable) return;
    const file = {
      v: 1,
      days: [...data.days].map(([day, c]) => {
        const f = data.flags.get(day);
        return { day, chats: [...c], ...(f?.size ? { flags: [...f] } : {}) };
      }),
      pids: [...data.pids].map(([pid, r]) => ({ pid, ...r })),
    };
    try {
      writeFileAtomic(opts.path, `${JSON.stringify(file)}\n`, 0o600);
      dirty = false;
    } catch (e) {
      log("costs.write_error", errorFields(e));
    }
  }
  const touch = () => {
    dirty = true;
    if (timer || stopped) return;
    timer = setTimeout(flush, debounceMs);
    timer.unref?.();
  };
  const totals = (key: string, delta: number, chatTotal: number) => ({
    delta,
    chatTotal,
    dayTotal: sum(data.days.get(key)),
  });

  return {
    /**
     * First sample of a pid is a baseline (a fresh session starts at 0, a --resume at its old value).
     * A drop is a /clear, unless the session id is the same as the last sample's: then it is stale and ignored.
     */
    onStats(
      chat: string,
      claudePid: number,
      costUsd: number,
      sessionId?: string,
      at = now(),
    ) {
      if (!Number.isFinite(costUsd) || costUsd < 0) return null;
      if (!Number.isFinite(at) || !Number.isFinite(now())) return null;
      const key = dayKey(at);
      prune();
      const rec = data.pids.get(claudePid);
      let delta = 0;
      if (rec) {
        const sameSession =
          sessionId !== undefined && sessionId === rec.session;
        const newSession =
          sessionId !== undefined &&
          rec.session !== undefined &&
          sessionId !== rec.session;
        if (newSession) delta = costUsd < rec.last ? costUsd : 0;
        else if (costUsd >= rec.last) delta = costUsd - rec.last;
        else if (sameSession)
          return totals(key, 0, rec.total); // stale or out of order
        else delta = costUsd; // no session id (old hook): a drop is a /clear
      }
      const total = (rec?.total ?? 0) + delta;
      data.pids.set(claudePid, {
        last: costUsd,
        total,
        chat,
        session: sessionId ?? rec?.session,
        at,
      });
      if (delta > 0) {
        const day = data.days.get(key) ?? new Map<string, number>();
        data.days.set(key, day);
        day.set(chat, (day.get(chat) ?? 0) + delta);
      }
      touch();
      return totals(key, delta, total);
    },
    /** Test-and-set of a per-day flag (the day cap's 80/100 % notices): true only the first time that day. */
    flagDay(flag: string, at = now()) {
      const key = dayKey(at);
      const f = data.flags.get(key) ?? new Set<string>();
      if (f.has(flag)) return false;
      data.flags.set(key, f.add(flag));
      // a flagged day with no spend yet still needs its row in the file
      if (!data.days.has(key)) data.days.set(key, new Map());
      touch();
      return true;
    },
    /** Takes a flag back (its notice could not be sent): the next delta retries. */
    unflagDay(flag: string, at = now()) {
      if (data.flags.get(dayKey(at))?.delete(flag)) touch();
    },
    /** The chat's running total; its record is dropped. */
    endChat(claudePid: number) {
      const rec = data.pids.get(claudePid);
      if (!rec) return 0;
      data.pids.delete(claudePid);
      touch();
      return rec.total;
    },
    /** For /costi: today per chat, yesterday's total, last 7 days (today included). */
    report(at = now()) {
      const day = (back: number) => {
        const d = new Date(at);
        d.setDate(d.getDate() - back);
        return data.days.get(dayKey(d.getTime()));
      };
      const today = day(0);
      return {
        today: [...(today ?? [])].sort((a, b) => b[1] - a[1]),
        todayTotal: sum(today),
        yesterday: sum(day(1)),
        week: [0, 1, 2, 3, 4, 5, 6].reduce((a, i) => a + sum(day(i)), 0),
      };
    },
    stop() {
      flush();
      stopped = true;
    },
  };
}
export type Costs = ReturnType<typeof createCosts>;
