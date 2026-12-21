import { afterEach, expect, test } from "bun:test";
import {
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";

// The «Etichette» look is HTML: every sendMessage/editMessageText that carries markup must say parse_mode HTML
// (otherwise the user reads literal <b>). One scenario through the real router, then the invariant over every call.
let h: Harness;
afterEach(async () => {
  await h?.stop();
});

const markup =
  /<\/?(b|code|pre|a|i|u|s|blockquote|tg-emoji)[ >]|&(lt|gt|amp|quot);/;
type P = { text?: string; parse_mode?: string };

test("every sent or edited text with markup carries parse_mode HTML (General, topic, quiet, inbox, stats)", async () => {
  h = await startHarness({ router: { statsEditMs: 20 } });
  const a = await h.join(1001, h.project("proj"));
  const say = (text: string, threadId?: number) =>
    h.tg.message({ chatId: GROUP, fromId: USER, threadId, text });
  const n = () => h.tg.callsOf("sendMessage").length;
  const step = async (text: string, threadId?: number) => {
    const before = n();
    say(text, threadId);
    await waitFor(() => n() > before, 3000, text);
  };
  for (const c of [
    "/help",
    "/sessions",
    "/costi",
    "/pc",
    "/riepilogo",
    "/silenzio",
    "/silenzio bad",
    "/silenzio 30m",
    "/riavvia",
    "/inbox",
    "/terminale",
  ])
    await step(c);
  for (const c of [
    "/riavvia",
    "/inbox",
    "/costi",
    "/sessions",
    "/help",
    "/stop",
    "/diff",
    "/file nope.txt",
    "/nome x",
  ])
    await step(c, a.threadId);
  // quiet end (router.ts quiet.post), a tap on the quiet buttons (callbacks q: edit), the inbox confirmation
  say("/silenzio off");
  const quiet = h.tg
    .callsOf("sendMessage")
    .findIndex((p) => String((p as P).text).includes("per quanto"));
  h.tg.callback({
    chatId: GROUP,
    fromId: USER,
    messageId: quiet + 1,
    data: "q:1h",
  });
  await waitFor(
    () => h.tg.callsOf("editMessageText").length > 0,
    3000,
    "q: edit",
  );
  // the 80 % context warning goes through the outbox with `html`
  const hook = await h.connect(1002, h.project("two"), false);
  hook.send({
    type: "hello",
    v: 1,
    claudePid: 1002,
    projectDir: h.project("two"),
  } as never);
  await hook.next("welcome");
  hook.send({
    type: "stats",
    v: 1,
    claudePid: 1002,
    costUsd: 1,
    tokens: 10,
    contextPct: 85,
    windowSize: 1_000_000,
  } as never);
  await waitFor(
    () =>
      h.tg
        .callsOf("sendMessage")
        .some((p) => String((p as P).text).includes("Contesto")),
    3000,
    "context warning",
  );
  const all = [
    ...h.tg.callsOf("sendMessage"),
    ...h.tg.callsOf("editMessageText"),
  ] as P[];
  expect(all.length).toBeGreaterThan(15);
  const bad = all
    .filter((p) => markup.test(String(p.text)) && p.parse_mode !== "HTML")
    .map((p) => p.text);
  expect(bad).toEqual([]);
  // and the look kinds really are there (not an empty scenario)
  for (const t of ["<b>Comandi</b>", "Silenzio", "Contesto", "Riepilogo"])
    expect(all.some((p) => String(p.text).includes(t))).toBe(true);
});
