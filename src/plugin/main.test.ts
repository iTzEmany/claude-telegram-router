// End to end: the real plugin process (stdio MCP) against a real router on the fake Bot API.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { startRouter } from "../router/router.ts";
import { createFakeTelegram } from "../test/fake-telegram.ts";
import { GROUP, USER, waitFor } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";

setDefaultTimeout(20_000);

const ROOT = resolve(import.meta.dir, "../..");
const Channel = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({
    content: z.string(),
    meta: z.record(z.string(), z.string()),
  }),
});
type Note = z.infer<typeof Channel>["params"];

type Rig = ReturnType<typeof rig>;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function rig() {
  // short dir: the socket path must stay under 108 bytes
  const dir = tmpDir("tgp-");
  chmodSync(dir, 0o700);
  const project = join(dir, "proj");
  mkdirSync(project);
  const tg = createFakeTelegram({ chatId: GROUP });
  const notes: Note[] = [];
  const client = new Client({ name: "test", version: "0" });
  client.setNotificationHandler(Channel, (n) => void notes.push(n.params));
  const transport = new StdioClientTransport({
    command: "bun",
    args: [join(ROOT, "src/plugin/main.ts")],
    cwd: ROOT,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? dir,
      XDG_RUNTIME_DIR: dir,
      CLAUDE_PID: "4242",
      CLAUDE_PROJECT_DIR: project,
      TGROUTER_RETRY_MS: "200",
    },
  });
  let router: { stop(): Promise<void> } | undefined;
  const stderr: string[] = [];
  const r = {
    dir,
    stderr,
    tg,
    notes,
    client,
    transport,
    startRouter: async () => {
      router = await startRouter({
        stateDir: join(dir, "state"),
        socketPath: join(dir, "telegram-router.sock"),
        token: tg.token,
        config: { groupChatId: GROUP, allowRawInput: true },
        allowFrom: [String(USER)],
        client: tg.clientOptions,
        botInfo: tg.botInfo,
        perMinute: 1000,
        isAlive: () => true,
        pollBackoffMs: () => 5,
      });
    },
  };
  mkdirSync(join(dir, "state"));
  transport.stderr?.on("data", (d: Buffer) => stderr.push(d.toString()));
  cleanups.push(async () => {
    await client.close().catch(() => {});
    await router?.stop();
    tg.stop();
    const pid = transport.pid;
    if (pid)
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return r;
}

const notice = (r: Rig) =>
  r.notes.find((n) => n.meta.router_notice === "connected");

test("router down, then up: error fast, then notice, inbound and reply in the topic", async () => {
  const r = rig();
  await r.client.connect(r.transport);
  const t0 = Date.now();
  const down = await r.client.callTool({
    name: "reply",
    arguments: { chat_id: String(GROUP), text: "x" },
  });
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(down.isError).toBe(true);
  expect(JSON.stringify(down.content)).toContain("router not running");

  await r.startRouter();
  await waitFor(() => !!notice(r), 10_000, "connected notice");
  const name =
    notice(r)?.content.replace("Telegram collegato · argomento ", "") ?? "";
  const [threadId] = [...r.tg.topics].find(([, t]) => t.name === name) ?? [];
  expect(threadId).toBeDefined();

  r.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "ciao" });
  await waitFor(
    () => r.notes.some((n) => n.content === "ciao"),
    5000,
    "inbound",
  );
  const inbound = r.notes.find((n) => n.content === "ciao");
  expect(inbound?.meta.chat_id).toBe(String(GROUP));
  expect(inbound?.meta.message_id).toBeDefined();

  const ok = await r.client.callTool({
    name: "reply",
    arguments: { chat_id: String(GROUP), text: "pong" },
  });
  expect(ok.isError).toBeFalsy();
  const sent = r.tg.callsOf("sendMessage").find((p) => p.text === "pong");
  expect(sent?.message_thread_id).toBe(threadId);
});

test("router already up before the plugin: no connected notice (D-45)", async () => {
  const r = rig();
  await r.startRouter();
  await r.client.connect(r.transport);
  await waitFor(() => r.tg.topics.size > 0, 10_000, "topic");
  // a reply working proves the client is connected; the notice would have been sent before it
  const ok = await r.client.callTool({
    name: "reply",
    arguments: { chat_id: String(GROUP), text: "up" },
  });
  expect(ok.isError).toBeFalsy();
  expect(notice(r)).toBeUndefined();
});

test("closing the plugin's stdin: router sees bye and closes the topic", async () => {
  const r = rig();
  await r.startRouter();
  await r.client.connect(r.transport);
  await waitFor(() => r.tg.topics.size > 0, 10_000, "topic");
  await r.client.close();
  await waitFor(
    () => r.tg.callsOf("closeForumTopic").length > 0,
    10_000,
    "closeForumTopic",
  );
});

test("SIGTERM: router sees bye, process exits, stderr never carries message text", async () => {
  const r = rig();
  await r.startRouter();
  await r.client.connect(r.transport);
  await waitFor(() => r.tg.topics.size > 0, 10_000, "topic");
  const [threadId] = [...r.tg.topics][0] ?? [];
  r.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "SECRETMARK1" });
  await waitFor(
    () => r.notes.some((n) => n.content === "SECRETMARK1"),
    5000,
    "inbound",
  );
  await r.client.callTool({
    name: "reply",
    arguments: { chat_id: String(GROUP), text: "SECRETMARK2" },
  });
  const pid = r.transport.pid as number;
  process.kill(pid, "SIGTERM");
  await waitFor(
    () => r.tg.callsOf("closeForumTopic").length > 0,
    10_000,
    "closeForumTopic",
  );
  await waitFor(
    () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    },
    5000,
    "exit",
  );
  expect(r.stderr.join("")).not.toContain("SECRETMARK");
});

test("hung router (welcomes, never answers tools): reply errors within 2.5 s", async () => {
  const r = rig();
  const srv = Bun.listen({
    unix: join(r.dir, "telegram-router.sock"),
    socket: {
      open(k) {
        k.write(
          `${JSON.stringify({ type: "welcome", topicName: "t", threadId: 7, chatId: "-100" })}\n`,
        );
      },
      data() {},
    },
  });
  cleanups.push(() => srv.stop(true));
  await r.client.connect(r.transport);
  // first call may race the welcome: retry until the plugin is connected, then time the hung call
  let t0 = Date.now();
  let res = await r.client.callTool({
    name: "reply",
    arguments: { chat_id: "1", text: "x" },
  });
  while (
    JSON.stringify(res.content).includes("connecting") ||
    JSON.stringify(res.content).includes("not running")
  ) {
    await Bun.sleep(20);
    t0 = Date.now();
    res = await r.client.callTool({
      name: "reply",
      arguments: { chat_id: "1", text: "x" },
    });
  }
  expect(Date.now() - t0).toBeLessThan(2500);
  expect(res.isError).toBe(true);
});
