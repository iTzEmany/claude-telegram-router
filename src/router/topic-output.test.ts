// Step 1 of the topic-UX refactor: today's visible output of one turn, pinned call by call (baseline).
// Later steps change the expected arrays on purpose; nothing else may move.

import { afterEach, expect, test } from "bun:test";
import { openQuestion } from "../test/native-ask.ts";
import { type Harness, startHarness, waitFor } from "../test/router-harness.ts";

let h: Harness;
afterEach(() => h.stop());

const MESSAGE_KINDS = [
  "sendMessage",
  "sendDocument",
  "sendPhoto",
  "editMessageText",
];
// Calls that show up in (or change) the topic. typing / 👀 / topic creation are timing or setup noise.
const VISIBLE = [
  ...MESSAGE_KINDS,
  "editMessageReplyMarkup",
  "deleteMessage",
  "pinChatMessage",
  "unpinChatMessage",
];

test("one turn: echo, 3 progress (three plain silent messages), native form with 4 questions, final", async () => {
  h = await startHarness({ router: { formBumpMs: 20 } });
  const { threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  const mirror = (kind: string, text: string, extra = {}) =>
    hook.send({
      type: "mirror",
      v: 1,
      claudePid: 1,
      kind,
      text,
      parts: kind === "prompt" ? [] : [{ html: text, plain: text }],
      ...extra,
    } as never);
  const seen = () => h.tg.calls.filter((x) => VISIBLE.includes(x.method));

  mirror("prompt", "fai il lavoro");
  await waitFor(() => seen().length === 1);
  mirror("progress", "uno");
  await waitFor(() => seen().length === 2);
  for (const t of ["due", "tre"]) {
    mirror("progress", t);
    await waitFor(() => seen().length === (t === "due" ? 3 : 4));
  }
  openQuestion(
    hook,
    [1, 2, 3, 4].map((n) => ({
      question: `Domanda ${n}`,
      header: "H",
      options: ["uno", "due"],
    })),
  );
  await waitFor(() => seen().length === 8); // one message per question
  mirror("final", "fatto");
  await waitFor(() => seen().length === 17); // final, then the four open questions move below it, then the old ones go
  await Bun.sleep(100); // nothing else may follow

  // Fake message ids are one counter shared by sends and edits (see fake-telegram.ts).
  let id = 0;
  const log = seen().map((x) => {
    const p = x.payload;
    const mid = MESSAGE_KINDS.includes(x.method)
      ? x.method === "editMessageText"
        ? Number(p.message_id)
        : ++id
      : Number(p.message_id);
    return [
      x.method,
      p.chat_id,
      p.message_thread_id,
      mid,
      String(p.text ?? p.caption ?? ""),
      p.disable_notification ?? null,
    ];
  });
  const G = -1001234;
  const T = threadId;
  expect(log).toEqual([
    ["sendMessage", G, T, 1, "🖥 tu: fai il lavoro", true],
    ["sendMessage", G, T, 2, "uno", true],
    ["sendMessage", G, T, 3, "due", true],
    ["sendMessage", G, T, 4, "tre", true],
    ...[1, 2, 3, 4].map((n) => [
      "sendMessage",
      G,
      T,
      4 + n,
      `❓ <b>Domanda ${n}/4</b> · H\nDomanda ${n}`,
      n !== 4, // only the last message of the post rings
    ]),
    // the terminal prompt opened the presence window (R-91): the final is silent
    ["sendMessage", G, T, 9, "fatto", true],
    ...[1, 2, 3, 4].map((n) => [
      "sendMessage",
      G,
      T,
      9 + n,
      `❓ <b>Domanda ${n}/4</b> · H\nDomanda ${n}`,
      true,
    ]),
    // sends first, then the old copies go, in order
    ...[5, 6, 7, 8].map((m) => ["deleteMessage", G, undefined, m, "", null]),
  ]);

  const count = (m: string) => h.tg.callsOf(m).length;
  expect({
    sendMessage: count("sendMessage"),
    sendDocument: count("sendDocument"),
    editMessageText: count("editMessageText"),
    deleteMessage: count("deleteMessage"),
    pinChatMessage: count("pinChatMessage"),
    createForumTopic: count("createForumTopic"),
  }).toEqual({
    sendMessage: 13,
    sendDocument: 0,
    editMessageText: 0,
    deleteMessage: 4,
    pinChatMessage: 0,
    createForumTopic: 1,
  });
});
