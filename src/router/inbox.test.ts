import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  createFakeTelegram,
  type FakeTelegram,
} from "../test/fake-telegram.ts";
import { tmpDir } from "../test/setup.ts";
import { createBot } from "./bot.ts";
import {
  cleanInbox,
  createDownloader,
  emptyInbox,
  inboxStats,
  inProgress,
  trimInbox,
} from "./inbox.ts";
import { addSecret, resetSecrets } from "./log.ts";

let tg: FakeTelegram;
let dir: string;
let fetches: number;
const countingFetch = (async (...a: Parameters<FakeTelegram["fetch"]>) => {
  fetches++;
  return tg.fetch(...a);
}) as typeof fetch;

beforeEach(() => {
  spyOn(process.stderr, "write").mockImplementation(() => true);
  tg = createFakeTelegram();
  addSecret(tg.token);
  dir = tmpDir("inbox-");
  fetches = 0;
});
afterEach(() => {
  tg.stop();
  resetSecrets();
  rmSync(dir, { recursive: true, force: true });
});

const make = (maxBytes?: number) => {
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  return createDownloader({
    api: bot.api,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    fetch: countingFetch,
    maxBytes,
  });
};

test("writes 0600 into a 0700 inbox with a sanitized name", async () => {
  tg.addFile("f/../1", "photos/file_1.j!pg", new Uint8Array([1, 2, 3]));
  const path = await make().download("f/../1");
  expect(statSync(join(dir, "inbox")).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(basename(path)).toMatch(/^\d+-u-f1[A-Za-z0-9_-]*\.jpg$/);
});

test("too large: error, no file", async () => {
  tg.addFile("big", "docs/b.bin", new Uint8Array(100));
  await expect(make(50).download("big")).rejects.toThrow("file too large");
  expect(
    existsSync(join(dir, "inbox")) ? readdirSync(join(dir, "inbox")) : [],
  ).toEqual([]);
  expect(fetches).toBe(0);
});

test("HTTP 404: error without token or URL", async () => {
  tg.addFile("gone", "docs/a.bin", new Uint8Array(1));
  const d = createDownloader({
    api: createBot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo })
      .api,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    fetch: (async () => new Response("no", { status: 404 })) as never,
  });
  const err = await d.download("gone").catch((e: Error) => e);
  expect((err as Error).message).toBe("download failed: HTTP 404");
});

test("a throwing fetch never leaks the URL or token", async () => {
  tg.addFile("x", "docs/a.bin", new Uint8Array(1));
  const d = createDownloader({
    api: createBot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo })
      .api,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    fetch: (async (u: string) => {
      throw new Error(`boom ${u}`);
    }) as never,
  });
  const err = (await d.download("x").catch((e: Error) => e)) as Error;
  expect(err.message).not.toContain(tg.token);
  expect(err.message).not.toContain("api.telegram.org");
});

test("concurrent same fileId: one fetch; later call served from cache", async () => {
  tg.addFile("one", "docs/a.pdf", new Uint8Array([9]));
  const d = make();
  const [a, b] = await Promise.all([d.download("one"), d.download("one")]);
  expect(a).toBe(b);
  expect(fetches).toBe(1);
  expect(await d.download("one")).toBe(a);
  expect(fetches).toBe(1);
});

test("fetch timeout: download failed: timeout", async () => {
  tg.addFile("slow", "docs/a.bin", new Uint8Array(1));
  const d = createDownloader({
    api: createBot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo })
      .api,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    timeoutMs: 20,
    fetch: ((_u: string, init: RequestInit) =>
      new Promise((_, rej) =>
        init.signal?.addEventListener("abort", () => rej(init.signal?.reason)),
      )) as never,
  });
  await expect(d.download("slow")).rejects.toThrow("download failed: timeout");
});

test("getFile 400 surfaces its description, not 'network error'", async () => {
  tg.failNext("getFile", {
    error_code: 400,
    description: "Bad Request: file is too big",
  });
  await expect(make().download("any")).rejects.toThrow(
    "download failed: Bad Request: file is too big",
  );
});

test("naming fallbacks: no extension -> bin, empty unique id -> dl", async () => {
  tg.addFile("n", "noext", new Uint8Array(1));
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const d = createDownloader({
    api: {
      getFile: async () => ({ file_path: "noext", file_unique_id: "" }),
    } as never,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    fetch: (async () => new Response("x")) as never,
  });
  void bot;
  expect(basename(await d.download("n"))).toMatch(/^\d+-dl\.bin$/);
});

const stub = (
  getFile: (id: string) => unknown,
  body: () => Response = () => new Response("x"),
  maxBytes?: number,
) =>
  createDownloader({
    api: { getFile: async (id: string) => getFile(id) } as never,
    token: tg.token,
    inboxDir: join(dir, "inbox"),
    fetch: (async () => {
      fetches++;
      return body();
    }) as never,
    maxBytes,
  });

test("a failed download is not cached: the retry fetches again", async () => {
  let ok = false;
  const d = stub(
    () => ({ file_path: "a.bin", file_unique_id: "u" }),
    () => (ok ? new Response("x") : new Response("no", { status: 500 })),
  );
  await expect(d.download("f")).rejects.toThrow("HTTP 500");
  ok = true;
  expect(existsSync(await d.download("f"))).toBe(true);
  expect(fetches).toBe(2);
});

test("size limits: no file_size but oversized body refused; file_size boundary", async () => {
  const noSize = stub(
    () => ({ file_path: "a.bin" }),
    () => new Response("x".repeat(11)),
    10,
  );
  await expect(noSize.download("f")).rejects.toThrow("file too large");
  const at = stub(() => ({ file_path: "a.bin", file_size: 10 }), undefined, 10);
  expect(existsSync(await at.download("f"))).toBe(true);
  const over = stub(
    () => ({ file_path: "a.bin", file_size: 11 }),
    undefined,
    10,
  );
  await expect(over.download("g")).rejects.toThrow("file too large");
});

test("a pre-existing 0755 inbox is tightened to 0700", async () => {
  mkdirSync(join(dir, "inbox"));
  chmodSync(join(dir, "inbox"), 0o755);
  await stub(() => ({ file_path: "a.bin", file_unique_id: "u" })).download("f");
  expect(statSync(join(dir, "inbox")).mode & 0o777).toBe(0o700);
});

test("an extension with path parts cannot escape the inbox", async () => {
  const d = stub(() => ({ file_path: "x.a/../../b", file_unique_id: "u" }));
  const p = await d.download("f");
  expect(join(dir, "inbox")).toBe(join(p, ".."));
  expect(basename(p)).toMatch(/^\d+-u\.b$/);
});

test("the completed-path cache is bounded at 500 entries, oldest evicted", async () => {
  const d = stub((id) => ({ file_path: "a.bin", file_unique_id: id }));
  for (let i = 0; i <= 500; i++) await d.download(`f${i}`);
  expect(fetches).toBe(501);
  await d.download("f1"); // still cached
  expect(fetches).toBe(501);
  await d.download("f0"); // evicted
  expect(fetches).toBe(502);
});

test("cleanInbox: 8-day file deleted, 6-day kept, symlink and subdir untouched, missing dir ok", () => {
  const now = Date.now();
  const age = (p: string, days: number) =>
    utimesSync(
      p,
      new Date(now - days * 86_400_000),
      new Date(now - days * 86_400_000),
    );
  const inbox = join(dir, "inbox-c");
  mkdirSync(join(inbox, "sub"), { recursive: true });
  const outside = join(dir, "outside.txt");
  for (const [p, d] of [
    [join(inbox, "old.bin"), 8],
    [join(inbox, "new.bin"), 6],
    [join(inbox, "sub", "deep.bin"), 30],
    [outside, 30],
  ] as const) {
    writeFileSync(p, "x");
    age(p, d);
  }
  symlinkSync(outside, join(inbox, "link"));
  expect(cleanInbox(inbox, now)).toBe(1);
  expect(readdirSync(inbox).sort()).toEqual(["link", "new.bin", "sub"]);
  expect(existsSync(outside)).toBe(true);
  expect(existsSync(join(inbox, "sub", "deep.bin"))).toBe(true);
  expect(cleanInbox(join(dir, "nope"), now)).toBe(0);
});

test("cleanInbox: a symlinked inbox root is not followed", () => {
  const real = join(dir, "real");
  mkdirSync(real);
  const f = join(real, "old.bin");
  writeFileSync(f, "x");
  utimesSync(f, new Date(0), new Date(0));
  const link = join(dir, "inbox-link");
  symlinkSync(real, link);
  expect(cleanInbox(link)).toBe(0);
  expect(existsSync(f)).toBe(true);
});

test("a cached path deleted by the cleanup is downloaded again", async () => {
  tg.addFile("c1", "photos/file_1.jpg", new Uint8Array([1, 2, 3]));
  const d = make();
  const p = await d.download("c1");
  rmSync(p);
  const q = await d.download("c1");
  expect(existsSync(q)).toBe(true);
  expect(fetches).toBe(2);
});

// R-114/R-115: cap, stats, empty.
const put = (d: string, name: string, bytes: number, ageS = 0) => {
  const p = join(d, name);
  writeFileSync(p, Buffer.alloc(bytes));
  const t = new Date(Date.now() - ageS * 1000);
  utimesSync(p, t, t);
  return p;
};

test("trimInbox deletes oldest first until under the cap; stats count regular files only", () => {
  const d = join(dir, "i2");
  mkdirSync(d);
  put(d, "old", 100, 300);
  put(d, "mid", 100, 200);
  put(d, "new", 100, 100);
  mkdirSync(join(d, "sub"));
  put(join(d, "sub"), "x", 500);
  expect(inboxStats(d)).toMatchObject({ files: 3, bytes: 300 });
  expect(trimInbox(d, 150)).toEqual({ files: 2, bytes: 200 });
  expect(readdirSync(d).sort()).toEqual(["new", "sub"]);
  expect(existsSync(join(d, "sub", "x"))).toBe(true);
});

test("trim and empty leave a symlink and its outside target alone", () => {
  const d = join(dir, "i3");
  mkdirSync(d);
  const outside = put(dir, "outside", 1000);
  symlinkSync(outside, join(d, "link"));
  put(d, "f", 50);
  expect(emptyInbox(d)).toEqual({ files: 1, bytes: 50 });
  expect(trimInbox(d, 0).files).toBe(0);
  expect(existsSync(join(d, "link"))).toBe(true);
  expect(statSync(outside).size).toBe(1000);
});

test("a file in progress survives trim and empty", () => {
  const d = join(dir, "i4");
  mkdirSync(d);
  const busy = put(d, "busy", 100, 500);
  put(d, "other", 100, 300);
  inProgress.add(busy);
  try {
    expect(trimInbox(d, 0).files).toBe(1);
    put(d, "more", 10);
    expect(emptyInbox(d).files).toBe(1);
    expect(readdirSync(d)).toEqual(["busy"]);
  } finally {
    inProgress.delete(busy);
  }
});

test("cleanInbox: 7-day rule unchanged, then the cap applies", () => {
  const d = join(dir, "i5");
  mkdirSync(d);
  put(d, "ancient", 10, 8 * 86400);
  put(d, "a", 6 * 1024 * 1024, 400);
  put(d, "b", 6 * 1024 * 1024, 300);
  expect(cleanInbox(d, Date.now(), 10)).toBe(2); // ancient by age, a by the 10 MB cap
  expect(readdirSync(d)).toEqual(["b"]);
});

test("a completed download trims the inbox to the cap", async () => {
  const inbox = join(dir, "inbox");
  mkdirSync(inbox);
  put(inbox, "oldfile", 20 * 1024 * 1024, 1000);
  tg.addFile("t1", "photos/t1.jpg", new Uint8Array([1, 2, 3]));
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const path = await createDownloader({
    api: bot.api,
    token: tg.token,
    inboxDir: inbox,
    fetch: countingFetch,
    inboxMaxMB: 10,
  }).download("t1");
  expect(readdirSync(inbox)).toEqual([basename(path)]);
});

test("a download bigger than the cap survives its own trim", async () => {
  const inbox = join(dir, "inbox");
  mkdirSync(inbox);
  tg.addFile("big", "documents/big.bin", new Uint8Array(11 * 1024 * 1024));
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const path = await createDownloader({
    api: bot.api,
    token: tg.token,
    inboxDir: inbox,
    fetch: countingFetch,
    inboxMaxMB: 10,
  }).download("big");
  expect(existsSync(path)).toBe(true);
});

test("young files are kept while an older one is trimmed; future mtime sorts as now", () => {
  const d = join(dir, "i6");
  mkdirSync(d);
  put(d, "old", 100, 600);
  const young = put(d, "voice", 100, 5);
  expect(trimInbox(d, 0)).toEqual({ files: 1, bytes: 100 });
  expect(existsSync(young)).toBe(true);
  // a future mtime counts as now: kept as young until the clock passes it
  const fut = put(d, "fut", 100, -3600);
  put(d, "mid", 100, 1000);
  expect(trimInbox(d, 0).files).toBe(1); // mid only
  expect(existsSync(fut)).toBe(true);
  expect(trimInbox(d, 0, Date.now() + 7_200_000).files).toBe(2); // clock passed: voice and fut go
});

test("inbox exactly at the cap is not trimmed", () => {
  const d = join(dir, "i7");
  mkdirSync(d);
  put(d, "a", 100, 600);
  put(d, "b", 100, 700);
  expect(trimInbox(d, 200).files).toBe(0);
});

test("stats report the oldest mtime; hard-linked files count 0 bytes and are not trimmed", () => {
  const d = join(dir, "i8");
  mkdirSync(d);
  const a = put(d, "a", 100, 600);
  linkSync(a, join(d, "a2"));
  put(d, "b", 50, 700);
  const s = inboxStats(d);
  expect(s.bytes).toBe(50);
  expect(Math.abs((s.oldestMs ?? 0) - (Date.now() - 700_000))).toBeLessThan(
    5000,
  );
  expect(trimInbox(d, 0)).toEqual({ files: 1, bytes: 50 });
  expect(readdirSync(d).sort()).toEqual(["a", "a2"]);
});

test("a symlinked inbox dir is not followed by stats, trim or empty", () => {
  const real = join(dir, "real");
  mkdirSync(real);
  put(real, "f", 100, 600);
  const link = join(dir, "lnk");
  symlinkSync(real, link);
  expect(inboxStats(link)).toMatchObject({ files: 0, bytes: 0 });
  expect(trimInbox(link, 0).files).toBe(0);
  expect(emptyInbox(link).files).toBe(0);
  expect(existsSync(join(real, "f"))).toBe(true);
});

test("apiRoot: the file URL uses it", async () => {
  tg.addFile("r1", "docs/r.txt", new Uint8Array([1]));
  const urls: string[] = [];
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  const d = createDownloader({
    api: bot.api,
    token: tg.token,
    apiRoot: "http://127.0.0.1:9",
    inboxDir: join(dir, "inbox"),
    fetch: (async (u: string) => {
      urls.push(u);
      return new Response(new Uint8Array([1]));
    }) as never,
  });
  await d.download("r1");
  expect(urls).toEqual([`http://127.0.0.1:9/file/bot${tg.token}/docs/r.txt`]);
});
