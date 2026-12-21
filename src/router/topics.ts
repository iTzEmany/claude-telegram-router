import { basename, isAbsolute, resolve } from "node:path";
import { cut } from "../shared/text.ts";
import { errorFields, log } from "./log.ts";
import type { RouterState, TopicRecord } from "./state.ts";

const MAX_TOPIC_NAME = 128;

/** The thread no longer exists in Telegram. */
export class TopicGoneError extends Error {}

export interface TopicApi {
  create(name: string): Promise<number>;
  close(threadId: number): Promise<void>;
  reopen(threadId: number): Promise<void>;
  rename(threadId: number, name: string): Promise<void>;
}

/** Git toplevel of `dir`; any failure gives `dir` itself. */
export function projectRoot(dir: string): string {
  let out = dir;
  try {
    const r = Bun.spawnSync(
      ["git", "-C", dir, "rev-parse", "--show-toplevel"],
      {
        timeout: 2000,
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const top = r.exitCode === 0 ? r.stdout.toString().trim() : "";
    if (top) out = top;
  } catch {
    // git missing: fall back to dir
  }
  return resolve(out);
}

/** «base», «base 2», and with a label «base 2 · label»; the label never pushes the name past Telegram's limit. */
export function topicName(base: string, n: number, label?: string): string {
  const tail = (n > 1 ? ` ${n}` : "") + (label ? ` · ${label}` : "");
  return cut(base || "chat", MAX_TOPIC_NAME - tail.length) + tail;
}

// The Telegram title; rec.name stays the base name (chat-to-chat name, D-119).
const shownName = (r: TopicRecord) => topicName(r.base, r.n, r.label);

export class Topics {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly state: RouterState;
  private readonly save: () => void;
  private readonly api: TopicApi;
  private readonly root: (dir: string) => string;

  constructor(opts: {
    state: RouterState;
    save: () => void;
    api: TopicApi;
    root?: (dir: string) => string;
  }) {
    this.state = opts.state;
    this.save = opts.save;
    this.api = opts.api;
    this.root = opts.root ?? projectRoot;
  }

  // Core invariant: one operation at a time, so two assigns never claim the same topic.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  assign(
    claudePid: number,
    projectDir: string,
  ): Promise<{ threadId: number; name: string }> {
    return this.serial(async () => {
      if (!Number.isInteger(claudePid) || claudePid <= 0) {
        throw new Error("invalid claudePid");
      }
      const root = this.root(projectDir);
      if (!isAbsolute(root) || root.length > 4096)
        throw new Error("invalid root");
      const topics = this.state.topics;
      const held = topics.find((t) => t.claudePid === claudePid);
      // Pid reuse: a pid holding another project's topic must not inherit it.
      if (held && held.root !== root) await this.closeRecord(held);
      let rec =
        topics.find((t) => t.claudePid === claudePid) ??
        topics
          .filter((t) => t.root === root && t.claudePid === undefined)
          .sort((a, b) => a.n - b.n)[0];
      if (rec) {
        if (!rec.open) await this.reopen(rec);
        rec.claudePid = claudePid;
        rec.open = true;
      } else {
        const base = cut(basename(root) || "chat", MAX_TOPIC_NAME);
        const used = new Set(
          topics.filter((t) => t.base === base).map((t) => t.n),
        );
        const names = new Set(topics.map((t) => t.name));
        let n = 1;
        while (used.has(n) || names.has(topicName(base, n))) n++;
        const name = topicName(base, n);
        const threadId = await this.api.create(name);
        rec = { root, base, n, name, threadId, open: true, claudePid };
        topics.push(rec);
      }
      this.save();
      return { threadId: rec.threadId, name: rec.name };
    });
  }

  private async reopen(rec: TopicRecord): Promise<void> {
    try {
      await this.api.reopen(rec.threadId);
      if (rec.titleStale) {
        try {
          await this.api.rename(rec.threadId, rec.name);
          delete rec.titleStale;
        } catch (e) {
          log("topics.rename_back_failed", {
            threadId: rec.threadId,
            ...errorFields(e),
          });
        }
      }
      return;
    } catch (e) {
      if (!(e instanceof TopicGoneError)) throw e;
      rec.threadId = await this.api.create(shownName(rec));
      delete rec.titleStale; // the new topic is created with the base name
      delete rec.statsMessageId; // lived in the old thread
    }
  }

  /** Resolves once every queued operation has finished (used before shutdown). */
  async idle(): Promise<void> {
    let c: Promise<unknown>;
    do {
      c = this.chain;
      await c;
    } while (c !== this.chain);
  }

  /** The held topic vanished in Telegram: create a replacement with the same name. `stale` guards against two failing calls recreating twice. */
  recreate(
    claudePid: number,
    stale: number,
  ): Promise<{ threadId: number; name: string }> {
    return this.serial(async () => {
      const rec = this.state.topics.find((t) => t.claudePid === claudePid);
      if (!rec) throw new Error("no topic held");
      if (rec.threadId === stale) {
        rec.threadId = await this.api.create(shownName(rec));
        delete rec.statsMessageId;
        this.save();
      }
      return { threadId: rec.threadId, name: rec.name };
    });
  }

  /** /nome: rename the topic, then store the label (none clears it). A failed rename changes nothing and throws. */
  setLabel(claudePid: number, label: string | undefined): Promise<void> {
    return this.serial(async () => {
      const rec = this.state.topics.find((t) => t.claudePid === claudePid);
      if (!rec) throw new Error("no topic held");
      // Stored first: a crash between the rename and the save must still find the label at chat end.
      const prev = rec.label;
      if (label) rec.label = label;
      else delete rec.label;
      this.save();
      try {
        await this.api.rename(
          rec.threadId,
          topicName(rec.base, rec.n, label || undefined),
        );
      } catch (e) {
        if (prev) rec.label = prev;
        else delete rec.label;
        this.save();
        throw e;
      }
    });
  }

  labelOf(threadId: number | null): string | undefined {
    return this.state.topics.find((t) => t.threadId === threadId)?.label;
  }

  release(claudePid: number): Promise<void> {
    return this.serial(async () => {
      const rec = this.state.topics.find((t) => t.claudePid === claudePid);
      if (rec) await this.closeRecord(rec);
    });
  }

  closeOrphans(livePids: Set<number>): Promise<void> {
    return this.serial(async () => {
      for (const rec of this.state.topics) {
        if (rec.open && !(rec.claudePid && livePids.has(rec.claudePid))) {
          await this.closeRecord(rec);
        }
      }
    });
  }

  // A failed close is logged and the record is released anyway: the chat is gone either way.
  private async closeRecord(rec: TopicRecord): Promise<void> {
    if (rec.label) {
      try {
        await this.api.rename(rec.threadId, rec.name);
      } catch (e) {
        if (!(e instanceof TopicGoneError)) {
          rec.titleStale = true; // fixed when the topic is reopened
          log("topics.rename_back_failed", {
            threadId: rec.threadId,
            ...errorFields(e),
          });
        }
      }
      delete rec.label;
    }
    try {
      await this.api.close(rec.threadId);
    } catch (e) {
      if (!(e instanceof TopicGoneError)) {
        log("topics.close_failed", {
          threadId: rec.threadId,
          ...errorFields(e),
        });
      }
    }
    rec.open = false;
    delete rec.claudePid;
    this.save();
  }
}
