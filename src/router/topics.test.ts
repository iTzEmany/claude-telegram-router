import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { emptyState, loadState, type RouterState, saveState } from "./state.ts";
import {
  projectRoot,
  type TopicApi,
  TopicGoneError,
  Topics,
  topicName,
} from "./topics.ts";

class FakeApi implements TopicApi {
  next = 100;
  created: string[] = [];
  closed: number[] = [];
  reopened: number[] = [];
  createGate?: Promise<void>;
  failCreate = false;
  goneReopen = false;
  closeError?: Error;
  renamed: [number, string][] = [];
  renameError?: Error;
  async rename(id: number, name: string) {
    this.renamed.push([id, name]);
    if (this.renameError) throw this.renameError;
  }
  async create(name: string) {
    await this.createGate;
    if (this.failCreate) throw new Error("create failed");
    this.created.push(name);
    return this.next++;
  }
  async close(id: number) {
    this.closed.push(id);
    if (this.closeError) throw this.closeError;
  }
  async reopen(id: number) {
    this.reopened.push(id);
    if (this.goneReopen) throw new TopicGoneError("gone");
  }
}

let state: RouterState;
let api: FakeApi;
let saves: number;
let t: Topics;
const roots: Record<string, string> = {
  "/x/proj/sub": "/x/proj",
  "/x/proj": "/x/proj",
  "/y/proj": "/y/proj",
};
beforeEach(() => {
  spyOn(process.stderr, "write").mockImplementation(() => true);
  state = emptyState();
  api = new FakeApi();
  saves = 0;
  t = new Topics({
    state,
    save: () => saves++,
    api,
    root: (d) => roots[d] ?? d,
  });
});

test("labelOf: the owner label of a thread; none for an unlabelled or unknown one", async () => {
  const { threadId } = await t.assign(1, "/x/proj");
  expect(t.labelOf(threadId)).toBeUndefined();
  await t.setLabel(1, "auth");
  expect(t.labelOf(threadId)).toBe("auth");
  expect(t.labelOf(999)).toBeUndefined();
  expect(t.labelOf(null)).toBeUndefined();
});

test("names by repo root; concurrent same root gets n=1 then n=2", async () => {
  const [a, b] = await Promise.all([
    t.assign(1, "/x/proj/sub"),
    t.assign(2, "/x/proj"),
  ]);
  expect(a.name).toBe("proj");
  expect(b.name).toBe("proj 2");
  expect(api.created).toEqual(["proj", "proj 2"]);
  expect(saves).toBe(2);
});

test("concurrent assigns with a slow create still get distinct topics", async () => {
  let open!: () => void;
  api.createGate = new Promise((r) => {
    open = r;
  });
  const p = [t.assign(1, "/x/proj"), t.assign(2, "/x/proj")];
  await Bun.sleep(10);
  open();
  const [a, b] = await Promise.all(p);
  expect([a.name, b.name]).toEqual(["proj", "proj 2"]);
  expect(a.threadId).not.toBe(b.threadId);
  expect(api.created).toHaveLength(2);
});

test("release then assign again reopens the same thread, no create", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.release(1);
  expect(api.closed).toEqual([a.threadId]);
  expect(state.topics[0]?.open).toBe(false);
  expect(state.topics[0]?.claudePid).toBeUndefined();
  const b = await t.assign(2, "/x/proj");
  expect(b.threadId).toBe(a.threadId);
  expect(api.reopened).toEqual([a.threadId]);
  expect(api.created).toHaveLength(1);
  expect(saves).toBe(3);
});

test("lowest closed n is reopened first", async () => {
  await t.assign(1, "/x/proj");
  await t.assign(2, "/x/proj");
  await t.release(2);
  await t.release(1);
  state.topics.reverse();
  const c = await t.assign(3, "/x/proj");
  expect(c.name).toBe("proj");
});

test("same basename in another root gets the next n; gaps are filled", async () => {
  await t.assign(1, "/x/proj");
  expect((await t.assign(2, "/y/proj")).name).toBe("proj 2");
  state.topics.push({
    root: "/z/proj",
    base: "proj",
    n: 4,
    name: "proj 4",
    threadId: 900,
    open: true,
    claudePid: 9,
  });
  expect((await t.assign(3, "/w/proj")).name).toBe("proj 3");
});

test("same claudePid again returns the same record, no create", async () => {
  const a = await t.assign(1, "/x/proj");
  expect(await t.assign(1, "/x/proj")).toEqual(a);
  expect(api.created).toHaveLength(1);
  expect(api.reopened).toHaveLength(0);
});

test("same claudePid again on a closed record reopens it first", async () => {
  const a = await t.assign(1, "/x/proj");
  const rec = state.topics[0];
  if (!rec) throw new Error("no record");
  rec.open = false;
  expect(await t.assign(1, "/x/proj")).toEqual(a);
  expect(api.reopened).toEqual([a.threadId]);
  expect(api.created).toHaveLength(1);
  expect(rec.open).toBe(true);
});

test("reopen gone: new topic, threadId replaced, same name", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.release(1);
  api.goneReopen = true;
  const b = await t.assign(2, "/x/proj");
  expect(b.name).toBe(a.name);
  expect(b.threadId).not.toBe(a.threadId);
  expect(state.topics).toHaveLength(1);
  expect(state.topics[0]?.threadId).toBe(b.threadId);
  expect(api.created).toEqual(["proj", "proj"]);
});

test("release: gone close still releases; other errors are logged and release too", async () => {
  await t.assign(1, "/x/proj");
  api.closeError = new TopicGoneError("gone");
  await t.release(1);
  expect(state.topics[0]?.open).toBe(false);
  expect(state.topics[0]?.claudePid).toBeUndefined();

  await t.assign(2, "/x/proj");
  api.closeError = new Error("boom");
  const err = spyOn(process.stderr, "write");
  await t.release(2);
  expect(state.topics[0]?.open).toBe(false);
  expect(state.topics[0]?.claudePid).toBeUndefined();
  expect(err.mock.calls.join("")).toContain("topics.close_failed");
});

test("failing create rejects, leaves state unchanged, chain keeps going", async () => {
  api.failCreate = true;
  await expect(t.assign(1, "/x/proj")).rejects.toThrow("create failed");
  expect(state.topics).toHaveLength(0);
  expect(saves).toBe(0);
  api.failCreate = false;
  expect((await t.assign(2, "/x/proj")).name).toBe("proj");
});

test("topicName truncates without losing the suffix or splitting pairs", () => {
  const long = topicName("a".repeat(200), 12);
  expect(long.length).toBe(128);
  expect(long.endsWith(" 12")).toBe(true);
  const emoji = topicName("😀".repeat(100), 10);
  expect(emoji.length).toBeLessThanOrEqual(128);
  expect(emoji.isWellFormed()).toBe(true);
  expect(emoji.endsWith(" 10")).toBe(true);
  expect(topicName("", 1)).toBe("chat");
});

test("closeOrphans closes open topics without a live pid only", async () => {
  await t.assign(1, "/x/proj");
  await t.assign(2, "/x/proj");
  state.topics.push({
    root: "/o",
    base: "o",
    n: 1,
    name: "o",
    threadId: 700,
    open: true,
  });
  const before = saves;
  await t.closeOrphans(new Set([1]));
  expect(api.closed.sort()).toEqual([101, 700]);
  expect(state.topics.map((r) => [r.open, r.claudePid])).toEqual([
    [true, 1],
    [false, undefined],
    [false, undefined],
  ]);
  expect(saves).toBe(before + 2);
});

let tmp: string;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test("projectRoot: repo subdir gives toplevel, non-repo gives the dir", () => {
  tmp = tmpDir("topics-");
  const repo = join(tmp, "repo");
  const sub = join(repo, "a", "b");
  const plain = join(tmp, "plain");
  mkdirSync(sub, { recursive: true });
  mkdirSync(plain);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  Object.assign(process.env, env);
  Bun.spawnSync(["git", "init", "-q", repo], { env });
  expect(realpathSync(projectRoot(sub))).toBe(realpathSync(repo));
  expect(projectRoot(plain)).toBe(plain);
  expect(projectRoot(`${plain}/`)).toBe(plain);
  expect(projectRoot(`${plain}//x/../`)).toBe(plain);
});

test("pid reuse in another project does not inherit the old topic", async () => {
  const a = await t.assign(1, "/x/proj");
  const b = await t.assign(1, "/y/other");
  expect(b.threadId).not.toBe(a.threadId);
  expect(api.closed).toEqual([a.threadId]);
  const old = state.topics.find((r) => r.threadId === a.threadId);
  expect([old?.open, old?.claudePid]).toEqual([false, undefined]);
});

test("a free topic of another root is not claimed", async () => {
  await t.assign(1, "/x/proj");
  await t.release(1);
  const b = await t.assign(2, "/y/other");
  expect(b.name).toBe("other");
  expect(api.reopened).toHaveLength(0);
});

test("release matches only its own pid", async () => {
  await t.assign(1, "/x/proj");
  await t.release(99);
  expect(api.closed).toHaveLength(0);
  expect(state.topics[0]?.claudePid).toBe(1);
  expect(state.topics[0]?.open).toBe(true);
});

test("non-Gone reopen error rejects assign, no create, state unchanged", async () => {
  await t.assign(1, "/x/proj");
  await t.release(1);
  const snap = JSON.stringify(state);
  const n = saves;
  api.reopen = async () => {
    throw new Error("boom");
  };
  await expect(t.assign(2, "/x/proj")).rejects.toThrow("boom");
  expect(api.created).toHaveLength(1);
  expect(JSON.stringify(state)).toBe(snap);
  expect(saves).toBe(n);
});

test("gone recreate uses the stored name", async () => {
  await t.assign(1, "/x/proj");
  await t.assign(2, "/x/proj");
  await t.release(2);
  api.goneReopen = true;
  await t.assign(3, "/x/proj");
  expect(api.created.at(-1)).toBe("proj 2");
});

test("release and closeOrphans wait for close before the next op starts", async () => {
  await t.assign(1, "/x/proj");
  let done!: () => void;
  const gate = new Promise<void>((r) => {
    done = r;
  });
  api.close = async (id) => {
    api.closed.push(id);
    await gate;
  };
  const rel = t.release(1);
  const next = t.assign(2, "/x/proj");
  await Bun.sleep(10);
  expect(api.reopened).toHaveLength(0);
  expect(state.topics[0]?.open).toBe(true);
  done();
  await rel;
  expect((await next).threadId).toBe(100);
  expect(api.reopened).toEqual([100]);
  // closeOrphans awaits too
  let done2!: () => void;
  const gate2 = new Promise<void>((r) => {
    done2 = r;
  });
  api.close = async () => {
    await gate2;
  };
  const co = t.closeOrphans(new Set());
  const after = t.assign(3, "/x/proj");
  await Bun.sleep(10);
  expect(state.topics[0]?.open).toBe(true);
  done2();
  await co;
  await after;
});

test("closeOrphans skips already closed records", async () => {
  await t.assign(1, "/x/proj");
  await t.release(1);
  api.closed.length = 0;
  await t.closeOrphans(new Set());
  expect(api.closed).toHaveLength(0);
});

test("name collision: base 'proj 2' n=1 vs base 'proj' n=2", async () => {
  roots["/a/proj 2"] = "/a/proj 2";
  await t.assign(1, "/a/proj 2");
  await t.assign(2, "/x/proj");
  const c = await t.assign(3, "/y/proj");
  expect(c.name).not.toBe("proj 2");
  const names = state.topics.map((r) => r.name);
  expect(new Set(names).size).toBe(names.length);
});

test("assign validates pid and root", async () => {
  await expect(t.assign(0, "/x/proj")).rejects.toThrow();
  await expect(t.assign(1.5, "/x/proj")).rejects.toThrow();
  await expect(t.assign(1, "relative")).rejects.toThrow();
  await expect(t.assign(1, `/${"a".repeat(4100)}`)).rejects.toThrow();
  expect(state.topics).toHaveLength(0);
});

test("every saved state loads back", async () => {
  tmp = tmpDir("topics-");
  const file = join(tmp, "state.json");
  const real = new Topics({
    state,
    save: () => saveState(file, state),
    api,
    root: (d) => d,
  });
  const long = `/p/${"a".repeat(200)}`;
  const emoji = `/p/${"😀".repeat(100)}`;
  for (let i = 1; i <= 12; i++)
    await real.assign(
      i,
      `/q${i % 2}/${i % 3 ? long : emoji}`.replace(/\/q\d/, "/q"),
    );
  for (let i = 1; i <= 12; i += 2) await real.release(i);
  expect(loadState(file)).toEqual(JSON.parse(JSON.stringify(state)));
  expect(
    state.topics.every((r) => r.base.length <= 128 && r.name.length <= 128),
  ).toBe(true);
}, 20_000);

test("a new thread (reopen gone, recreate) forgets the old stats message id", async () => {
  const a = await t.assign(1, "/x/proj");
  const rec = state.topics[0] as NonNullable<(typeof state.topics)[0]>;
  rec.statsMessageId = 5;
  await t.release(1);
  api.goneReopen = true;
  await t.assign(2, "/x/proj");
  expect(rec.threadId).not.toBe(a.threadId);
  expect(rec.statsMessageId).toBeUndefined();
  rec.statsMessageId = 6;
  await t.recreate(2, rec.threadId);
  expect(rec.statsMessageId).toBeUndefined();
});

test("topicName with and without a label, suffix kept, always within 128", () => {
  expect(topicName("proj", 1, "auth")).toBe("proj · auth");
  expect(topicName("proj", 2, "auth")).toBe("proj 2 · auth");
  expect(topicName("proj", 2)).toBe("proj 2");
  const long = topicName("b".repeat(200), 3, "l".repeat(32));
  expect(long.length).toBe(128);
  expect(long.endsWith(` 3 · ${"l".repeat(32)}`)).toBe(true);
});

test("setLabel renames, persists and keeps rec.name (chat-to-chat name); clearing renames back", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.setLabel(1, "auth");
  expect(api.renamed).toEqual([[a.threadId, "proj · auth"]]);
  expect(state.topics[0]?.label).toBe("auth");
  expect(state.topics[0]?.name).toBe("proj");
  const file = join(tmpDir("topics-"), "state.json");
  saveState(file, state);
  expect(loadState(file).topics[0]?.label).toBe("auth");
  await t.setLabel(1, undefined);
  expect(api.renamed[1]).toEqual([a.threadId, "proj"]);
  expect(state.topics[0]?.label).toBeUndefined();
});

test("a failed rename leaves the label unchanged and throws", async () => {
  await t.assign(1, "/x/proj");
  api.renameError = new Error("nope");
  await expect(t.setLabel(1, "auth")).rejects.toThrow("nope");
  expect(state.topics[0]?.label).toBeUndefined();
});

test("release renames a labelled topic back and clears the label; a failing rename still clears it", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.setLabel(1, "auth");
  await t.release(1);
  expect(api.renamed.at(-1)).toEqual([a.threadId, "proj"]);
  expect(state.topics[0]?.label).toBeUndefined();
  expect(state.topics[0]?.open).toBe(false);
  await t.assign(2, "/x/proj");
  await t.setLabel(2, "again");
  api.renameError = new Error("x");
  await t.release(2);
  expect(state.topics[0]?.label).toBeUndefined();
  expect(api.closed).toHaveLength(2);
});

test("a failed rename back is redone when the topic is reopened for a new chat", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.setLabel(1, "auth");
  api.renameError = new Error("5xx");
  await t.release(1);
  expect(state.topics[0]?.titleStale).toBe(true);
  api.renameError = undefined;
  api.renamed.length = 0;
  await t.assign(2, "/x/proj");
  expect(api.renamed).toEqual([[a.threadId, "proj"]]);
  expect(state.topics[0]?.titleStale).toBeUndefined();
});

test("setLabel stores the label before the rename and rolls back on failure", async () => {
  await t.assign(1, "/x/proj");
  await t.setLabel(1, "one");
  api.renameError = new Error("x");
  await expect(t.setLabel(1, "two")).rejects.toThrow();
  expect(state.topics[0]?.label).toBe("one");
});

test("recreate and a gone reopen keep the label title; rename back on a gone topic is quiet", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.setLabel(1, "auth");
  await t.recreate(1, a.threadId);
  expect(api.created.at(-1)).toBe("proj · auth");
  api.renameError = new TopicGoneError("gone");
  await t.release(1);
  expect(state.topics[0]?.titleStale).toBeUndefined();
  expect(state.topics[0]?.label).toBeUndefined();
});

test("closeOrphans renames a labelled record back", async () => {
  const a = await t.assign(1, "/x/proj");
  await t.setLabel(1, "auth");
  await t.closeOrphans(new Set());
  expect(api.renamed.at(-1)).toEqual([a.threadId, "proj"]);
  expect(state.topics[0]?.label).toBeUndefined();
});
