import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import {
  type Client,
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { createDigest } from "./digest.ts";

let h: Harness;
afterEach(async () => {
  await h.stop();
  await stopOutboxes();
});

const sent = () => h.tg.callsOf("sendMessage");
const edits = () => h.tg.callsOf("editMessageText");
const answers = () => h.tg.callsOf("answerCallbackQuery");
const request = (c: Client, id = "req-1", preview = '{"command":"ls"}') =>
  c.send({
    type: "permission_request",
    request_id: id,
    tool_name: "Bash",
    description: "d".repeat(400),
    input_preview: preview,
  });
const msgId = (i = 0) => i + 1; // fake message ids count from 1 across sendMessage results
const tap = (mid: number, data: string, fromId = USER, chatId = GROUP) =>
  h.tg.callback({ chatId, fromId, messageId: mid, data });
const verdicts = (c: Client) => c.msgs.filter((m) => m.type === "permission");

// The first sendMessage of a fresh harness: topic creation sends nothing, so the prompt gets the next id.
async function prompt(c: Client, id?: string) {
  const before = sent().length;
  request(c, id);
  await waitFor(() => sent().length > before, 2000, "permission prompt");
  const reply = sent()[before] as Record<string, unknown>;
  return reply;
}
const dataOf = (p: Record<string, unknown>) =>
  (
    p.reply_markup as {
      inline_keyboard: { text: string; callback_data: string }[][];
    }
  ).inline_keyboard;

test("request rings in the session's topic with three buttons", async () => {
  h = await startHarness();
  const { c, threadId } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  expect(p).toMatchObject({
    message_thread_id: threadId,
    disable_notification: false,
  });
  expect(p.text).toBe(
    `🔐 <b>Permesso</b> · <code>Bash</code>\n${"d".repeat(299)}…\n<code>ls</code>`,
  );
  expect(p.parse_mode).toBe("HTML");
  const row = dataOf(p).flat();
  expect(dataOf(p).map((r) => r.length)).toEqual([2, 1]);
  expect(row.map((b) => b.text)).toEqual([
    "✅ Consenti",
    "❌ Nega",
    "Dettagli",
  ]);
  for (const b of row)
    expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
});

test("allow reaches the plugin once, edits the message, second tap is «già risposto»", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const p = await prompt(c, "claude-id");
  const mid = msgId(sent().indexOf(p));
  const allow = dataOf(p)[0]?.[0]?.callback_data as string;
  tap(mid, allow);
  await waitFor(() => verdicts(c).length === 1 && edits().length === 1);
  expect(verdicts(c)[0]).toMatchObject({
    request_id: "claude-id",
    behavior: "allow",
  });
  expect(String(edits()[0]?.text)).toStartWith(
    "✅ <b>Consentito</b> · <code>Bash</code>\n",
  );
  expect(answers()[0]?.text).toBe("✅ Consentito");
  tap(mid, allow);
  await waitFor(() => answers().length === 2);
  expect(answers()[1]?.text).toBe("già risposto");
  expect(verdicts(c)).toHaveLength(1);
  expect(edits()).toHaveLength(1);
});

test("deny and details", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  const mid = msgId(sent().indexOf(p));
  const more = dataOf(p)[1]?.[0]?.callback_data;
  const deny = dataOf(p)[0]?.[1]?.callback_data;
  tap(mid, more as string);
  await waitFor(() => edits().length === 1);
  expect(String(edits()[0]?.text)).toContain(`<pre>{\n  "command": "ls"`);
  expect(dataOf(edits()[0] as never)[0]?.map((b) => b.text)).toEqual([
    "✅ Consenti",
    "❌ Nega",
  ]);
  expect(verdicts(c)).toHaveLength(0);
  tap(mid, deny as string);
  await waitFor(() => verdicts(c).length === 1);
  expect(verdicts(c)[0]).toMatchObject({ behavior: "deny" });
  expect(String(edits()[1]?.text)).toStartWith(
    "❌ <b>Negato</b> · <code>Bash</code>\n",
  );
  expect(String(edits()[1]?.text)).toContain('"command": "ls"');
});

test("strangers, other chats and wrong message ids get nothing through", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  const mid = msgId(sent().indexOf(p));
  const allow = dataOf(p)[0]?.[0]?.callback_data as string;
  tap(mid, allow, 999);
  tap(mid, allow, USER, -5);
  await waitFor(() => answers().length === 2);
  expect(answers().every((a) => a.text === undefined)).toBe(true);
  tap(mid + 50, allow);
  await waitFor(() => answers().length === 3);
  expect(answers()[2]?.text).toBe("richiesta scaduta"); // R-88: live seq, other message id
  expect(h.tg.callsOf("editMessageReplyMarkup")).toHaveLength(1);
  expect(verdicts(c)).toHaveLength(0);
});

test("tap after the session ended: chat non attiva, buttons removed", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  const mid = msgId(sent().indexOf(p));
  c.send({ type: "bye" });
  await Bun.sleep(80);
  tap(mid, dataOf(p)[0]?.[0]?.callback_data as string);
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat non attiva");
  await waitFor(() => h.tg.callsOf("editMessageReplyMarkup").length === 1);
});

test("same Claude request_id in two chats: each verdict reaches only its own plugin", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  const pa = await prompt(a.c, "same");
  const pb = await prompt(b.c, "same");
  expect(pa.message_thread_id).not.toBe(pb.message_thread_id);
  tap(msgId(sent().indexOf(pb)), dataOf(pb)[0]?.[1]?.callback_data as string);
  await waitFor(() => verdicts(b.c).length === 1);
  await Bun.sleep(50);
  expect(verdicts(a.c)).toHaveLength(0);
  expect(verdicts(b.c)[0]).toMatchObject({
    request_id: "same",
    behavior: "deny",
  });
  // a's own button still works on its own message only
  tap(msgId(sent().indexOf(pb)), dataOf(pa)[0]?.[0]?.callback_data as string);
  await waitFor(() => answers().length === 2);
  expect(verdicts(a.c)).toHaveLength(0);
});

test("request without hello is dropped", async () => {
  h = await startHarness();
  const c = await h.connect(1, "/x", false);
  request(c);
  await Bun.sleep(100);
  expect(sent()).toHaveLength(0);
});

test("an old option button (`o:`) gets the plain answer and does nothing else", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  tap(5, "o:1:0");
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBeUndefined();
  expect(h.tg.callsOf("editMessageReplyMarkup")).toHaveLength(0);
  expect(a.c.msgs.some((m) => m.type === "inbound")).toBe(false);
});

test("unknown callback data only gets a plain answer", async () => {
  h = await startHarness();
  await h.join(1, h.project("a"));
  tap(5, "zzz");
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBeUndefined();
});

test("a slow edit does not delay the next update", async () => {
  h = await startHarness({
    wrapFetch: (inner) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/editMessageText")) await Bun.sleep(1500);
        return inner(input, init);
      }) as typeof fetch,
  });
  const { c, threadId } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  tap(msgId(sent().indexOf(p)), dataOf(p)[0]?.[0]?.callback_data as string);
  await waitFor(() => verdicts(c).length === 1);
  const t0 = Date.now();
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "next" });
  await c.next("inbound");
  expect(Date.now() - t0).toBeLessThan(1000);
});

test("description is cut without splitting an emoji", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  c.send({
    type: "permission_request",
    request_id: "r",
    tool_name: "t",
    description: `${"a".repeat(299)}😀tail`,
    input_preview: "",
  });
  await waitFor(() => sent().length === 1);
  expect(String(sent()[0]?.text).isWellFormed()).toBe(true);
});

test("request followed at once by bye leaves no live buttons", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  request(c);
  c.send({ type: "bye" });
  await waitFor(() => h.tg.callsOf("editMessageReplyMarkup").length === 1);
});

test("session A ending leaves B's buttons working", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  const pa = await prompt(a.c);
  const pb = await prompt(b.c);
  a.c.send({ type: "bye" });
  await Bun.sleep(80);
  tap(msgId(sent().indexOf(pb)), dataOf(pb)[0]?.[0]?.callback_data as string);
  await waitFor(() => verdicts(b.c).length === 1);
  tap(msgId(sent().indexOf(pa)), dataOf(pa)[0]?.[0]?.callback_data as string);
  await waitFor(() => answers().length === 2);
  expect(answers()[1]?.text).toBe("chat non attiva");
  expect(verdicts(a.c)).toHaveLength(0);
});

test("same pid re-registered as a new session: old buttons are refused", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const p = await prompt(a.c);
  a.c.send({ type: "bye" });
  await Bun.sleep(80);
  const again = await h.join(1, h.project("a"));
  tap(msgId(sent().indexOf(p)), dataOf(p)[0]?.[0]?.callback_data as string);
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat non attiva");
  expect(verdicts(again.c)).toHaveLength(0);
});

test("two pending requests answered out of order keep their own request_id", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const p1 = await prompt(c, "first");
  const p2 = await prompt(c, "second");
  tap(msgId(sent().indexOf(p2)), dataOf(p2)[0]?.[1]?.callback_data as string);
  tap(msgId(sent().indexOf(p1)), dataOf(p1)[0]?.[0]?.callback_data as string);
  await waitFor(() => verdicts(c).length === 2);
  expect(verdicts(c)).toMatchObject([
    { request_id: "second", behavior: "deny" },
    { request_id: "first", behavior: "allow" },
  ]);
});

test("Dettagli with a huge description and preview stays within 4096", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  c.send({
    type: "permission_request",
    request_id: "r",
    tool_name: "Bash",
    description: "d".repeat(4000),
    input_preview: JSON.stringify({ k: "v".repeat(19_000) }),
  });
  await waitFor(() => sent().length === 1);
  tap(1, dataOf(sent()[0] as never)[0]?.[0]?.callback_data as string);
  await waitFor(() => edits().length === 1);
  expect(String(edits()[0]?.text).length).toBeLessThanOrEqual(4096);
});

test("a callback without a message gets a plain answer only", async () => {
  h = await startHarness();
  await h.join(1, h.project("a"));
  h.tg.callback({
    chatId: GROUP,
    fromId: USER,
    messageId: 1,
    data: "p:a:1",
    noMessage: true,
  });
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBeUndefined();
  expect(h.tg.callsOf("editMessageReplyMarkup")).toHaveLength(0);
});

test("R-89: a tap while the session is disconnected (grace) gets «chat non connessa» and the request stays pending", async () => {
  h = await startHarness({ router: { graceMs: 5000 } });
  const { c } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  c.close();
  await Bun.sleep(100);
  tap(msgId(sent().indexOf(p)), dataOf(p)[0]?.[0]?.callback_data as string);
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat non connessa: riprova tra poco");
  expect(verdicts(c)).toHaveLength(0);
  expect(h.tg.callsOf("editMessageReplyMarkup")).toHaveLength(0); // buttons kept
});

const promptFor = async (c: Client, id: string, command: string) => {
  const before = sent().length;
  request(c, id, JSON.stringify({ command }));
  await waitFor(() => sent().length > before, 2000, "permission prompt");
};

test("a final, then an idle pane, releases every pending request as answered in the terminal", async () => {
  const idle = readFileSync(
    new URL("./fixtures/permwatch/idle-final.txt", import.meta.url),
    "utf8",
  );
  h = await startHarness({
    router: { permwatch: { intervalMs: 20, capture: async () => idle } },
  });
  const { c } = await h.join(1, h.project("a"));
  await prompt(c, "r1");
  await prompt(c, "r2");
  await Bun.sleep(100); // an idle pane alone (no final) proves nothing
  expect(edits().some((e) => String(e.text).includes("Risposto"))).toBe(false);
  fin(c);
  await waitFor(
    () =>
      edits().filter((e) => String(e.text).includes("Risposto nel terminale"))
        .length === 2,
  );
  expect(verdicts(c)).toHaveLength(0);
});

test("permwatch: a terminal «No» cancels the other pending requests (router wiring, fake capture)", async () => {
  const fx = (n: string) =>
    readFileSync(
      new URL(`./fixtures/permwatch/${n}.txt`, import.meta.url),
      "utf8",
    );
  let screen = fx("dialog-first");
  h = await startHarness({
    router: { permwatch: { intervalMs: 20, capture: async () => screen } },
  });
  const { c } = await h.join(1, h.project("a"));
  await promptFor(c, "r1", "date > a.txt");
  await promptFor(c, "r2", "uname > b.txt");
  await Bun.sleep(150); // dialog seen
  screen = fx("after-deny"); // «No» typed in the terminal: no dialog, input box back
  await waitFor(() =>
    edits().some((e) => String(e.text).includes("Annullata")),
  );
  expect(
    edits().some((e) => String(e.text).includes("Risposto nel terminale")),
  ).toBe(true);
  expect(verdicts(c)).toHaveLength(0);
});

test("a permission prompt after the topic was deleted lands in the new topic", async () => {
  h = await startHarness();
  const { c, threadId } = await h.join(1, h.project("a"));
  h.tg.topics.delete(threadId);
  request(c);
  await waitFor(
    () => c.msgs.filter((m) => m.type === "welcome").length === 2,
    2000,
    "second welcome",
  );
  const fresh = (
    c.msgs.filter((m) => m.type === "welcome")[1] as never as {
      threadId: number;
    }
  ).threadId;
  expect(fresh).not.toBe(threadId);
  await waitFor(() => sent().at(-1)?.message_thread_id === fresh);
  expect(sent().at(-1)?.text).toStartWith(
    "🔐 <b>Permesso</b> · <code>Bash</code>",
  );
});

test("permission buttons are coloured: allow success, deny danger, details plain", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const p = await prompt(c);
  const rows = (p.reply_markup as { inline_keyboard: { style?: string }[][] })
    .inline_keyboard;
  expect(rows.flat().map((b) => b.style)).toEqual([
    "success",
    "danger",
    undefined,
  ]);
});

const fin = (c: Client, text = "done") =>
  c.send({
    type: "mirror",
    v: 1,
    claudePid: c.pid,
    kind: "final",
    text,
    parts: [{ html: text, plain: text }],
  } as never);

async function quickFinal(c: Client) {
  const before = sent().length;
  fin(c);
  await waitFor(() => sent().length > before, 2000, "final");
  return before + 1; // fake message ids count from 1 across sendMessage results
}

test("D-286: a tap on an old k:c / k:s button types nothing, stops nothing, answers «non più attivo» and clears the keyboard", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const mid = await quickFinal(a.c);
  const n = sent().length;
  await tap(mid, "k:c");
  await tap(mid, "k:s");
  await tap(mid, "k:c", USER + 1); // non-owner: dropped, no answer text
  await waitFor(() => answers().length === 3);
  expect(answers().map((x) => x.text)).toEqual([
    "non più attivo",
    "non più attivo",
    undefined,
  ]);
  await waitFor(() => h.tg.callsOf("editMessageReplyMarkup").length === 2);
  expect(h.tg.callsOf("editMessageReplyMarkup")[0]?.message_id).toBe(mid);
  await Bun.sleep(100);
  expect(a.c.msgs.some((x) => x.type === "inbound")).toBe(false);
  expect(sent()).toHaveLength(n); // no stop refusal either
});

const editedFinal = async (c: Client) => {
  const before = sent().length;
  c.send({
    type: "mirror",
    v: 1,
    claudePid: c.pid,
    kind: "final",
    text: "done",
    parts: [{ html: "done", plain: "done" }],
    edited: true,
  } as never);
  await waitFor(() => sent().length > before);
  return before + 1;
};

test("P23: k:d sends the topic's /diff and survives a newer final", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const mid = await editedFinal(a.c);
  await editedFinal(a.c); // a newer final: the old one keeps its button
  const n = sent().length;
  await tap(mid, "k:d");
  await waitFor(() => sent().length > n, 2000, "diff answer");
  expect(sent()[n]).toMatchObject({ message_thread_id: a.threadId });
});

test("P23: k:d on a disconnected chat says «chat chiusa» (isLive gate), with the row untouched", async () => {
  h = await startHarness({ router: { graceMs: 5000 } });
  const a = await h.join(1, h.project("a"));
  const mid = await editedFinal(a.c);
  a.c.close();
  await waitFor(() => a.c.closed);
  await Bun.sleep(100);
  const n = sent().length;
  await tap(mid, "k:d");
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat chiusa");
  expect(sent()).toHaveLength(n);
});

test("R-61: forged k: data delivers nothing and never stops", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const mid = await quickFinal(a.c);
  const n = sent().length;
  for (const d of ["k:x", "k:", "k", "k:c:extra", "k:C", "k:s:1"])
    await tap(mid, d);
  await waitFor(() => answers().length === 6);
  await Bun.sleep(100);
  expect(a.c.msgs.some((x) => x.type === "inbound")).toBe(false);
  expect(sent()).toHaveLength(n); // no stop refusal
  expect(h.tg.callsOf("editMessageReplyMarkup")).toHaveLength(0);
});

test("isPermissionMessage is true only for permission prompts (R-62)", async () => {
  const { createCallbacks } = await import("./callbacks.ts");
  const api = { sendMessage: async () => ({ message_id: 77 }) };
  const cbs = createCallbacks(
    {
      groupChatId: 1,
      queue: { push: (f: () => unknown) => Promise.resolve(f()) } as never,
      api: api as never,
      outbox: testOutbox(api, { groupChatId: 1 }),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      allowFrom: new Set(),
      isLive: () => true,
      touch: () => {},
    },
  );
  await cbs.permissionRequest(
    { claudePid: 1, threadId: 7 } as never,
    {
      request_id: "r",
      tool_name: "Bash",
      description: "d",
      input_preview: "{}",
    } as never,
  );
  expect(cbs.isPermissionMessage(77)).toBe(true);
  expect(cbs.isPermissionMessage(78)).toBe(false);
});
