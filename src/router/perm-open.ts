import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../shared/atomic.ts";
import { codeFields, log } from "./log.ts";

/** A permission message posted with live buttons: what a restart needs to close it as «scaduta» (D-325). */
export type OpenPerm = {
  pid: number;
  thread: number;
  mid: number;
  html: string;
};
const MAX = 200;

/** The permission messages that may still show buttons, kept on disk (atomic) so a restart can expire them. No file = memory only. */
export function createPermOpen(file?: string, write = writeFileAtomic) {
  let list: OpenPerm[] = [];
  try {
    if (file) {
      const v: unknown = JSON.parse(readFileSync(file, "utf8"));
      const arr = Array.isArray(v) // v1 file, or the bare array an earlier version wrote
        ? v
        : (v as { v?: unknown; open?: unknown } | null)?.v === 1 &&
            Array.isArray((v as { open?: unknown }).open)
          ? (v as { open: unknown[] }).open
          : undefined;
      if (!arr) log("router.perm_open_corrupt", {});
      else
        list = arr.filter(
          (x: Partial<OpenPerm> | null): x is OpenPerm =>
            !!x &&
            typeof x.pid === "number" &&
            typeof x.thread === "number" &&
            typeof x.mid === "number" &&
            typeof x.html === "string",
        );
      list = list.slice(-MAX); // an oversized file queues no more than the cap
    }
  } catch (e) {
    if (e instanceof SyntaxError) log("router.perm_open_corrupt", {});
    else if ((e as { code?: string }).code !== "ENOENT")
      log("router.perm_open_load_error", codeFields(e));
  }
  // Mutations of one tick share one write (a microtask); `flush` writes at once, before a verdict's closing edit is handed over.
  let dirty = false;
  let queued = false;
  const flush = () => {
    if (!file || !dirty) return;
    dirty = false;
    try {
      write(file, JSON.stringify({ v: 1, open: list }));
    } catch (e) {
      log("router.perm_open_save_error", codeFields(e));
    }
  };
  const save = () => {
    if (!file) return;
    dirty = true;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      flush();
    });
  };
  return {
    /** Entries of earlier runs, read once at start. */
    earlier: [...list],
    add(p: OpenPerm) {
      list.push(p);
      if (list.length > MAX) list.shift();
      save();
    },
    /** The message's final text changed (verdict decided): a restart writes this one, never «scaduta» over it. */
    set(mid: number, html: string) {
      const e = list.find((x) => x.mid === mid);
      if (!e) return;
      e.html = html;
      save();
    },
    flush,
    remove(mid: number) {
      // Lazy, no save: a stale entry only re-applies its final text at restart («not modified» = ok); the next add/set writes it out.
      list = list.filter((x) => x.mid !== mid);
      dirty = true;
    },
  };
}
