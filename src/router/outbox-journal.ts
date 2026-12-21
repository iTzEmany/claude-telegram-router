import {
  closeSync,
  fdatasyncSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { codeFields, errCode, log } from "./log.ts";

export type Timers = {
  set(fn: () => void, ms: number): unknown;
  clear(t: unknown): void;
};

export const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref(); // never keeps the process alive
    return t;
  },
  clear: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

const SYNC_MS = 100;
export const CHUNK = 1 << 20; // load read size and rewrite batch size
const line = (r: unknown) => {
  const json = JSON.stringify(r);
  return `${Bun.hash.crc32(json).toString(16).padStart(8, "0")} ${json}\n`;
};

export interface Journal<R> {
  /** Synchronous append (one write syscall); returns the record's byte size. In memory-only mode nothing is written. */
  append(r: R): number;
  /**
   * Replaces the whole file with `rs` (tmp + fsync + rename), then appends after them; returns each record's byte size.
   * If the tmp write fails the old file stays the journal and appends go on after it (never deleted nor truncated: it may
   * be the only copy of undelivered items). In memory-only mode after a runtime error, a rewrite that works ends it.
   */
  rewrite(rs: R[]): number[];
  close(): void;
  readonly memoryOnly: boolean;
  /** Bytes in the file as far as this run knows (loaded + written). */
  readonly size: number;
}

/**
 * `<dir>/journal.jsonl`: one `<crc32 hex> <json>\n` line per record. A torn last line or a line whose crc or JSON
 * fails is skipped (one log); content never throws. An fs error at the load makes the run memory-only and the file is
 * never written; a later write error makes it memory-only until a rewrite works (one log each). The fd for appends is
 * opened only by `rewrite`, after sealing a torn tail with "\n", so a torn tail is never glued to a new record.
 */
export function openJournal<R>(
  dir: string,
  timers: Timers = realTimers,
  valid: (r: unknown) => boolean = () => true, // a parsed record failing it counts as corrupt
  onRecord?: (r: R) => void, // streamed: with it `records` stays empty and the file is never held whole in memory
): { journal: Journal<R>; records: R[] } {
  const path = join(dir, "journal.jsonl");
  let fd: number | null = null;
  let memoryOnly = false;
  let syncTimer: unknown = null;
  let loaded = false; // false: the load failed, the file is never written
  let torn = false; // the file ends inside a line
  let size = 0;

  // The file is kept as is: delivered items may replay after a restart (duplicates), never lost (D-217).
  function fail(e: unknown): void {
    if (memoryOnly) return;
    memoryOnly = true;
    if (syncTimer !== null) timers.clear(syncTimer);
    syncTimer = null;
    if (fd !== null)
      try {
        closeSync(fd);
      } catch {} // already failing: the one log below covers it
    fd = null;
    log("outbox.disk_error", codeFields(e));
  }

  const records: R[] = [];
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let bad = 0;
    const take = (b: Buffer): void => {
      const p = b.toString("utf8");
      const json = p.slice(9);
      if (
        p[8] !== " " ||
        p.slice(0, 8) !== Bun.hash.crc32(json).toString(16).padStart(8, "0")
      ) {
        bad++;
        return;
      }
      let r: unknown;
      try {
        r = JSON.parse(json);
      } catch {
        bad++;
        return;
      }
      if (!valid(r)) bad++;
      else (onRecord ?? ((x: R) => void records.push(x)))(r as R); // a throwing callback is not corruption
    };
    let rfd: number | null = null;
    try {
      rfd = openSync(path, "r");
    } catch (e) {
      if (errCode(e) !== "ENOENT") throw e; // unreadable: memory only, the file is never overwritten
    }
    if (rfd !== null)
      try {
        const buf = Buffer.allocUnsafe(CHUNK);
        let rest: Buffer[] = []; // pieces of the line crossing the chunk end (split on bytes: UTF-8 safe)
        for (;;) {
          const n = readSync(rfd, buf, 0, CHUNK, null);
          if (n === 0) break;
          size += n;
          let from = 0;
          for (
            let i = buf.indexOf(10, 0);
            i >= 0 && i < n;
            i = buf.indexOf(10, from)
          ) {
            take(
              rest.length > 0
                ? Buffer.concat([...rest, buf.subarray(from, i)])
                : buf.subarray(from, i),
            );
            rest = [];
            from = i + 1;
          }
          if (from < n) rest.push(Buffer.from(buf.subarray(from, n))); // a copy: buf is reused
        }
        torn = rest.length > 0; // text after the last \n is a torn write
        if (torn) bad++;
      } finally {
        closeSync(rfd);
      }
    if (bad > 0) log("outbox.corrupt", { lines: bad });
    loaded = true;
  } catch (e) {
    records.length = 0; // never a replayed prefix
    fail(e);
  }

  function sync(): void {
    syncTimer = null;
    if (fd === null) return;
    try {
      fdatasyncSync(fd);
    } catch (e) {
      fail(e);
    }
  }

  function openAppend(): void {
    try {
      fd = openSync(path, "a", 0o600);
      if (torn) {
        writeSync(fd, "\n");
        size++;
        torn = false;
      }
    } catch (e) {
      fail(e);
    }
  }

  const journal: Journal<R> = {
    append(r) {
      const s = line(r);
      const buf = Buffer.from(s);
      if (fd === null) return buf.length;
      try {
        const n = writeSync(fd, buf);
        size += n;
        if (n !== buf.length)
          throw Object.assign(new Error("short write"), { code: "ENOSPC" });
        syncTimer ??= timers.set(sync, SYNC_MS);
      } catch (e) {
        fail(e);
      }
      return buf.length;
    },
    rewrite(rs) {
      const sizes: number[] = [];
      const allSizes = () => {
        sizes.length = 0;
        for (const r of rs) sizes.push(Buffer.byteLength(line(r)));
        return sizes;
      };
      if (!loaded) return allSizes();
      let total = 0;
      try {
        total = writeAtomicStreamed(path, rs, sizes);
      } catch (e) {
        allSizes();
        if (memoryOnly) return sizes; // still failing: already logged
        log("outbox.compact_error", codeFields(e));
        if (fd === null) openAppend(); // the first rewrite: go on with the old file
        return sizes;
      }
      if (fd !== null)
        try {
          closeSync(fd); // the replaced file
        } catch {}
      fd = null;
      size = total;
      torn = false;
      const was = memoryOnly;
      memoryOnly = false;
      openAppend();
      if (was && !memoryOnly) log("outbox.disk_ok", {});
      return sizes;
    },
    close() {
      if (syncTimer !== null) timers.clear(syncTimer);
      sync();
      if (fd !== null)
        try {
          closeSync(fd);
        } catch (e) {
          fail(e);
        }
      fd = null;
    },
    get memoryOnly() {
      return memoryOnly;
    },
    get size() {
      return size;
    },
  };
  return { journal, records };
}

/** tmp + fsync + rename + dir fsync like `writeFileAtomic`, but the lines are written in ~1 MB batches. Fills `sizes`. */
function writeAtomicStreamed<R>(
  path: string,
  rs: R[],
  sizes: number[],
): number {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let total = 0;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      let batch: string[] = [];
      let bytes = 0;
      const flush = () => {
        if (batch.length > 0) writeFileSync(fd, batch.join(""));
        batch = [];
        bytes = 0;
      };
      for (const r of rs) {
        const l = line(r);
        const n = Buffer.byteLength(l);
        sizes.push(n);
        total += n;
        batch.push(l);
        bytes += n;
        if (bytes >= CHUNK) flush();
      }
      flush();
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  try {
    const dfd = openSync(dirname(path), "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch (e) {
    log("outbox.dirsync_error", codeFields(e)); // the rename is done: the new file is the journal
  }
  return total;
}
