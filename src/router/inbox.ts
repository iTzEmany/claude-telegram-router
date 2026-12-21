/**
 * Inbound attachment downloader.
 * Adapted from the official Telegram channel plugin for Claude Code
 * (claude-plugins-official/telegram 0.0.7, server.ts), Apache-2.0.
 * Changes: shared by photos and download_attachment, size cap, in-flight and
 * completed-path dedup, 0700/0600 modes, errors never carry the URL or token.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Api, GrammyError } from "grammy";
import { codeFields, log, redact } from "./log.ts";

export interface Downloader {
  download(fileId: string): Promise<string>; // absolute path of the saved file
}

const CACHE_MAX = 500;
const MB = 1024 * 1024;
export const DEFAULT_INBOX_MAX_MB = 500;

/** Paths being written now: trim and empty never delete them. */
export const inProgress = new Set<string>();

/** Regular files directly in `dir` (lstat: a symlink or subdir is skipped, never followed). */
function inboxFiles(
  dir: string,
): { p: string; size: number; mtimeMs: number }[] {
  const out: { p: string; size: number; mtimeMs: number }[] = [];
  try {
    if (!lstatSync(dir).isDirectory()) return out;
    for (const e of readdirSync(dir)) {
      try {
        const p = join(dir, e);
        const st = lstatSync(p);
        // a hard-linked file counts 0 bytes: unlinking it frees nothing
        if (st.isFile())
          out.push({
            p,
            size: st.nlink > 1 ? 0 : st.size,
            mtimeMs: st.mtimeMs,
          });
      } catch {} // gone meanwhile
    }
  } catch {} // missing inbox
  return out;
}

export function inboxStats(dir: string): {
  files: number;
  bytes: number;
  oldestMs?: number; // oldest mtime
} {
  const f = inboxFiles(dir);
  return {
    files: f.length,
    bytes: f.reduce((a, x) => a + x.size, 0),
    oldestMs: f.length ? Math.min(...f.map((x) => x.mtimeMs)) : undefined,
  };
}

function removeFiles(list: { p: string; size: number }[]) {
  let files = 0;
  let bytes = 0;
  for (const f of list) {
    try {
      unlinkSync(f.p);
      files++;
      bytes += f.size;
    } catch (e) {
      log("router.inbox_delete_error", codeFields(e));
    }
  }
  return { files, bytes };
}

const YOUNG_MS = 120_000;

/**
 * Deletes oldest-mtime first until the inbox is within `maxBytes` (R-114). Never deletes a file changed in the last
 * 2 min (the one just written, a voice awaiting transcription, a just-announced attachment): the cap may be exceeded
 * briefly. A future mtime sorts as `now`; youth is judged by ctime, which a file cannot set into the future.
 */
export function trimInbox(dir: string, maxBytes: number, now = Date.now()) {
  const f = inboxFiles(dir).sort(
    (a, b) => Math.min(a.mtimeMs, now) - Math.min(b.mtimeMs, now),
  );
  let total = f.reduce((a, x) => a + x.size, 0);
  const victims: typeof f = [];
  for (const x of f) {
    if (total <= maxBytes) break;
    if (
      inProgress.has(x.p) ||
      x.size === 0 ||
      now - Math.min(x.mtimeMs, now) < YOUNG_MS
    )
      continue;
    victims.push(x);
    total -= x.size;
  }
  return removeFiles(victims);
}

/** Deletes every regular file not in progress (R-115). */
export function emptyInbox(dir: string) {
  return removeFiles(inboxFiles(dir).filter((x) => !inProgress.has(x.p)));
}

export function createDownloader(opts: {
  api: Api;
  token: string;
  apiRoot?: string; // default https://api.telegram.org
  inboxDir: string;
  fetch?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
  inboxMaxMB?: number;
}): Downloader {
  const maxBytes = opts.maxBytes ?? 20 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const doFetch = opts.fetch ?? fetch;
  const done = new Map<string, string>(); // insertion order = eviction order
  const inflight = new Map<string, Promise<string>>();

  async function run(fileId: string): Promise<string> {
    try {
      const file = await opts.api.getFile(fileId);
      if (!file.file_path) throw new Error("no file path");
      if ((file.file_size ?? 0) > maxBytes) throw new Error("file too large");
      const res = await doFetch(
        `${opts.apiRoot ?? "https://api.telegram.org"}/file/bot${opts.token}/${file.file_path}`,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error("file too large");
      const dot = file.file_path.lastIndexOf(".");
      const ext =
        (dot >= 0 ? file.file_path.slice(dot + 1) : "").replace(
          /[^A-Za-z0-9]/g,
          "",
        ) || "bin";
      const id =
        (file.file_unique_id ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "dl";
      mkdirSync(opts.inboxDir, { recursive: true, mode: 0o700 });
      chmodSync(opts.inboxDir, 0o700);
      const path = join(opts.inboxDir, `${Date.now()}-${id}.${ext}`);
      inProgress.add(path);
      try {
        writeFileSync(path, buf, { mode: 0o600 });
      } finally {
        inProgress.delete(path);
      }
      trimInbox(opts.inboxDir, (opts.inboxMaxMB ?? DEFAULT_INBOX_MAX_MB) * MB);
      return path;
    } catch (e) {
      if (e instanceof Error && e.name === "TimeoutError")
        throw new Error("download failed: timeout");
      if (e instanceof GrammyError)
        throw new Error(`download failed: ${redact(e.description)}`);
      const m = redact(e instanceof Error ? e.message : String(e));
      // Only our own messages pass through; anything from fetch/grammY may hold the URL.
      if (/^(file too large|no file path)$/.test(m)) throw new Error(m);
      const http = /^HTTP \d+$/.test(m) ? m : "network error";
      throw new Error(`download failed: ${http}`);
    }
  }

  return {
    download(fileId) {
      const hit = done.get(fileId);
      if (hit) {
        if (existsSync(hit)) return Promise.resolve(hit);
        done.delete(fileId); // removed by the cleanup: download again
      }
      let p = inflight.get(fileId);
      if (!p) {
        p = run(fileId)
          .then((path) => {
            done.set(fileId, path);
            if (done.size > CACHE_MAX)
              done.delete(done.keys().next().value as string);
            return path;
          })
          .finally(() => inflight.delete(fileId));
        inflight.set(fileId, p);
      }
      return p;
    },
  };
}

const MAX_AGE_MS = 7 * 86_400_000;

/** Deletes regular files directly in `dir` older than 7 days (R-31). Symlinks and subdirs are never touched. */
export function cleanInbox(
  dir: string,
  now = Date.now(),
  maxMB = DEFAULT_INBOX_MAX_MB,
): number {
  let n = 0;
  try {
    if (!lstatSync(dir).isDirectory()) return 0; // a symlinked root is not followed
    for (const e of readdirSync(dir)) {
      try {
        const p = join(dir, e);
        const st = lstatSync(p); // lstat: a symlink is not a regular file
        if (st.isFile() && now - st.mtimeMs > MAX_AGE_MS) {
          unlinkSync(p);
          n++;
        }
      } catch {} // gone or not deletable: skip it, the next run retries
    }
  } catch {} // missing inbox: nothing to do
  n += trimInbox(dir, maxMB * MB, now).files;
  log("router.inbox_cleanup", { deleted: n });
  return n;
}

/** Cleans now and then daily (tests shorten it); the timer never keeps the process alive. */
export function startInboxCleanup(
  dir: string,
  o?: { now?: () => number; everyMs?: number; inboxMaxMB?: number },
): ReturnType<typeof setInterval> {
  const run = () => cleanInbox(dir, o?.now?.() ?? Date.now(), o?.inboxMaxMB);
  run();
  const timer = setInterval(run, o?.everyMs ?? 86_400_000);
  timer.unref();
  return timer;
}
