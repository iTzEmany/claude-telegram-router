import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openQuestion } from "../test/native-ask.ts";
import {
  countPolls,
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import * as callbacksMod from "./callbacks.ts";
import * as controlMod from "./control.ts";
import * as formsMod from "./forms.ts";
import { HELP_TEXT, INACTIVE_TEXT } from "./inbound.ts";
import * as mirrorMod from "./mirror.ts";
import * as outboxMod from "./outbox.ts";
import * as pcMod from "./pc.ts";
import * as permwatchMod from "./permwatch.ts";
import * as presenceMod from "./presence.ts";
import * as quietMod from "./quiet.ts";
import { Registry } from "./registry.ts";
import * as ringMod from "./ring.ts";
import { startRouter } from "./router.ts";
import * as statsMod from "./stats.ts";
import * as statusMod from "./status.ts";
import * as stuckMod from "./stuck.ts";
import * as wireBotMod from "./wire-bot.ts";

let h: Harness;
afterEach(async () => {
  await h?.stop();
});
const closed = (thread: number) => h.tg.topics.get(thread)?.open === false;
const texts = () => h.tg.callsOf("sendMessage").map((p) => p.text);

test("one getUpdates loop, none after stop()", async () => {
  const polls = countPolls();
  h = await startHarness({ wrapFetch: polls.wrap });
  await waitFor(() => polls.count() > 0, 2000, "first poll");
  expect(polls.maxInFlight()).toBe(1);
  await h.router.stop();
  const n = polls.count();
  h.tg.message({ chatId: GROUP, fromId: USER, threadId: 1, text: "late" });
  await new Promise((r) => setTimeout(r, 50));
  expect(polls.count()).toBe(n);
});

test("setMyCommands once at start, scoped to the group, with the 25 commands (/risorse added in Phase 28)", async () => {
  h = await startHarness();
  await waitFor(() => h.tg.callsOf("setMyCommands").length === 1);
  const p = h.tg.callsOf("setMyCommands")[0] as Record<string, unknown>;
  expect(JSON.stringify(p.scope)).toBe(
    JSON.stringify({ type: "chat", chat_id: GROUP }),
  );
  expect(
    (p.commands as { command: string }[]).map(
      (c: { command: string }) => c.command,
    ),
  ).toEqual([
    "pilot",
    "kickoff",
    "refactor",
    "ideas",
    "stop",
    "annulla",
    "domande",
    "mute",
    "silenzio",
    "riepilogo",
    "sessions",
    "terminale",
    "schermo",
    "pc",
    "modello",
    "effort",
    "compatta",
    "file",
    "diff",
    "export",
    "nome",
    "costi",
    "riavvia",
    "inbox",
    "risorse",
    "help",
  ]);
});

test("a failing setMyCommands is not fatal", async () => {
  h = await startHarness({
    setup: (tg) =>
      tg.failNext("setMyCommands", { error_code: 400, description: "nope" }),
  });
  await waitFor(() => h.tg.callsOf("setMyCommands").length === 1);
  const { threadId } = await h.join(1001, h.project("p"));
  expect(threadId).toBeGreaterThan(0);
});

test("welcome names the project topic, a second chat in the same root gets ' 2'", async () => {
  h = await startHarness();
  const root = h.project("proj");
  const a = await h.join(1001, root);
  const b = await h.join(1002, root);
  const c = await h.join(1003, h.project("other"));
  expect([a.name, b.name, c.name]).toEqual(["proj", "proj 2", "other"]);
  expect(new Set([a.threadId, b.threadId, c.threadId]).size).toBe(3);
  const w = await a.c.next("welcome");
  expect(w.chatId).toBe(String(GROUP));
});

test("bye closes the topic; a new hello on the same root reopens it, no second create", async () => {
  h = await startHarness();
  const root = h.project("proj");
  const a = await h.join(1001, root);
  a.c.send({ type: "bye" });
  await waitFor(() => closed(a.threadId), 2000, "close");
  const b = await h.join(1002, root);
  expect(b.threadId).toBe(a.threadId);
  expect(h.tg.topics.get(a.threadId)?.open).toBe(true);
  expect(h.tg.callsOf("createForumTopic").length).toBe(1);
  expect(h.tg.callsOf("reopenForumTopic").length).toBe(1);
});

test("disconnect without bye closes the topic only after graceMs", async () => {
  h = await startHarness({ router: { graceMs: 150 } });
  const a = await h.join(1001, h.project("proj"));
  const t0 = Date.now();
  a.c.close();
  await waitFor(() => h.clients[0]?.closed === true);
  expect(closed(a.threadId)).toBe(false);
  await waitFor(() => closed(a.threadId), 2000, "grace close");
  expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
});

test("router restart: the same pid re-hellos into the same thread, no new topic", async () => {
  h = await startHarness();
  const root = h.project("proj");
  const a = await h.join(1001, root);
  await h.restart();
  const b = await h.join(1001, root);
  expect(b.threadId).toBe(a.threadId);
  expect(b.name).toBe("proj");
  expect(h.tg.callsOf("createForumTopic").length).toBe(1);
  expect(closed(a.threadId)).toBe(false);
});

test("restart closes topics whose chat pid is dead", async () => {
  h = await startHarness();
  const a = await h.join(1001, h.project("proj"));
  await h.restart({ isAlive: () => false });
  await waitFor(() => closed(a.threadId), 2000, "orphan close");
});

test("inactive notice for a topic without a live session, General help; once each", async () => {
  h = await startHarness({ router: { graceMs: 60_000 } });
  const a = await h.join(1001, h.project("proj"));
  a.c.close(); // session in grace: no conn
  await waitFor(() => h.clients[0]?.closed === true);
  h.tg.message({
    chatId: GROUP,
    fromId: USER,
    threadId: a.threadId,
    text: "hello?",
  });
  await waitFor(() => texts().includes(INACTIVE_TEXT), 2000, "inactive notice");
  h.tg.message({ chatId: GROUP, fromId: USER, text: "anyone" });
  await waitFor(() => texts().includes(HELP_TEXT), 2000, "help");
  expect(texts().filter((t) => t === INACTIVE_TEXT).length).toBe(1);
  expect(texts().filter((t) => t === HELP_TEXT).length).toBe(1);
  const inactive = h.tg
    .callsOf("sendMessage")
    .find((p) => p.text === INACTIVE_TEXT);
  expect(inactive?.message_thread_id).toBe(a.threadId);
  const help = h.tg.callsOf("sendMessage").find((p) => p.text === HELP_TEXT);
  expect(help?.message_thread_id).toBeUndefined();
});

test("an ended chat's topic: the notice is delivered there; a vanished topic drops it with one log, nowhere else (outbox spec 5)", async () => {
  const w = spyOn(process.stderr, "write").mockImplementation(() => true);
  h = await startHarness();
  const a = await h.join(1001, h.project("a"));
  const b = await h.join(1002, h.project("b"));
  a.c.send({ type: "bye" });
  await waitFor(() => closed(a.threadId), 2000, "close");
  h.tg.message({
    chatId: GROUP,
    fromId: USER,
    threadId: a.threadId,
    text: "x",
  });
  await waitFor(() => texts().includes(INACTIVE_TEXT), 2000, "notice");
  expect(
    h.tg.callsOf("sendMessage").find((p) => p.text === INACTIVE_TEXT)
      ?.message_thread_id,
  ).toBe(a.threadId);
  // the topic is deleted in Telegram: the next notice (past the 60 s limit, so another thread) is dropped
  h.tg.topics.delete(b.threadId);
  b.c.send({ type: "bye" });
  await waitFor(
    () => h.tg.callsOf("closeForumTopic").length === 2,
    2000,
    "b close",
  );
  const creates = h.tg.callsOf("createForumTopic").length;
  h.tg.message({
    chatId: GROUP,
    fromId: USER,
    threadId: b.threadId,
    text: "y",
  });
  const gone = () =>
    w.mock.calls.filter((c) => String(c[0]).startsWith("outbox.topic_gone"));
  await waitFor(() => gone().length === 1, 2000, "topic_gone log");
  const notices = h.tg
    .callsOf("sendMessage")
    .filter((p) => p.text === INACTIVE_TEXT);
  expect(notices.map((p) => p.message_thread_id)).toEqual([
    a.threadId,
    b.threadId, // the failed attempt; never General or another topic
  ]);
  expect(h.tg.callsOf("createForumTopic").length).toBe(creates); // no live chat owns it: never recreated
  w.mockRestore();
});

test("the outbox journals under <state>/outbox and is stopped by router.stop()", async () => {
  const orig = outboxMod.createOutbox;
  let made: { dir: string; ob: outboxMod.Outbox } | undefined;
  spyOn(outboxMod, "createOutbox").mockImplementation((d) => {
    const ob = orig(d);
    made = { dir: d.dir, ob };
    return ob;
  });
  h = await startHarness();
  expect(made?.dir).toBe(join(h.stateDir, "outbox"));
  await h.join(1001, h.project("a"));
  expect(existsSync(join(h.stateDir, "outbox", "journal.jsonl"))).toBe(true);
  await h.router.stop();
  const after = made?.ob.put({
    pid: 1001,
    thread: 1,
    kind: "notice",
    op: { m: "send", text: "late" },
  });
  expect(await after?.done).toEqual({ ok: false, why: "stopped" });
});

test("unconfigured router refuses and closes", async () => {
  h = await startHarness({ config: false });
  const c = await h.connect(1001, h.project("proj"));
  const r = await c.next("refused");
  expect(r.reason).toContain("not configured");
  await waitFor(() => c.closed);
  expect(h.tg.callsOf("createForumTopic").length).toBe(0);
  // a second hello of the same pid is refused too (never a welcome with chat 0)
  const c2 = await h.connect(1001, h.project("proj"));
  expect((await c2.next("refused")).reason).toContain("not configured");
  expect(
    h.clients.every((x) => !x.msgs.some((m) => m.type === "welcome")),
  ).toBe(true);
});

test("unconfigured router neither polls nor leaves any group", async () => {
  const polls = countPolls();
  h = await startHarness({ config: false, wrapFetch: polls.wrap });
  const bot = { id: h.tg.botId, is_bot: true, first_name: "Fake" };
  h.tg.pushUpdate({
    my_chat_member: {
      chat: { id: -999, type: "supergroup", title: "x" },
      from: { id: USER, is_bot: false, first_name: "u" },
      date: 1,
      old_chat_member: { status: "left", user: bot },
      new_chat_member: { status: "member", user: bot },
    },
  } as never);
  h.tg.message({ chatId: -999, fromId: 7, text: "hi" });
  await new Promise((r) => setTimeout(r, 100));
  expect(h.tg.callsOf("leaveChat").length).toBe(0);
  expect(polls.count()).toBe(0);
});

test("createForumTopic failure refuses with a retry hint and closes", async () => {
  h = await startHarness();
  h.tg.failNext("createForumTopic", {
    error_code: 400,
    description: "Bad Request: nope",
  });
  const c = await h.connect(1001, h.project("proj"));
  expect((await c.next("refused")).reason).toBe("topic unavailable, retrying");
  await waitFor(() => c.closed);
  // the plugin reconnects: the next attempt works
  const again = await h.join(1001, h.project("proj"));
  expect(again.name).toBe("proj");
});

test("a topic deleted in Telegram is recreated when its project comes back", async () => {
  h = await startHarness();
  const root = h.project("proj");
  const a = await h.join(1001, root);
  a.c.send({ type: "bye" });
  await waitFor(() => closed(a.threadId), 2000, "close");
  h.tg.topics.delete(a.threadId);
  const b = await h.join(1002, root);
  expect(b.threadId).not.toBe(a.threadId);
  expect(b.name).toBe("proj");
  expect(h.tg.callsOf("createForumTopic").length).toBe(2);
});

test("a tool call before hello gets an error result", async () => {
  h = await startHarness();
  const c = await h.connect(1001, h.project("proj"), false);
  c.send({ type: "tool", id: "x", name: "react", args: {} });
  const r = await c.next("result");
  expect(r).toMatchObject({ id: "x", ok: false, error: "hello first" });
});

test("polling survives two 409s and still delivers", async () => {
  h = await startHarness();
  h.tg.failNext(
    "getUpdates",
    {
      error_code: 409,
      description: "Conflict: terminated by other getUpdates request",
    },
    2,
  );
  const a = await h.join(1001, h.project("proj"));
  h.tg.message({
    chatId: GROUP,
    fromId: USER,
    threadId: a.threadId,
    text: "after",
  });
  const m = await a.c.next("inbound");
  expect(m.content).toBe("after");
});

test("a persistent 409 fires onFatal only after 8 attempts", async () => {
  const polls = countPolls();
  h = await startHarness({ wrapFetch: polls.wrap });
  h.tg.failNext(
    "getUpdates",
    {
      error_code: 409,
      description: "Conflict: terminated by other getUpdates request",
    },
    1000,
  );
  await waitFor(() => h.fatal > 0, 2000, "fatal");
  expect(polls.count()).toBeGreaterThanOrEqual(8);
});

test("getUpdates asks only for message, my_chat_member, callback_query and message_reaction", async () => {
  const polls = countPolls();
  h = await startHarness({ wrapFetch: polls.wrap });
  await waitFor(() => polls.payloads.length > 0, 2000, "first poll");
  expect(polls.payloads[0]?.allowed_updates).toEqual([
    "message",
    "my_chat_member",
    "callback_query",
    "message_reaction",
  ]);
});

test("my_chat_member for a foreign group makes the router leave it", async () => {
  h = await startHarness();
  const bot = { id: h.tg.botId, is_bot: true, first_name: "Fake" };
  h.tg.pushUpdate({
    my_chat_member: {
      chat: { id: -999, type: "supergroup", title: "x" },
      from: { id: USER, is_bot: false, first_name: "u" },
      date: 1,
      old_chat_member: { status: "left", user: bot },
      new_chat_member: { status: "member", user: bot },
    },
  } as never);
  await waitFor(
    () => h.tg.callsOf("leaveChat").length === 1,
    2000,
    "leaveChat",
  );
  expect(h.tg.callsOf("leaveChat")[0]).toMatchObject({ chat_id: -999 });
});

test("startup closes an open topic record that has no chat pid", async () => {
  h = await startHarness({
    setup(tg, dir) {
      tg.topics.set(77, { name: "x", open: true });
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          v: 1,
          topics: [
            {
              root: "/x",
              base: "x",
              n: 1,
              name: "x",
              threadId: 77,
              open: true,
            },
          ],
        }),
      );
    },
  });
  expect(closed(77)).toBe(true);
  const st = JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
  expect(st.topics[0].open).toBe(false);
});

test("a second router on the same socket is refused before touching state or Telegram", async () => {
  h = await startHarness();
  const a = await h.join(1001, h.project("proj"));
  const st = join(h.stateDir, "state.json");
  const before = [readFileSync(st, "utf8"), statSync(st).mtimeMs];
  const calls = h.tg.calls.length;
  await expect(
    startRouter({
      stateDir: h.stateDir,
      socketPath: h.socketPath,
      token: h.tg.token,
      config: { groupChatId: GROUP, allowRawInput: true },
      allowFrom: [String(USER)],
      client: h.tg.clientOptions,
      botInfo: h.tg.botInfo,
      isAlive: () => false, // would close the live topic
    }),
  ).rejects.toThrow("router already running");
  expect([readFileSync(st, "utf8"), statSync(st).mtimeMs]).toEqual(before);
  expect(h.tg.calls.length).toBe(calls);
  expect(closed(a.threadId)).toBe(false);
});

test("stop() lets queued topic closes reach Telegram", async () => {
  let started = 0;
  h = await startHarness({
    wrapFetch: (inner) =>
      (async (i, init) => {
        if (
          String(i instanceof Request ? i.url : i).endsWith("/closeForumTopic")
        ) {
          started++;
          await new Promise((r) => setTimeout(r, 80));
        }
        return inner(i, init);
      }) as typeof fetch,
  });
  const a = await h.join(1001, h.project("a"));
  const b = await h.join(1002, h.project("b"));
  a.c.send({ type: "bye" });
  b.c.send({ type: "bye" });
  await waitFor(() => started >= 1, 2000, "first close");
  await new Promise((r) => setTimeout(r, 30)); // both byes are processed; the second close is still waiting
  await h.router.stop();
  expect(closed(a.threadId)).toBe(true);
  expect(closed(b.threadId)).toBe(true);
});

test("a revoked token (401) is fatal at once", async () => {
  const polls = countPolls();
  h = await startHarness({ wrapFetch: polls.wrap });
  h.tg.failNext(
    "getUpdates",
    { error_code: 401, description: "Unauthorized" },
    1000,
  );
  await waitFor(() => h.fatal > 0, 2000, "fatal");
  expect(polls.count()).toBeLessThan(3);
});

test("getMe failures are retried (hellos refused meanwhile), then the router serves", async () => {
  h = await startHarness({
    defer: true,
    getMe: true,
    router: { pollBackoffMs: () => 150 },
  });
  h.tg.failNext("getMe", { error_code: 400, description: "boom" }, 2);
  await waitFor(() => existsSync(h.socketPath), 2000, "socket");
  const early = await h.connect(1001, h.project("proj"));
  expect((await early.next("refused")).reason).toBe(
    "router starting, retrying",
  );
  await h.ready;
  const a = await h.join(1001, h.project("proj"));
  expect(a.name).toBe("proj");
});

test("getMe failing for good aborts startup and frees the socket", async () => {
  h = await startHarness({ defer: true, getMe: true });
  h.tg.failNext("getMe", { error_code: 400, description: "boom" }, 100);
  await expect(h.ready).rejects.toBeDefined();
  expect(existsSync(h.socketPath)).toBe(false);
});

test("a topic deleted in Telegram while live is recreated; the queued reply lands in the new topic (outbox onGone)", async () => {
  h = await startHarness();
  const a = await h.join(1001, h.project("proj"));
  h.tg.topics.delete(a.threadId);
  const call = async (id: string) => {
    a.c.send({
      type: "tool",
      id,
      name: "reply",
      args: { chat_id: String(GROUP), text: id },
    });
    await waitFor(
      () => a.c.msgs.some((m) => m.type === "result" && m.id === id),
      2000,
      id,
    );
    return a.c.msgs.find((m) => m.type === "result" && m.id === id);
  };
  expect(await call("r1")).toMatchObject({ ok: true });
  await waitFor(() => a.c.msgs.filter((m) => m.type === "welcome").length >= 2);
  const welcomes = a.c.msgs.filter((m) => m.type === "welcome");
  expect(welcomes.length).toBe(2);
  const fresh = (welcomes[1] as { threadId: number }).threadId;
  expect(fresh).not.toBe(a.threadId);
  expect(
    h.tg
      .callsOf("sendMessage")
      .filter((p) => p.text === "r1")
      .at(-1)?.message_thread_id,
  ).toBe(fresh);
  expect(await call("r2")).toMatchObject({ ok: true });
  expect(h.tg.callsOf("sendMessage").at(-1)?.message_thread_id).toBe(fresh);
  expect(h.tg.callsOf("createForumTopic").length).toBe(2);
});

test("bye while a reply is in flight: the late message id does not leak to the next session of that pid", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let held = false;
  h = await startHarness({
    wrapFetch: (inner) =>
      (async (i, init) => {
        if (
          !held &&
          String(i instanceof Request ? i.url : i).endsWith("/sendMessage")
        ) {
          held = true;
          await gate;
        }
        return inner(i, init);
      }) as typeof fetch,
  });
  const root = h.project("proj");
  const a = await h.join(1001, root);
  a.c.send({
    type: "tool",
    id: "r1",
    name: "reply",
    args: { chat_id: String(GROUP), text: "x" },
  });
  await waitFor(() => held, 2000, "send held");
  a.c.send({ type: "bye" });
  await new Promise((r) => setTimeout(r, 50));
  release();
  const sent = await a.c.next("result");
  const id = /id: (\d+)/.exec((sent as { text: string }).text)?.[1] as string;
  expect(id).toBeDefined();
  const b = await h.join(1001, root); // same pid, new session
  b.c.send({
    type: "tool",
    id: "e1",
    name: "edit_message",
    args: { chat_id: String(GROUP), message_id: id, text: "y" },
  });
  expect(await b.c.next("result")).toMatchObject({ id: "e1", ok: false });
});

test("status before dispatch is answered with a topic still in creation", async () => {
  h = await startHarness({
    defer: true,
    getMe: true,
    router: { pollBackoffMs: () => 150 },
  });
  h.tg.failNext("getMe", { error_code: 400, description: "boom" }, 2);
  await waitFor(() => existsSync(h.socketPath), 2000, "socket");
  const c = await h.connect(1, h.project("p"), false);
  c.send({ type: "status", v: 1, claudePid: 1 } as never);
  expect(await c.next("status_result")).toMatchObject({ topicName: null });
  await h.ready;
});

test("unconfigured router gives no status answer (the CLI reports the service down)", async () => {
  h = await startHarness({ config: false });
  const c = await h.connect(1, h.project("p"), false);
  c.send({ type: "status", v: 1, claudePid: 1 } as never);
  await Bun.sleep(200);
  expect(c.msgs.some((m) => m.type === "status_result")).toBe(false);
});

test("tool failing on a topic that a concurrent send already replaced does not recreate again", async () => {
  h = await startHarness();
  const a = await h.join(1001, h.project("proj"));
  h.tg.topics.delete(a.threadId);
  // mirror final and tool reply hit the deleted topic together
  const hook = await h.connect(1001, "/x", false);
  hook.send({
    type: "mirror",
    v: 1,
    claudePid: 1001,
    kind: "final",
    text: "m",
    parts: [{ html: "m", plain: "m" }],
  } as never);
  a.c.send({
    type: "tool",
    id: "r1",
    name: "reply",
    args: { chat_id: String(GROUP), text: "r1" },
  });
  await waitFor(
    () => a.c.msgs.some((m) => m.type === "result" && m.id === "r1"),
    2000,
  );
  await waitFor(() => texts().includes("m"));
  expect(h.tg.callsOf("createForumTopic").length).toBe(2); // the first + one recreate
  await waitFor(() => a.c.msgs.filter((m) => m.type === "welcome").length >= 2);
  expect(a.c.msgs.filter((m) => m.type === "welcome").length).toBe(2);
});

test("topic recreated by a native form while the backlog backs off: the backlog still precedes later output (spec 2)", async () => {
  h = await startHarness();
  const a = await h.join(1001, h.project("proj"));
  h.tg.failNext("sendMessage", { error_code: 502, description: "Bad Gateway" }); // the topic's head backs off
  for (const id of ["old-1", "old-2", "old-3"])
    a.c.send({
      type: "tool",
      id,
      name: "reply",
      args: { chat_id: String(GROUP), text: id },
    });
  await waitFor(() => texts().includes("old-1"), 2000, "first attempt");
  h.tg.topics.delete(a.threadId);
  openQuestion(a.c, [{ question: "Q?", options: ["x", "y"] }]);
  await waitFor(
    () => h.tg.callsOf("createForumTopic").length === 2,
    2000,
    "recreated by the form",
  );
  const hook = await h.connect(1001, "/x", false);
  hook.send({
    type: "mirror",
    v: 1,
    claudePid: 1001,
    kind: "final",
    text: "new-final",
    parts: [{ html: "new-final", plain: "new-final" }],
  } as never);
  const fresh = () =>
    h.tg
      .callsOf("sendMessage")
      .filter(
        (p) =>
          p.message_thread_id !== a.threadId &&
          /^(old-|new-)/.test(String(p.text)),
      )
      .map((p) => p.text);
  await waitFor(() => fresh().length === 4, 5000, "all delivered");
  expect(fresh()).toEqual(["old-1", "old-2", "old-3", "new-final"]);
});

test("admin_status answers without a hello: sessions and error event names only", async () => {
  h = await startHarness();
  const { c } = await h.join(7001, h.project("proj-a"));
  const probe = await h.connect(1, h.project("x"), false);
  probe.send({ type: "admin_status", v: 1 });
  const r = await probe.next("admin_status_result");
  expect(r.version).toMatch(/\d/);
  expect(r.sessions.map((s) => [s.project, s.claudePid, s.live])).toEqual([
    ["proj-a", 7001, true],
  ]);
  expect(r.lastErrors.length).toBeLessThanOrEqual(10);
  for (const e of r.lastErrors)
    expect(Object.keys(e).sort()).toEqual(["event", "ts"]);
  c.close();
});

test("inbox cleanup runs at start and on the interval", async () => {
  const dir = tmpDir("tgr-ic-");
  const inbox = join(dir, "s", "inbox");
  mkdirSync(inbox, { recursive: true });
  const old = join(inbox, "old.bin");
  writeFileSync(old, "x");
  let t = Date.now();
  h = await startHarness({
    dir,
    router: { inboxCleanup: { now: () => t, everyMs: 30 } },
  });
  expect(existsSync(old)).toBe(true);
  const fresh = join(inbox, "f.bin");
  writeFileSync(fresh, "x");
  t += 8 * 86_400_000;
  await waitFor(() => !existsSync(fresh), 2000, "interval cleanup");
  expect(existsSync(old)).toBe(false);
});

test("unconfigured router answers admin_status with state unconfigured", async () => {
  h = await startHarness({ config: false });
  const c = await h.connect(1, h.project("p"), false);
  c.send({ type: "admin_status", v: 1 } as never);
  expect(await c.next("admin_status_result")).toMatchObject({
    state: "unconfigured",
    sessions: [],
  });
});

// Characterization of startRouter's wiring (Phase 17 net): every module is wrapped at construction so its calls are recorded.
type Rec = { calls: string[]; args: Record<string, unknown[]> };
const rec = (): Rec => ({ calls: [], args: {} });
const SPIED = ["stop", "stopAll", "drop", "turnEnded"];
function tap(
  r: Rec,
  // biome-ignore lint/suspicious/noExplicitAny: a generic wrapper over module namespaces
  mod: any,
  create: string,
  name: string,
  extra: string[] = [],
) {
  const orig = mod[create];
  return spyOn(mod, create).mockImplementation((...a: unknown[]) => {
    const inst = orig(...a);
    for (const k of [...SPIED, ...extra]) {
      const f = inst[k];
      if (typeof f !== "function") continue;
      inst[k] = (...x: unknown[]) => {
        r.calls.push(`${name}.${k}`);
        const key = `${name}.${k}`;
        r.args[key] = [...(r.args[key] ?? []), x[0]];
        return f.apply(inst, x);
      };
    }
    return inst;
  });
}
function tapAll(r: Rec) {
  const spies = [
    tap(r, mirrorMod, "createMirror", "mirror"),
    tap(r, statsMod, "createStats", "stats"),
    tap(r, controlMod, "createControl", "control"),
    tap(r, statusMod, "createStatus", "status"),
    tap(r, quietMod, "createQuiet", "quiet", ["note"]),
    tap(r, formsMod, "createForms", "forms"),
    tap(r, presenceMod, "createPresence", "presence"),
    tap(r, permwatchMod, "createPermwatch", "permwatch"),
    tap(r, stuckMod, "createStuck", "stuck"),
    tap(r, pcMod, "createPc", "pc"),
    tap(r, callbacksMod, "createCallbacks", "cbs"),
    tap(r, ringMod, "createRing", "ring"),
  ];
  const realStop = Registry.prototype.stop;
  const reg = spyOn(Registry.prototype, "stop").mockImplementation(function (
    this: Registry,
  ) {
    r.calls.push("registry.stop");
    return realStop.call(this);
  });
  return () => {
    for (const s of spies) s.mockRestore();
    reg.mockRestore();
  };
}

test("stop() stops every module once, and no poll or timer fires afterwards", async () => {
  const r = rec();
  const restore = tapAll(r);
  try {
    const polls = countPolls();
    h = await startHarness({ wrapFetch: polls.wrap });
    await waitFor(() => polls.count() > 0, 2000, "first poll");
    await h.router.stop();
    await h.router.stop(); // idempotent
    for (const k of [
      "registry.stop",
      "stats.stop",
      "control.stop",
      "status.stop",
      "quiet.stop",
      "forms.stop",
      "presence.stopAll",
      "permwatch.stop",
      "stuck.stop",
      "pc.stop",
    ])
      expect(r.calls.filter((c) => c === k)).toHaveLength(1);
    const n = polls.count();
    await Bun.sleep(50);
    expect(polls.count()).toBe(n);
    // gap: sleepWatch.stop and the paced queue / inbox cleanup timer are not observable without product changes
  } finally {
    restore();
  }
});

test("a startup that throws after the services exist stops each of them and frees the socket", async () => {
  const r = rec();
  const restore = tapAll(r);
  const wire = spyOn(wireBotMod, "wireBot").mockImplementation(() => {
    throw new Error("wire boom");
  });
  try {
    h = await startHarness({ defer: true });
    await expect(h.ready).rejects.toThrow("wire boom");
    for (const k of [
      "registry.stop",
      "stats.stop",
      "control.stop",
      "status.stop",
      "quiet.stop",
      "forms.stop",
      "presence.stopAll",
      "permwatch.stop",
      "stuck.stop",
      "pc.stop",
    ])
      expect(r.calls.filter((c) => c === k)).toHaveLength(1);
    expect(existsSync(h.socketPath)).toBe(false);
  } finally {
    wire.mockRestore();
    restore();
  }
});

test("a session's end drops its state in mirror, stats, control, cbs, permwatch, forms and stuck", async () => {
  const r = rec();
  const restore = tapAll(r);
  try {
    h = await startHarness();
    const { c } = await h.join(1001, h.project("p"));
    c.send({ type: "bye" });
    await waitFor(() => r.calls.includes("stuck.drop"), 2000, "drop");
    for (const k of [
      "mirror.drop",
      "stats.drop",
      "control.drop",
      "cbs.drop",
      "permwatch.drop",
      "forms.drop",
      "stuck.drop",
      "ring.drop",
      "status.drop",
    ]) {
      expect(r.calls.filter((x) => x === k)).toHaveLength(1);
      expect(
        (r.args[k]?.[0] as { claudePid: number } | undefined)?.claudePid,
      ).toBe(1001);
    }
  } finally {
    restore();
  }
});

test("turn-ended subscribers: mirror final -> control; terminal prompt/final -> permwatch; phone /stop -> control + permwatch (F-10)", async () => {
  const r = rec();
  const restore = tapAll(r);
  try {
    h = await startHarness({ router: {} });
    const { c, threadId } = await h.join(1001, h.project("p"));
    const count = (k: string) => r.calls.filter((x) => x === k).length;

    // a final from the hook: sessions -> permwatch.turnEnded, mirror onFinal -> control.turnEnded
    const hook = await h.connect(1001, "/x", false);
    hook.send({
      type: "mirror",
      v: 1,
      claudePid: 1001,
      kind: "final",
      text: "ok",
      parts: [{ html: "ok", plain: "ok" }],
    } as never);
    await waitFor(() => count("control.turnEnded") === 1, 2000, "final");
    expect(count("permwatch.turnEnded")).toBe(1);

    // a terminal prompt ends the turn for permwatch too (no final needed)
    hook.send({
      type: "mirror",
      v: 1,
      claudePid: 1001,
      kind: "prompt",
      text: "p",
      parts: [],
    } as never);
    await waitFor(() => count("permwatch.turnEnded") === 2, 2000, "prompt");

    // phone /stop
    const before = {
      perm: count("permwatch.turnEnded"),
      ctl: count("control.turnEnded"),
    };
    h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "/stop" });
    await waitFor(
      () => count("control.turnEnded") === before.ctl + 1,
      2000,
      "/stop",
    );
    expect(count("permwatch.turnEnded")).toBe(before.perm + 1); // F-10 (D-173)
    void c;
  } finally {
    restore();
  }
});

test("restart with a quietUntil already past ends quiet at once, without a TypeError", async () => {
  h = await startHarness({
    setup: (_tg, dir) =>
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ v: 1, topics: [], quietUntil: Date.now() - 1000 }),
      ),
  });
  await waitFor(
    () =>
      h.tg
        .callsOf("sendMessage")
        .some((c) =>
          String((c as { text?: string }).text).includes("Silenzio finito"),
        ),
    2000,
    "quiet end post",
  );
  const st = JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
  expect(st.quietUntil).toBeUndefined();
});

const upText = () =>
  h.tg
    .callsOf("sendMessage")
    .filter(
      (c) =>
        (c as { text?: string }).text === "✅ <b>Router</b> · di nuovo attivo",
    );

test("a fresh restartAsked marker posts «di nuovo attivo» once, silently, and is cleared", async () => {
  h = await startHarness({
    setup: (_tg, dir) =>
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ v: 1, topics: [], restartAsked: { at: Date.now() } }),
      ),
  });
  await waitFor(() => upText().length === 1, 2000, "di nuovo attivo");
  expect(upText()[0]).toMatchObject({ disable_notification: true });
  const st = JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
  expect(st.restartAsked).toBeUndefined();
});

test("an old restartAsked marker is cleared without a post", async () => {
  h = await startHarness({
    setup: (_tg, dir) =>
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({
          v: 1,
          topics: [],
          restartAsked: { at: Date.now() - 300_000 },
        }),
      ),
  });
  await waitFor(() => h.tg.callsOf("setMyCommands").length === 1);
  await new Promise((r) => setTimeout(r, 50));
  expect(upText().length).toBe(0);
  const st = JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8"));
  expect(st.restartAsked).toBeUndefined();
});

test("an rs: tap through the bot wiring reaches restart: confirmation shows the real pending count, fake runner gets the argv", async () => {
  const argvs: string[][] = [];
  h = await startHarness({
    router: {
      restartRun: async (argv) => {
        argvs.push(argv);
        return 0;
      },
    },
  });
  const { c, threadId } = await h.join(1001, h.project("p"));
  c.send({
    type: "permission_request",
    request_id: "r1",
    tool_name: "Bash",
    description: "d",
    input_preview: "{}",
  });
  await waitFor(() => texts().some((t) => String(t).includes("Bash")), 2000);
  expect(threadId).toBeGreaterThan(0);
  h.tg.message({ chatId: GROUP, fromId: USER, text: "/riavvia" });
  await waitFor(
    () =>
      texts().includes(
        "⚠️ <b>Riavviare il router?</b>\n▸ 1 richieste di permesso in attesa\n▸ il router si ferma per qualche secondo",
      ),
    2000,
    "confirmation",
  );
  const calls = h.tg.callsOf("sendMessage");
  const idx = calls.findIndex((p) => String(p.text).includes("Riavviare"));
  const kb = JSON.stringify(
    (calls[idx] as { reply_markup?: unknown }).reply_markup,
  );
  const data = /"callback_data":"(rs:[^"]+)"/.exec(kb)?.[1] as string;
  h.tg.callback({ chatId: GROUP, fromId: USER, messageId: idx + 1, data });
  await waitFor(() => argvs.length === 1, 2000, "runner");
  expect(argvs[0]).toEqual([
    "systemctl",
    "--user",
    "restart",
    "--no-block",
    "telegram-router",
  ]);
});

test("ix:e then ix:y through the bot wiring empties the inbox of the state dir", async () => {
  h = await startHarness();
  const inbox = join(h.stateDir, "inbox");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "a.bin"), "xx");
  const tap = (data: string, mid: number) =>
    h.tg.callback({ chatId: GROUP, fromId: USER, messageId: mid, data });
  const find = (prefix: string) => {
    const calls = h.tg.callsOf("sendMessage");
    const idx = calls.findIndex((p) => String(p.text).startsWith(prefix));
    const kb = JSON.stringify(
      (calls[idx] as { reply_markup?: unknown }).reply_markup,
    );
    return {
      idx,
      data: /"callback_data":"(ix:[^"]+)"/.exec(kb)?.[1] as string,
    };
  };
  h.tg.message({ chatId: GROUP, fromId: USER, text: "/inbox" });
  await waitFor(
    () => texts().some((t) => String(t).includes("▸ 1 file")),
    2000,
  );
  const e = find("📥 <b>Inbox");
  expect(e.data).toBe("ix:e");
  tap(e.data, e.idx + 1);
  await waitFor(
    () => texts().some((t) => String(t).includes("Svuotare")),
    2000,
  );
  const y = find("⚠️ <b>Svuotare");
  tap(y.data, y.idx + 1);
  await waitFor(() => readdirSync(inbox).length === 0, 2000, "emptied");
});

test("/export in a topic reads the harness's projects root and posts the .md in that topic", async () => {
  h = await startHarness();
  const sid = "4f1e9c2a-0b3d-4e5f-8a7b-1c2d3e4f5a6b";
  const dir = join(h.dir, "projects", "-p-proj");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sid}.jsonl`),
    `${JSON.stringify({ type: "user", message: { role: "user", content: "ciao" } })}\n`,
  );
  const c = await h.connect(1001, h.project("proj"), false);
  c.send({
    type: "hello",
    v: 1,
    claudePid: 1001,
    projectDir: h.project("proj"),
    sessionId: sid,
  });
  const { threadId } = await c.next("welcome");
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "/export" });
  await waitFor(() => h.tg.callsOf("sendDocument").length === 1);
  const doc = h.tg.callsOf("sendDocument")[0];
  expect(doc?.message_thread_id).toBe(String(threadId));
  expect(doc?.caption).toBe("1 messaggi");
});

test("/risorse names the topic of the chat whose claude pid holds the device (late byPid)", async () => {
  h = await startHarness();
  const a = await h.join(1001, h.project("proj"));
  mkdirSync(join(h.dir, "locks"));
  writeFileSync(join(h.dir, "locks", "0a1b2c3d.holder"), "1001 sess pkg.x\n");
  h.tg.message({ chatId: GROUP, fromId: USER, text: "/risorse" });
  await waitFor(() =>
    texts().some((t) => String(t).startsWith("🔒 Risorse in uso")),
  );
  const t = String(texts().find((x) => String(x).startsWith("🔒")));
  expect(t).toContain(
    `📱 0a1b2c3d · ${a.name} (https://t.me/c/1234/${a.threadId})`,
  );
});

test("/risorse with an unreadable lock dir answers «non riuscito», never «nessuna risorsa»", async () => {
  h = await startHarness();
  writeFileSync(join(h.dir, "locks"), "not a dir"); // readdir: ENOTDIR
  h.tg.message({ chatId: GROUP, fromId: USER, text: "/risorse" });
  await waitFor(() => texts().includes("⚠️ <b>/risorse</b>: non riuscito"));
  expect(texts()).not.toContain("nessuna risorsa in uso");
});

test("outbox onGone: a reused pid never pulls an ended chat's backlog into its own topic; a recreate of the same thread does (spec 5)", async () => {
  const orig = outboxMod.createOutbox;
  let onGone!: (pid: number, thread: number) => Promise<number | null>;
  const spy = spyOn(outboxMod, "createOutbox").mockImplementation((d) => {
    onGone = d.onGone;
    return orig(d);
  });
  h = await startHarness();
  spy.mockRestore();
  const x = await h.join(1001, h.project("a"));
  x.c.send({ type: "bye" });
  await waitFor(() => closed(x.threadId), 2000, "close");
  const y = await h.join(1001, h.project("b")); // pid reused by another chat
  expect(y.threadId).not.toBe(x.threadId);
  expect(await onGone(1001, x.threadId)).toBeNull();
  h.tg.topics.delete(y.threadId); // y's own topic vanishes: recreated
  const fresh = await onGone(1001, y.threadId);
  expect(fresh).not.toBeNull();
  expect(fresh).not.toBe(y.threadId);
  expect(await onGone(1001, y.threadId)).toBe(fresh); // a later item of the same gone thread follows
  expect(await onGone(1001, x.threadId)).toBeNull();
});
