import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { GROUP, startHarness, USER, waitFor } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { isOwnerInGroup } from "./gate.ts";
import { startSocketServer } from "./socket.ts";

const handlers = { onMessage() {}, onClose() {} };
let dir: string;
let oldUmask: number;
beforeEach(() => {
  dir = tmpDir("tgr-sec-");
  chmodSync(dir, 0o700);
  oldUmask = process.umask(0o022);
});
afterEach(() => {
  process.umask(oldUmask);
  rmSync(dir, { recursive: true, force: true });
});

test("socket is 0600 even with umask 022, umask restored after start", async () => {
  const s = await startSocketServer(join(dir, "r.sock"), handlers);
  try {
    expect(statSync(s.path).mode & 0o777).toBe(0o600);
    expect(process.umask(0o022)).toBe(0o022);
  } finally {
    await s.stop();
  }
});

test("umask restored when Bun.listen itself throws", async () => {
  // passes every check, then bind fails: sun_path is limited to ~108 bytes
  await expect(
    startSocketServer(join(dir, "x".repeat(150)), handlers),
  ).rejects.toThrow();
  expect(process.umask(0o022)).toBe(0o022);
});

test("no TCP listening code under src/ (non-test files)", () => {
  const files = (readdirSync("src", { recursive: true }) as string[]).filter(
    // src/test/ holds test-only helpers (the fake Bot API server listens on 127.0.0.1); product code never imports them
    (f) =>
      f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test/"),
  );
  expect(files.length).toBeGreaterThan(3);
  const bad = /Bun\.serve|\bhostname\s*:|listen\([^)]*\bport\s*:/;
  for (const f of files) {
    const src = readFileSync(join("src", f), "utf8");
    expect([f, bad.test(src)]).toEqual([f, false]);
  }
});

test("product code never imports src/test/", () => {
  const files = (readdirSync("src", { recursive: true }) as string[]).filter(
    (f) =>
      f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.startsWith("test/"),
  );
  for (const f of files) {
    const src = readFileSync(join("src", f), "utf8");
    expect([f, /from\s+["'][./]*\/test\//.test(src)]).toEqual([f, false]);
  }
});

test("startRouter's socket is 0600", async () => {
  const h = await startHarness();
  try {
    expect(statSync(h.socketPath).mode & 0o777).toBe(0o600);
  } finally {
    await h.stop();
  }
});

test("token and message text never reach the logs", async () => {
  const phraseIn = "PHRASE-INBOUND-7731";
  const phraseOut = "PHRASE-OUTBOUND-4419";
  const captured: string[] = [];
  const realWrite = process.stderr.write;
  let h: Awaited<ReturnType<typeof startHarness>> | undefined;
  let boom = true;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    captured.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const results: string[] = [];
  let token = "";
  try {
    h = await startHarness({
      // one transport failure whose message carries the full bot URL, as undici/fetch errors do
      wrapFetch: (inner) =>
        (async (i, init) => {
          const url =
            typeof i === "string" ? i : i instanceof URL ? i.href : i.url;
          if (boom && url.endsWith("/sendMessage")) {
            boom = false;
            throw new Error(`request to ${url} failed, reason: socket hang up`);
          }
          return inner(i, init);
        }) as typeof fetch,
    });
    token = h.tg.token;
    const { c, threadId } = await h.join(1001, h.project("proj"));
    const call = async (id: string, text: string) => {
      c.send({
        type: "tool",
        id,
        name: "reply",
        args: { chat_id: String(GROUP), text },
      });
      await waitFor(
        () => c.msgs.some((m) => m.type === "result" && m.id === id),
        2000,
        id,
      );
      const r = c.msgs.find((m) => m.type === "result" && m.id === id);
      results.push(JSON.stringify(r));
    };
    await call("t1", phraseOut); // transport error with the URL: the outbox retries it (logged, redacted)
    h.tg.failNext("sendMessage", {
      error_code: 400,
      description: `Bad Request: chat not found bot${token}`,
    });
    await call("t2", phraseOut); // API 400: rejected, not retried
    await call("t3", phraseOut); // success
    h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: phraseIn });
    await c.next("inbound");
    await h.router.stop();
  } finally {
    process.stderr.write = realWrite;
    await h?.stop();
  }
  const secret = token.split(":")[1] as string;
  const logs = captured.join("");
  expect(logs).toContain("outbox.retry"); // the capture works and errors were logged
  expect(logs).toContain("outbox.rejected");
  for (const needle of [
    token,
    secret,
    encodeURIComponent(token),
    phraseIn,
    phraseOut,
  ]) {
    expect([needle.slice(0, 12), logs.includes(needle)]).toEqual([
      needle.slice(0, 12),
      false,
    ]);
    expect(results.join("").includes(needle)).toBe(false);
  }
  expect(results.filter((r) => r.includes('"ok":false')).length).toBe(1);
});

test("only the router imports grammy or router/config (R-01)", () => {
  const files = (readdirSync("src", { recursive: true }) as string[]).filter(
    (f) =>
      f.endsWith(".ts") && !f.startsWith("router/") && !f.startsWith("test/"),
  );
  expect(files.length).toBeGreaterThan(3);
  const bad =
    /from\s+["'](grammy|@grammyjs)|import\(["'](grammy|@grammyjs)|router\/config/;
  for (const f of files) {
    const src = readFileSync(join("src", f), "utf8");
    expect([f, bad.test(src)]).toEqual([f, false]);
  }
});

test("isOwnerInGroup: only the owner in the configured group", () => {
  const o = { groupChatId: GROUP, allowFrom: new Set([String(USER)]) };
  expect(isOwnerInGroup(GROUP, USER, o)).toBe(true);
  expect(isOwnerInGroup(555, USER, o)).toBe(false);
  expect(isOwnerInGroup(GROUP, 7, o)).toBe(false);
  expect(isOwnerInGroup(GROUP, undefined, o)).toBe(false);
  expect(isOwnerInGroup(undefined, USER, o)).toBe(false);
});
