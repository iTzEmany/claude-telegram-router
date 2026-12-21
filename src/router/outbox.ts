import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type Api, GrammyError, InputFile } from "grammy";
import { codeFields, log } from "./log.ts";
import { card, ICON, plain } from "./look.ts";
import { openJournal, realTimers } from "./outbox-journal.ts";
import type { PacedQueue } from "./queue.ts";
import { notify } from "./ring.ts";
import { readSendable, SendRefusal } from "./sendable.ts";
import {
  EDIT_GONE,
  isGone,
  NOT_MODIFIED,
  PARSE_ERR,
  TOPIC_NOT_MODIFIED,
} from "./tg-errors.ts";

export type OutKind =
  | "final"
  | "progress"
  | "prompt"
  | "peer"
  | "status" // mirror kinds
  | "reply"
  | "edit" // tool calls: reply, edit_message
  | "form" // native question messages (posts, refreshes, moves)
  | "perm" // permission requests and their edits: ahead of the backlog, never dropped by a bound, never replayed
  | "notice"; // router notices posted into a chat topic
export type Target = { mid: number } | { ref: number }; // ref = seq of an EARLIER item of the same topic
export type Extra = Record<string, unknown>; // JSON-serializable Bot API options
export type Op =
  | {
      m: "send";
      text: string;
      html?: string;
      extra?: Extra;
      markupOptional?: boolean;
    }
  | {
      m: "doc";
      name: string;
      content?: string;
      path?: string; // journals of older runs only: re-read at send time
      blob?: string; // file under <outbox dir>/blobs holding the bytes (written by put from `data`)
      photo?: boolean;
      extra?: Extra;
    }
  | {
      m: "edit";
      target: Target;
      text: string;
      html?: string;
      extra?: Extra;
      sendIfGone?: boolean;
    }
  | { m: "markup"; target: Target; reply_markup: Extra | null }
  | { m: "delete"; target: Target }
  | { m: "close" };
export type Result =
  | { ok: true; mid?: number }
  | {
      ok: false;
      why: "gone" | "expired" | "dropped" | "rejected" | "stopped";
      error?: unknown;
    };
export interface Outbox {
  /** Synchronous: journals the item (append + write syscall before returning), then schedules it. `silent` -> sent without a notification (ring.ts `notify`). */
  put(i: {
    pid: number;
    thread: number;
    kind: OutKind;
    op: Op;
    silent?: boolean;
    notBefore?: number; // ms from now (monotonic): the topic's worker starts neither this item nor those behind it before; not persisted
    /** `doc` bytes read at call time: stored fsynced in the outbox's blobs dir before the journal record (memory only if the disk fails). */
    data?: Buffer;
  }): {
    seq: number;
    done: Promise<Result>;
  };
  /**
   * The outcome of item `seq`, also after a restart (replayed items are not held by anyone): the live item's `done`, else
   * its remembered mid (the last 10 000 settled seqs); anything older or unknown resolves `gone`. With `owner`, a live item
   * that is not an item of that pid and kind (the kind must be pid-owned in the policy table) is `gone` (a seq of a lost journal may name someone else's item).
   * shortcut: a settled seq is not checked (mids keep no kind), and compaction forgets them: forms persist a landed mid at once.
   */
  settled(seq: number, owner?: { pid: number; kind: OutKind }): Promise<Result>;
  /** Drops queued form item `seq` of `pid` that no call has started and that may not be at Telegram; false = unknown, other pid or kind, settled, in flight or in doubt (replayed): close it with a `{ref}` edit. */
  cancel(seq: number, pid: number): boolean;
  /** Patches an item still queued and never attempted (op replaced, notBefore reset from now; journaled as a replacing put); false otherwise. */
  replace(seq: number, patch: { op?: Op; notBefore?: number }): boolean;
  /**
   * Drops the queued `close` of `thread`, first waiting for an attempt in flight to settle. True only when the dropped
   * close never reached Telegram (never attempted in this run, not replayed from the journal): the topic is still open.
   */
  cancelClose(thread: number): Promise<boolean>;
  /** Bytes still free under the 50 MB bound (records + blobs): `reply` refuses a file that does not fit. */
  room(): number;
  /** Items queued or in flight, optionally for one pid. */
  pending(pid?: number): number;
  /** Replays the journal; call once after the bot is ready. */
  start(): void;
  stop(): Promise<void>;
  /** `pid`'s items queued on `from` move to `to` (journaled), ahead of later items there; returns how many moved. */
  moveThread(pid: number, from: number, to: number): number;
}

const TARGET_GONE = new RegExp(
  `${EDIT_GONE.source}|message to delete not found`,
  "i",
);
const MIDS_MAX = 10_000;

type Item = {
  seq: number;
  pid: number;
  thread: number;
  kind: OutKind;
  op: Op;
  silent?: boolean;
  at: number; // wall clock ms of the put
  ahead?: boolean; // expiry notice or `perm` item: goes before the topic's older items, also after a restart
  expired?: number; // expiry notice: how many items it reports (later expiries add to it)
};
type Rec =
  | { t: "put"; item: Item }
  | { t: "done"; seq: number; mid?: number }
  | { t: "drop"; seq: number; why: string }
  | { t: "move"; pid: number; from: number; to: number }
  | { t: "seq"; next: number } // written by compaction: seqs are never reused, so a stale ref stays stale
  | { t: "alias"; key: string; mid: number }; // sendIfGone replaced target `key` (r<seq> | m<mid>) by message `mid`
type Rt = {
  item: Item;
  bytes: number;
  settle: (r: Result) => void;
  done: Promise<Result>;
  readyAt?: number; // mono ms: notBefore
  doubt?: boolean; // attempted in this run or replayed: may already be at Telegram
};
type Topic = {
  q: Set<Rt>; // in order (insertion order; re-sorted when an `ahead` notice or moved items arrive)
  busy: Rt | null;
  until: number;
  attempt: number;
  held: Set<Rt>; // progress items with a readyAt (notBefore), released by any other kind's put
  notice: Rt | null; // the queued expiry notice
};
type Outcome =
  | { k: "ok"; mid?: number; alias?: string }
  | { k: "retry"; error: unknown }
  | { k: "pause"; ms: number }
  | { k: "skip" }
  | { k: "gone"; error?: unknown }
  | { k: "thread" }
  | { k: "rejected"; code: string; error: unknown };

const order = (a: Rt, b: Rt) =>
  (a.item.ahead ? 0 : 1) - (b.item.ahead ? 0 : 1) || a.item.seq - b.item.seq;
const sortQ = (t: Topic) => {
  t.q = new Set([...t.q].sort(order));
};
const first = <T>(s: Set<T>): T | undefined => s.values().next().value;
const num = (v: unknown) => typeof v === "number";
const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;
// A crc-valid record of a wrong shape (tampering, a bug) is skipped like a corrupt line instead of breaking replay.
function isRec(r: unknown): boolean {
  if (!obj(r)) return false;
  switch (r.t) {
    case "put": {
      const i = r.item;
      return (
        obj(i) &&
        num(i.seq) &&
        num(i.pid) &&
        num(i.thread) &&
        num(i.at) &&
        typeof i.kind === "string" &&
        obj(i.op) &&
        typeof i.op.m === "string" &&
        (!["edit", "markup", "delete"].includes(i.op.m) || obj(i.op.target)) &&
        // a blob name read from disk is only ever this item's own seq (no path traversal)
        (i.op.m !== "doc" ||
          i.op.blob === undefined ||
          (typeof i.op.blob === "string" && i.op.blob === String(i.seq)))
      );
    }
    case "done":
    case "drop":
      return num(r.seq);
    case "move":
      return num(r.pid) && num(r.from) && num(r.to);
    case "seq":
      return num(r.next);
    case "alias":
      return typeof r.key === "string" && num(r.mid);
  }
  return false;
}

// One policy row per kind (a new kind fails to compile until it has one).
// drop: bounds drop lower ranks first (`final`, `reply` and a `close` op never go); ahead: queued before the backlog;
// volatile: not replayed after a restart (D-325); formApi: posts through `formApi`; ownedByPid: only its pid may cancel/settle it;
// held: a working message waiting out its merge window.
const KIND: Record<
  OutKind,
  {
    drop?: number;
    ahead?: boolean;
    volatile?: boolean;
    formApi?: boolean;
    ownedByPid?: boolean;
    held?: boolean;
  }
> = {
  final: {},
  progress: { drop: 0, held: true },
  status: { drop: 1 },
  prompt: { drop: 2 },
  peer: { drop: 2 },
  reply: {},
  edit: { drop: 2 },
  form: { formApi: true, ownedByPid: true },
  perm: { ahead: true, volatile: true },
  notice: { drop: 2 },
};
// A crc-valid journal item may carry a kind this build does not know: it gets no policy and is sent as before.
const policy = (k: string) => KIND[k as OutKind] ?? {};

export function createOutbox(d: {
  dir: string;
  api: Api;
  /** The api `form` sends use: without the «a message was posted» hook, a form's own post must not move the form. */
  formApi?: Api;
  queue: PacedQueue;
  groupChatId: number;
  onGone: (pid: number, thread: number) => Promise<number | null>;
  now?: () => number;
  mono?: () => number; // monotonic ms for backoff and 429 pauses; default performance.now
  stopWaitMs?: number; // stop() waits this long for calls in flight (default 2000)
  timers?: {
    set(fn: () => void, ms: number): unknown;
    clear(t: unknown): void;
  };
  limits?: {
    items?: number;
    bytes?: number;
    maxAgeMs?: number;
    compactBytes?: number; // dead journal bytes that trigger a compaction (also needs dead > live); default 1 MB
  };
  backoff?: (attempt: number) => number;
}): Outbox {
  const now = d.now ?? Date.now; // item age only (expiry spans restarts)
  const mono = d.mono ?? (() => performance.now());
  const timers = d.timers ?? realTimers;
  const maxItems = d.limits?.items ?? 10_000;
  const maxBytes = d.limits?.bytes ?? 50 * 1024 * 1024;
  const maxAge = d.limits?.maxAgeMs ?? 24 * 3600_000;
  const minDead = d.limits?.compactBytes ?? 1024 * 1024;
  const backoff =
    d.backoff ?? ((n: number) => Math.min(1000 * 2 ** (n - 1), 60_000));
  const stateDir = dirname(d.dir); // readSendable refuses files of the router state
  const blobDir = join(d.dir, "blobs");
  const blobLen = new Map<number, number>(); // live seq -> blob file size
  const memData = new Map<number, Buffer>(); // live seq -> doc bytes whose blob could not be written
  let dirSynced = false;
  let blobBytes = 0; // blob files of live items: counted with liveBytes against the byte bound

  const live = new Map<number, Rt>();
  const topics = new Map<number, Topic>();
  // shortcut: only the last MIDS_MAX settled seqs resolve a ref (older ones count as gone); refs point at recent items.
  const mids = new Map<number, number | null>();
  // shortcut: same MIDS_MAX bound for sendIfGone aliases (original target key -> replacement mid).
  const alias = new Map<string, number>();
  const chains = new Map<Rt, Promise<void>>(); // attempt + settle of every item handed to the queue
  const atApi = new Set<Rt>(); // those whose API call has started
  const perPid = new Map<number, number>(); // live items per pid
  // Drop candidates per the KIND drop rank, each in put order (a close never goes): bounds never scan the backlog.
  const byRank: Set<Rt>[] = [new Set(), new Set(), new Set()];
  let liveBytes = 0;
  let headBytes = 0; // seq + alias records written by the last compaction
  let compactAt = minDead; // dead bytes that trigger the next compaction (doubles after a failed one)
  let retryAt: number | null = null; // mono ms: memory-only mode writes the journal back from memory (once a minute)
  let overflowN = 0; // dropped items not logged yet
  let overflowAt = 0; // mono ms: next outbox.overflow log allowed
  let nextSeq = 1;
  let pausedUntil = 0;
  let started = false;
  let stopped = false;
  let closing = false; // stop() called: no new attempts, outcomes of running ones still recorded
  let overLimit = false;
  let wake: { t: unknown; at: number } | null = null;

  const topic = (thread: number): Topic => {
    let t = topics.get(thread);
    if (!t) {
      t = {
        q: new Set(),
        busy: null,
        until: 0,
        attempt: 0,
        held: new Set(),
        notice: null,
      };
      topics.set(thread, t);
    }
    return t;
  };
  const remember = (seq: number, mid: number | null) => {
    mids.set(seq, mid);
    if (mids.size > MIDS_MAX) mids.delete(mids.keys().next().value as number);
  };
  const setAlias = (key: string, mid: number) => {
    alias.set(key, mid);
    if (alias.size > MIDS_MAX)
      alias.delete(alias.keys().next().value as string);
  };
  // A target's current mid (null: gone) and the key a sendIfGone replacement is recorded under.
  function resolve(t: Target): { mid: number | null; key: string } {
    let mid = "mid" in t ? t.mid : null;
    let key = "mid" in t ? `m${t.mid}` : `r${t.ref}`;
    if ("ref" in t && !alias.has(key)) {
      const m = mids.get(t.ref);
      if (typeof m === "number") [mid, key] = [m, `m${m}`];
    }
    for (let i = 0; i < 100 && alias.has(key); i++) {
      mid = alias.get(key) as number;
      key = `m${mid}`;
    }
    return { mid, key };
  }

  // The blob is durable (write + fsync, then the directory) before the journal record that names it is appended.
  function writeBlob(name: string, data: Buffer): boolean {
    try {
      mkdirSync(blobDir, { recursive: true, mode: 0o700 });
      if (!dirSynced) {
        const pfd = openSync(d.dir, "r"); // the new blobs/ entry itself must survive a crash
        try {
          fsyncSync(pfd);
        } finally {
          closeSync(pfd);
        }
        dirSynced = true;
      }
      const fd = openSync(join(blobDir, name), "w", 0o600);
      try {
        if (writeSync(fd, data) !== data.length)
          throw Object.assign(new Error("short write"), { code: "ENOSPC" });
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const dfd = openSync(blobDir, "r");
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
      return true;
    } catch (e) {
      log("outbox.blob_error", codeFields(e));
      rmBlob(name);
      return false;
    }
  }
  function rmBlob(name: string): void {
    try {
      unlinkSync(join(blobDir, name));
    } catch {} // already gone (or the disk is failing: the next load collects it)
  }

  // --- replay: rebuild the live items from the journal, then compact it ---
  const loaded = new Map<number, Item>();
  const replay = (r: Rec): void => {
    if (r.t === "seq") nextSeq = Math.max(nextSeq, r.next);
    else if (r.t === "alias") setAlias(r.key, r.mid);
    else if (r.t === "put") {
      loaded.set(r.item.seq, r.item); // a second put of a seq replaces it in place (merged expiry notice)
      nextSeq = Math.max(nextSeq, r.item.seq + 1);
    } else if (r.t === "done" || r.t === "drop") {
      const it = loaded.get(r.seq);
      if (it) {
        loaded.delete(r.seq);
        remember(
          r.seq,
          r.t === "done" ? (r.mid ?? null) : endedMid(it.op, r.why),
        );
      }
    } else if (r.t === "move")
      for (const it of loaded.values())
        if (it.pid === r.pid && it.thread === r.from) it.thread = r.to;
  };
  const { journal } = openJournal<Rec>(d.dir, timers, isRec, replay);
  // A failed load keeps the journal file untouched: its blobs are not ours to collect or overwrite (D-217).
  const noBlobs = journal.memoryOnly;
  if (noBlobs) loaded.clear(); // a read error mid-load: never run on a replayed prefix
  // A record whose blob is missing cannot be sent: dropped. Blobs no record references are leftovers: removed.
  {
    const refd = new Set<string>();
    for (const [seq, it] of [...loaded]) {
      if (policy(it.kind).volatile) {
        // a permission request is never posted after a restart (D-325): the chat re-sends it if it still waits
        loaded.delete(seq);
        remember(seq, null);
        continue;
      }
      const name = it.op.m === "doc" ? it.op.blob : undefined;
      if (
        it.op.m === "doc" &&
        name === undefined &&
        it.op.path === undefined &&
        it.op.content === undefined
      ) {
        // its blob write had failed: the bytes only lived in the previous run's memory
        loaded.delete(seq);
        remember(seq, null);
        log("outbox.blob_missing", { code: "NOBYTES" });
        continue;
      }
      if (name === undefined) continue;
      try {
        blobLen.set(seq, statSync(join(blobDir, name)).size);
        refd.add(name);
      } catch (e) {
        loaded.delete(seq);
        remember(seq, null);
        log("outbox.blob_missing", codeFields(e));
      }
    }
    if (!noBlobs)
      try {
        for (const n of readdirSync(blobDir)) if (!refd.has(n)) rmBlob(n);
      } catch {} // no blobs dir yet
  }
  compact([...loaded.values()], true);

  // The mid a ref to an item that ended without one resolves to: a dropped, rejected or expired edit leaves its
  // target in place (later edits go there); only a gone target or a send that never posted resolves to null.
  function endedMid(op: Op, why: string | undefined): number | null {
    return why !== "gone" && "target" in op ? resolve(op.target).mid : null;
  }

  function compact(items: Item[], initial = false): void {
    // bytes kept in memory after a failed blob write: retry, so the blob exists before the record names it
    if (!noBlobs)
      for (const it of items) {
        const mem = memData.get(it.seq);
        if (mem && writeBlob(String(it.seq), mem)) {
          it.op = { ...it.op, blob: String(it.seq) } as Op;
          memData.delete(it.seq);
        }
      }
    for (const it of items) {
      const op = it.op;
      if ("target" in op) {
        const { mid } = resolve(op.target);
        if (mid !== null) op.target = { mid };
      }
    }
    const head: Rec[] = [{ t: "seq", next: nextSeq }];
    for (const [key, mid] of alias) head.push({ t: "alias", key, mid });
    const sizes = journal.rewrite([
      ...head,
      ...items.map((item): Rec => ({ t: "put", item })),
    ]);
    headBytes = 0;
    for (const n of sizes.splice(0, head.length)) headBytes += n; // sizes[i] is now item i's
    if (initial) {
      items.forEach((item, i) => {
        void add(item, sizes[i] as number);
        (live.get(item.seq) as Rt).doubt = true; // may have reached Telegram before the crash
      });
      for (const t of topics.values()) sortQ(t);
    } else
      items.forEach((item, i) => {
        const rt = live.get(item.seq) as Rt;
        liveBytes += (sizes[i] as number) - rt.bytes;
        rt.bytes = sizes[i] as number;
      });
  }

  // Bytes, not records: dead bytes over both the live bytes and compactAt, so each rewrite (<= the live bytes) is paid
  // for by at least as many bytes appended since the last one. Memory-only: memory is the truth, written back once a
  // minute until the disk works again (items delivered meanwhile replay at a restart until then: duplicates, no loss).
  function maybeCompact(): void {
    if (journal.memoryOnly) {
      retryAt ??= mono() + 60_000; // the failure just happened: give the disk a minute
      if (mono() < retryAt) return;
      retryAt = mono() + 60_000;
    } else {
      retryAt = null;
      const dead = journal.size - liveBytes - headBytes;
      if (dead <= liveBytes || dead <= compactAt) return;
    }
    compact([...live.values()].map((x) => x.item));
    // a failed rewrite leaves the dead bytes: wait for twice as many before the next try
    compactAt = Math.max(minDead, 2 * (journal.size - liveBytes - headBytes));
  }

  function add(item: Item, bytes: number, readyAt?: number): Promise<Result> {
    let settle!: (r: Result) => void;
    const done = new Promise<Result>((r) => {
      settle = r;
    });
    const rt: Rt = {
      item,
      bytes,
      settle,
      done,
      ...(readyAt === undefined ? {} : { readyAt }),
    };
    live.set(item.seq, rt);
    liveBytes += bytes;
    blobBytes += blobLen.get(item.seq) ?? 0;
    perPid.set(item.pid, (perPid.get(item.pid) ?? 0) + 1);
    const rank = policy(item.kind).drop;
    if (rank !== undefined && item.op.m !== "close") byRank[rank]?.add(rt);
    attach(rt);
    return done;
  }

  function attach(rt: Rt): void {
    const t = topic(rt.item.thread);
    t.q.add(rt);
    if (policy(rt.item.kind).held && rt.readyAt !== undefined) t.held.add(rt);
    if (rt.item.expired !== undefined) t.notice ??= rt;
  }

  function detach(t: Topic, rt: Rt): void {
    t.q.delete(rt);
    t.held.delete(rt);
    if (t.notice === rt) t.notice = null;
  }

  const write = (r: Rec): number => journal.append(r);

  // Ends an item: journal record, memory, promise. Callers pump afterwards.
  function finish(rt: Rt, r: Result): void {
    const { seq, thread } = rt.item;
    if (!live.delete(seq)) return;
    liveBytes -= rt.bytes;
    blobBytes -= blobLen.get(seq) ?? 0;
    blobLen.delete(seq);
    memData.delete(seq);
    if (rt.item.op.m === "doc" && rt.item.op.blob) rmBlob(rt.item.op.blob);
    const n = (perPid.get(rt.item.pid) ?? 1) - 1;
    if (n > 0) perPid.set(rt.item.pid, n);
    else perPid.delete(rt.item.pid);
    for (const s of byRank) s.delete(rt);
    const t = topic(thread);
    detach(t, rt);
    if (t.busy === rt) t.busy = null;
    write(
      r.ok
        ? { t: "done", seq, ...(r.mid !== undefined ? { mid: r.mid } : {}) }
        : { t: "drop", seq, why: r.why },
    );
    remember(seq, r.ok ? (r.mid ?? null) : endedMid(rt.item.op, r.why));
    rt.settle(r);
    maybeCompact();
  }

  function putItem(
    i: Omit<Item, "seq" | "at">,
    notBefore?: number,
    data?: Buffer,
  ): {
    seq: number;
    done: Promise<Result>;
  } {
    const item: Item = { ...i, seq: nextSeq++, at: now() };
    if (data && item.op.m === "doc") {
      const name = String(item.seq);
      if (!noBlobs && writeBlob(name, data)) {
        item.op = { ...item.op, blob: name };
        blobLen.set(item.seq, data.length);
      } else {
        memData.set(item.seq, data);
        blobLen.set(item.seq, data.length);
      }
    }
    const bytes = write({ t: "put", item });
    const done = add(
      item,
      bytes,
      notBefore === undefined ? undefined : mono() + notBefore,
    );
    if (item.ahead) sortQ(topic(item.thread));
    maybeCompact();
    return { seq: item.seq, done };
  }

  // Over a bound: oldest progress first, then status, then other non-final kinds; never final/reply nor in flight.
  function enforceBounds(): void {
    let dropped = 0;
    while (live.size > maxItems || liveBytes + blobBytes > maxBytes) {
      let victim: Rt | undefined;
      // skips at most one item in flight per topic
      for (const set of byRank) {
        for (const rt of set)
          if (topics.get(rt.item.thread)?.busy !== rt) {
            victim = rt;
            break;
          }
        if (victim) break;
      }
      if (!victim) {
        if (!overLimit) log("outbox.over_limit", { items: live.size });
        overLimit = true;
        break;
      }
      finish(victim, { ok: false, why: "dropped" });
      dropped++;
    }
    if (live.size <= maxItems && liveBytes + blobBytes <= maxBytes)
      overLimit = false;
    overflowN += dropped;
    if (overflowN > 0 && mono() >= overflowAt) {
      // at most once a minute, with the count since the last line
      log("outbox.overflow", { n: overflowN });
      overflowN = 0;
      overflowAt = mono() + 60_000;
    }
  }

  // Drops the topic's items older than maxAge: one log and one silent notice ahead of the rest.
  function expire(thread: number, t: Topic): void {
    const old: Rt[] = [];
    for (const rt of t.q) {
      // the expiry notice itself never expires: it carries the running count
      if (rt === t.busy || rt.item.expired !== undefined) continue;
      // shortcut: the queue is in put order, so the first young item ends the scan (a wall clock set back can leave
      // an older item behind it until it reaches the head); keeps the scan O(expired).
      if (now() - rt.item.at <= maxAge) break;
      old.push(rt);
    }
    if (old.length === 0) return;
    const pid = (old[0] as Rt).item.pid;
    for (const rt of old) finish(rt, { ok: false, why: "expired" });
    log("outbox.expired", { thread, n: old.length });
    // One notice per topic: a queued one (not in flight) takes the new count, journaled as a replacing put.
    const prev = t.notice !== t.busy ? t.notice : null;
    const n = old.length + (prev?.item.expired ?? 0);
    // F-23/F-24: icon + bold title; the plain text is the parse-error fallback
    const html = card(
      ICON.warn,
      "Messaggi non consegnati",
      `▸ ${n} durante l'interruzione`,
    );
    const op: Op = { m: "send", text: plain(html), html };
    if (!prev) {
      putItem({
        pid,
        thread,
        kind: "notice",
        op,
        silent: true,
        ahead: true,
        expired: n,
      });
      return;
    }
    prev.item.op = op;
    prev.item.expired = n;
    rejournal(prev);
  }

  // Journals the item again under its seq: replay keeps the last put of a seq.
  function rejournal(rt: Rt): void {
    const bytes = write({ t: "put", item: rt.item });
    liveBytes += bytes - rt.bytes;
    rt.bytes = bytes;
    maybeCompact();
  }

  function arm(ms: number): void {
    const at = mono() + ms;
    if (wake && wake.at <= at) return;
    if (wake) timers.clear(wake.t);
    wake = {
      at,
      t: timers.set(() => {
        wake = null;
        pump();
      }, ms),
    };
  }

  function pump(): void {
    if (!started || stopped) return;
    if (closing) return;
    if (pausedUntil > mono()) {
      arm(pausedUntil - mono());
      return;
    }
    for (const [thread, t] of topics) {
      if (t.busy) continue;
      expire(thread, t);
      const rt = first(t.q);
      if (!rt) {
        if (t.until <= mono()) topics.delete(thread);
        continue;
      }
      const ready = Math.max(t.until, rt.readyAt ?? 0);
      if (ready > mono()) {
        arm(ready - mono());
        continue;
      }
      t.busy = rt;
      const chain = d.queue
        .push(() => {
          if (closing) return Promise.resolve<Outcome>({ k: "skip" });
          atApi.add(rt);
          return attempt(rt);
        })
        .then(
          (o) => settle(t, rt, o),
          (e) => settle(t, rt, { k: "retry", error: e }),
        )
        .finally(() => {
          atApi.delete(rt);
          chains.delete(rt);
        });
      chains.set(rt, chain);
    }
  }

  function settle(t: Topic, rt: Rt, o: Outcome): void {
    if (stopped || !live.has(rt.item.seq)) return;
    t.busy = null;
    if (closing && o.k !== "ok" && o.k !== "gone" && o.k !== "rejected") return; // stays in doubt
    if (o.k === "ok") {
      t.attempt = 0;
      if (o.alias !== undefined && o.mid !== undefined) {
        setAlias(o.alias, o.mid);
        write({ t: "alias", key: o.alias, mid: o.mid });
      }
      finish(rt, { ok: true, ...(o.mid !== undefined ? { mid: o.mid } : {}) });
    } else if (o.k === "pause")
      pausedUntil = Math.max(pausedUntil, mono() + o.ms);
    else if (o.k === "retry") {
      t.attempt++;
      t.until = mono() + backoff(t.attempt);
      // once per outage of a topic; code and class only (fs and fetch messages may carry paths or URLs)
      if (t.attempt === 1)
        log("outbox.retry", {
          kind: rt.item.kind,
          ...codeFields(o.error),
          ...(o.error instanceof GrammyError
            ? { code: String(o.error.error_code) }
            : {}),
        });
    } else if (o.k === "gone")
      finish(rt, { ok: false, why: "gone", error: o.error });
    else if (o.k === "rejected") {
      log("outbox.rejected", { kind: rt.item.kind, code: o.code });
      finish(rt, { ok: false, why: "rejected", error: o.error });
    } else if (o.k === "thread") {
      threadGone(t, rt);
      return;
    }
    pump();
  }

  // The item's topic is gone: its pid's items follow that pid's onGone (moved to a new thread or dropped); items of
  // other pids stay and reach their own onGone when they get to the head (one ended chat never drops a live one's).
  function threadGone(t: Topic, rt: Rt): void {
    const { pid, thread } = rt.item;
    t.busy = rt; // the topic waits for onGone
    d.onGone(pid, thread).then(
      (to) => {
        if (stopped) return;
        t.busy = null;
        if (to === thread) {
          t.attempt++;
          t.until = mono() + backoff(t.attempt);
        } else if (to !== null) {
          write({ t: "move", pid, from: thread, to });
          for (const x of [...t.q].filter((x) => x.item.pid === pid)) {
            detach(t, x);
            x.item.thread = to;
            attach(x);
          }
          sortQ(topic(to));
        } else {
          const mine = [...t.q].filter((x) => x.item.pid === pid);
          for (const x of mine) finish(x, { ok: false, why: "gone" });
          log("outbox.topic_gone", { thread, n: mine.length });
        }
        pump();
      },
      (e) => {
        if (stopped) return;
        t.busy = null;
        settle(t, rt, { k: "retry", error: e });
      },
    );
  }

  // Runs inside the paced queue: API calls only (onGone pushes to the queue, so it runs outside).
  async function attempt(rt: Rt): Promise<Outcome> {
    if (closing || pausedUntil > mono()) return { k: "skip" };
    rt.doubt = true;
    const { op, thread } = rt.item;
    try {
      if (op.m === "close") {
        try {
          await d.api.closeForumTopic(d.groupChatId, thread);
        } catch (e) {
          // already closed or gone: nothing left to close
          if (
            isGone(e) ||
            (e instanceof GrammyError && TOPIC_NOT_MODIFIED.test(e.description))
          )
            return { k: "ok" };
          throw e;
        }
        return { k: "ok" };
      }
      if (op.m === "send") return { k: "ok", mid: await send(rt, op) };
      if (op.m === "doc") {
        let data: Buffer;
        try {
          data =
            memData.get(rt.item.seq) ??
            (op.blob
              ? readFileSync(join(blobDir, op.blob))
              : op.path
                ? readSendable(op.path, stateDir)
                : Buffer.from(op.content ?? "", "utf8"));
        } catch (e) {
          return {
            k: "rejected",
            code: e instanceof SendRefusal ? e.reason : "unreadable",
            error: e,
          };
        }
        const file = new InputFile(data, op.name);
        const flag = notify(!rt.item.silent);
        const o = { ...op.extra, message_thread_id: thread };
        const m = op.photo
          ? await d.api.sendPhoto(d.groupChatId, file, { ...o, ...flag })
          : await d.api.sendDocument(d.groupChatId, file, { ...o, ...flag });
        return { k: "ok", mid: m.message_id };
      }
      const { mid, key } = resolve(op.target);
      if (mid === null)
        return op.m === "edit" && op.sendIfGone
          ? { k: "ok", mid: await send(rt, op), alias: key }
          : { k: "gone" };
      try {
        if (op.m === "delete") await d.api.deleteMessage(d.groupChatId, mid);
        else if (op.m === "markup")
          await d.api.editMessageReplyMarkup(
            d.groupChatId,
            mid,
            op.reply_markup ? { reply_markup: op.reply_markup as never } : {},
          );
        else
          await withPlain(op, (text, o) =>
            d.api.editMessageText(d.groupChatId, mid, text, o),
          );
        return { k: "ok", mid };
      } catch (e) {
        if (!(e instanceof GrammyError)) throw e;
        if (NOT_MODIFIED.test(e.description) && op.m !== "delete")
          return { k: "ok", mid };
        if (!TARGET_GONE.test(e.description)) throw e;
        // later items aimed at the same original resolve to the new message (no cascade of new messages)
        if (op.m === "edit" && op.sendIfGone)
          return { k: "ok", mid: await send(rt, op), alias: key };
        return { k: "gone", error: e };
      }
    } catch (e) {
      return classify(e);
    }
  }

  async function send(
    rt: Rt,
    op: {
      text: string;
      html?: string;
      extra?: Extra;
      markupOptional?: boolean;
    },
  ): Promise<number> {
    const flag = notify(!rt.item.silent);
    const base: Extra = { ...op.extra, message_thread_id: rt.item.thread };
    const go = (o: Extra) =>
      withPlain({ ...op, extra: o }, (text, x) =>
        (policy(rt.item.kind).formApi
          ? (d.formApi ?? d.api)
          : d.api
        ).sendMessage(d.groupChatId, text, { ...x, ...flag }),
      );
    try {
      return (await go(base)).message_id;
    } catch (e) {
      if (
        !op.markupOptional ||
        base.reply_markup === undefined ||
        !(e instanceof GrammyError) ||
        e.error_code !== 400 ||
        isGone(e)
      )
        throw e;
      const { reply_markup: _, ...bare } = base;
      return (await go(bare)).message_id;
    }
  }

  // html (or extra.parse_mode) first; a parse error retries once as plain text without parse_mode.
  async function withPlain<T>(
    op: { text: string; html?: string; extra?: Extra },
    call: (text: string, o: Extra) => Promise<T>,
  ): Promise<T> {
    const { parse_mode, ...plain } = op.extra ?? {};
    const mode = op.html !== undefined ? "HTML" : parse_mode;
    if (mode === undefined) return call(op.text, plain);
    try {
      return await call(op.html ?? op.text, { ...plain, parse_mode: mode });
    } catch (e) {
      if (!(e instanceof GrammyError) || !PARSE_ERR.test(e.description))
        throw e;
      return call(op.text, plain);
    }
  }

  function classify(e: unknown): Outcome {
    if (!(e instanceof GrammyError)) return { k: "retry", error: e }; // network
    if (e.error_code === 429)
      return { k: "pause", ms: (e.parameters.retry_after ?? 1) * 1000 };
    if (isGone(e)) return { k: "thread" };
    if (e.error_code === 401 || e.error_code >= 500)
      return { k: "retry", error: e };
    return { k: "rejected", code: String(e.error_code), error: e };
  }

  return {
    cancel(seq, pid) {
      const rt = live.get(seq);
      if (
        !rt ||
        rt.item.pid !== pid ||
        !policy(rt.item.kind).ownedByPid ||
        rt.doubt ||
        atApi.has(rt) ||
        topic(rt.item.thread).busy === rt
      )
        return false;
      finish(rt, { ok: false, why: "dropped" });
      pump();
      return true;
    },
    settled(seq, owner) {
      const rt = live.get(seq);
      if (rt)
        return owner === undefined ||
          (rt.item.pid === owner.pid &&
            rt.item.kind === owner.kind &&
            KIND[owner.kind].ownedByPid)
          ? rt.done
          : Promise.resolve({ ok: false, why: "gone" });
      const m = mids.get(seq);
      return Promise.resolve(
        typeof m === "number"
          ? { ok: true, mid: m }
          : { ok: false, why: "gone" },
      );
    },
    put(i) {
      if (stopped)
        return {
          seq: -1,
          done: Promise.resolve({ ok: false, why: "stopped" }),
        };
      // A reply or notice never waits for the merge window of a held working message ahead of it.
      const t = topics.get(i.thread);
      if (!KIND[i.kind].held && t) {
        for (const rt of t.held) delete rt.readyAt;
        t.held.clear();
      }
      const r = putItem(
        {
          pid: i.pid,
          thread: i.thread,
          kind: i.kind,
          op: i.op,
          ...(i.silent ? { silent: true } : {}),
          ...(KIND[i.kind].ahead ? { ahead: true } : {}),
        },
        i.notBefore,
        i.data,
      );
      enforceBounds();
      pump();
      return r;
    },
    replace(seq, patch) {
      const rt = live.get(seq);
      if (stopped || !rt || rt.doubt || topic(rt.item.thread).busy === rt)
        return false;
      if (patch.op) {
        rt.item.op = patch.op;
        rejournal(rt);
      }
      if (patch.notBefore !== undefined) {
        rt.readyAt = mono() + patch.notBefore;
        if (policy(rt.item.kind).held) topic(rt.item.thread).held.add(rt);
      }
      enforceBounds();
      pump();
      return true;
    },
    async cancelClose(thread) {
      for (;;) {
        if (stopped) return false;
        const t = topics.get(thread);
        const rt = t && [...t.q].find((x) => x.item.op.m === "close");
        if (!t || !rt) return false;
        const chain = chains.get(rt);
        if (t.busy === rt && chain) {
          await chain; // in flight: cannot be called back; its outcome decides
          continue;
        }
        finish(rt, { ok: false, why: "dropped" });
        pump();
        return !rt.doubt;
      }
    },
    room: () => maxBytes - liveBytes - blobBytes,
    pending(pid) {
      return pid === undefined ? live.size : (perPid.get(pid) ?? 0);
    },
    start() {
      if (started || stopped) return;
      started = true;
      pump();
    },
    async stop() {
      if (closing) return;
      closing = true;
      if (wake) timers.clear(wake.t);
      wake = null;
      // Calls already at Telegram: wait (bounded) so their done is journaled; past the bound they stay in doubt.
      if (atApi.size > 0) {
        let t: unknown;
        await Promise.race([
          Promise.all([...atApi].map((rt) => chains.get(rt))),
          new Promise<void>((r) => {
            t = timers.set(r, d.stopWaitMs ?? 2000);
          }),
        ]);
        timers.clear(t);
      }
      stopped = true;
      if (overflowN > 0) log("outbox.overflow", { n: overflowN });
      for (const rt of live.values()) rt.settle({ ok: false, why: "stopped" });
      journal.close();
    },
    moveThread(pid, from, to) {
      const t = topics.get(from);
      // shortcut: a head in flight (or waiting on onGone) is left to threadGone, which moves the rest itself; a put on
      // `to` meanwhile may overtake it. Upgrade if recreates during an in-flight attempt show up out of order.
      if (stopped || from === to || !t || t.busy) return 0;
      const mine = [...t.q].filter((x) => x.item.pid === pid);
      if (mine.length === 0) return 0;
      write({ t: "move", pid, from, to });
      for (const x of mine) {
        detach(t, x);
        x.item.thread = to;
        attach(x);
      }
      sortQ(topic(to)); // by seq: the moved backlog is older than anything put on `to` after the recreate
      pump();
      return mine.length;
    },
  };
}
