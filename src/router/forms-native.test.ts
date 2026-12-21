// Native AskUserQuestion forms (Phase 34, R-131..R-141): opened by the hook's `question`, closed by `question_end`,
// no channel delivery in this phase. Text of questions and answers is never logged.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { golden } from "../test/golden.ts";
import { stopOutboxes, testOutbox, tgReject } from "../test/outbox-kit.ts";
import { GROUP, USER } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import type { PressResult, Want } from "./press.ts";
import type { Session } from "./registry.ts";
import { emptyState } from "./state.ts";
import { createStatus } from "./status.ts";

const SECRET = "segretonativo";
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
let logs: string[];
beforeEach(() => {
  logs = [];
  spyOn(process.stderr, "write").mockImplementation(((c: string) => {
    logs.push(String(c));
    return true;
  }) as never);
});
afterEach(() => {
  stopOutboxes();
  expect(logs.join("")).not.toContain(SECRET);
});

type Out = { text: string; kb: unknown };
let qn = 0;
function boot(
  file?: string,
  failSend = false,
  extra: Partial<Parameters<typeof createForms>[1]> = {},
) {
  let mid = 100;
  const sent: Out[] = [];
  const edits: (Out & { mid: number })[] = [];
  const answers: (string | undefined)[] = [];
  const net: { fail: boolean; hold?: Promise<void> } = { fail: failSend };
  const cleared: number[] = [];
  const api = {
    sendMessage: async (_c: number, text: string, o: never) => {
      if (net.fail) throw tgReject();
      await net.hold;
      sent.push({ text, kb: (o as { reply_markup?: unknown }).reply_markup });
      return { message_id: ++mid };
    },
    editMessageText: async (_c: number, m: number, text: string, o: never) => {
      edits.push({
        mid: m,
        text,
        kb: (o as { reply_markup?: unknown }).reply_markup,
      });
    },
    editMessageReplyMarkup: async (_c: number, m: number) =>
      void cleared.push(m),
    deleteMessage: async () => true,
    answerCallbackQuery: async (_: string, o?: { text?: string }) =>
      void answers.push(o?.text),
  };
  const sInfo = {
    getForumTopicIconStickers: async () => [],
    editForumTopic: async () => true,
    editMessageText: async () => true,
    sendMessage: async () => ({ message_id: 1 }),
    pinChatMessage: async () => true,
  };
  const status = createStatus(
    {
      api: sInfo as never,
      queue: {
        push: (f: () => unknown) => Promise.resolve(f()),
        size: 0,
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(sInfo, { groupChatId: GROUP }),
    },
    {
      state: emptyState(),
      save() {},
      debounceMs: 1,
      events: eventsOf(createDigest({ groupChatId: 1 })),
    },
  );
  const rings: string[] = [];
  const live = new Set<Session>();
  const f = createForms(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        size: 0,
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(api as never, { groupChatId: GROUP }),
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf({
        count: (_s: Session, k: string) => void rings.push(k),
      }),
      isLive: (s) => live.has(s),
      touch() {},
      sendInTopic: (_s, send) => send(5),
      status,
      file,
      isAlive: () => true,
      ...extra,
    },
  );
  const hello = (pid = 7) => {
    const delivered: unknown[] = [];
    const s = {
      claudePid: pid,
      sessionId: "sid",
      threadId: 5,
      conn: { send: (m: never) => delivered.push(m) },
    } as unknown as Session;
    live.add(s);
    f.rebind(s);
    return { s, delivered };
  };
  const tap = (id: string, m: number, ...rest: string[]) =>
    f.onCallback({ id: `q${++qn}`, from: { id: USER } } as never, GROUP, m, [
      "f",
      id,
      ...rest,
    ]);
  const idOf = (o: Out) =>
    (
      (o.kb as { inline_keyboard: { callback_data: string }[][] })
        .inline_keyboard[0]?.[0]?.callback_data ?? ""
    ).split(":")[1] as string;
  return {
    f,
    status,
    sent,
    edits,
    answers,
    cleared,
    rings,
    hello,
    tap,
    idOf,
    net,
  };
}

// the form id carries a random per-boot prefix
const dump = (o: Out) =>
  `${o.text}\n---\n${String(JSON.stringify(o.kb, null, 1)).replace(/"f:[0-9a-z]+:/g, '"f:ID:')}\n`;
const single = {
  question: "Quale database?",
  header: "Database",
  multiSelect: false,
  options: [
    { label: "SQLite", description: "file locale, zero setup" },
    { label: "Postgres", description: "server dedicato" },
  ],
};
const multi = {
  question: "Quali estensioni <b>?",
  header: "Extra",
  multiSelect: true,
  options: [{ label: "uno" }, { label: "due" }],
};
const longLabels = {
  question: "Quale?",
  header: "Lungo",
  multiSelect: false,
  options: [
    { label: "una etichetta molto molto lunga davvero", description: "desc" },
    { label: "altra etichetta altrettanto lunga qui" },
  ],
};

test("open: one message per question, golden look and keyboards", async () => {
  const b = boot();
  const { s } = b.hello();
  b.f.openNative(s, "toolu_1", [single, multi, longLabels]);
  await flush();
  expect(b.sent).toHaveLength(3);
  golden("native-single-desc", dump(b.sent[0] as Out));
  golden("native-multi", dump(b.sent[1] as Out));
  golden("native-long-letters", dump(b.sent[2] as Out));
  expect(b.rings).toEqual(["form"]);
  expect(b.status.waiting(s)).toBe(true); // R-141: waiting, so stuck.ts skips it
  b.f.stop();
});

test("duplicate toolUseId ignored; another id is its own form", async () => {
  const b = boot();
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  b.f.openNative(s, "t1", [single]);
  b.f.openNative(s, "t2", [multi]);
  await flush();
  expect(b.sent).toHaveLength(2);
  expect(b.idOf(b.sent[0] as Out)).not.toBe(b.idOf(b.sent[1] as Out));
  b.f.stop();
});

test("a full Telegram answer sends nothing to Claude and waits for question_end", async () => {
  const b = boot();
  const { s, delivered } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  await flush();
  expect(delivered).toEqual([]);
  expect(b.edits.at(-1)?.text).toContain("▸ a");
  expect(b.status.waiting(s)).toBe(true);
  b.f.closeNative("t1", { answers: { [single.question]: "SQLite" } });
  await flush();
  expect(b.status.waiting(s)).toBe(false);
  await b.tap(id, 101, "0", "1");
  expect(b.answers.at(-1)).toBe("già risposto");
  b.f.stop();
});

test("question_end answers closes with the terminal answers; a tap says già risposto", async () => {
  const b = boot();
  const { s, delivered } = b.hello();
  b.f.openNative(s, "t1", [single, multi]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  b.f.closeNative("t1", {
    answers: { [single.question]: "Postgres", [multi.question]: "uno, due" },
  });
  await flush();
  golden("native-closed-answered-1", dump(b.edits[0] as Out));
  golden("native-closed-answered-2", dump(b.edits[1] as Out));
  expect(b.edits.every((e) => e.kb === undefined)).toBe(true);
  await b.tap(id, 101, "0", "0");
  expect(b.answers.at(-1)).toBe("già risposto");
  expect(delivered).toEqual([]);
  b.f.stop();
});

test("question_end rejected closes annullata nel terminale; unknown id ignored", async () => {
  const b = boot();
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.closeNative("nope", { rejected: true });
  expect(b.edits).toHaveLength(0);
  b.f.closeNative("t1", { rejected: true });
  await flush();
  golden("native-closed-rejected", dump(b.edits[0] as Out));
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "0");
  expect(b.answers.at(-1)).toBe("annullata nel terminale");
  b.f.stop();
});

test("restart: native forms persist, rebind on hello, close by question_end", async () => {
  const file = join(tmpDir("fn-"), "forms.json");
  const a = boot(file);
  const { s } = a.hello();
  a.f.openNative(s, "t1", [{ ...single, question: SECRET }]);
  await flush();
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.v).toBe(1);
  expect(saved.forms[0].toolUseId).toBe("t1");
  expect(saved.forms[0].qs[0].def.descriptions).toEqual([
    "file locale, zero setup",
    "server dedicato",
  ]);
  a.f.stop();
  const b = boot(file);
  // restored and unbound: question_end of its dialog still finds it
  expect(b.f.hasNative(7, "t1")).toBe(true);
  expect(b.f.hasNative(8, "t1")).toBe(false);
  b.hello();
  expect(b.f.hasNative(7, "t1")).toBe(true);
  b.f.closeNative("t1", { rejected: true });
  expect(b.f.hasNative(7, "t1")).toBe(false);
  b.f.stop();
});

test("a pre-Phase-36 `ask` form in forms.json (no toolUseId) loads and closes «domande annullate»", async () => {
  const file = join(tmpDir("fn-"), "forms.json");
  writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      forms: [
        {
          id: "abcd1",
          pid: 7,
          sid: "sid",
          threadId: 5,
          mid: 101,
          at: 1,
          qs: [
            {
              def: { question: "q", options: ["x", "y"] },
              chosen: [],
              mid: 101,
              at: 1,
            },
          ],
        },
      ],
      pending: [],
    }),
  );
  const b = boot(file);
  const { s } = b.hello();
  await flush();
  expect(b.f.openMids(s)).toEqual([]);
  expect(b.edits.map((e) => e.mid)).toEqual([101]);
  expect(b.edits[0]?.text).toContain("domande annullate");
  expect(JSON.parse(readFileSync(file, "utf8")).forms).toEqual([]);
  b.f.stop();
});

test("a legacy form among native ones and `applied` ids: ending it keeps the rest on disk", async () => {
  const file = join(tmpDir("fn-"), "forms.json");
  const a = boot(file);
  const { s } = a.hello();
  a.f.openNative(s, "tuN", [single]);
  await flush();
  a.f.stop();
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const legacy = {
    id: "abcd1",
    pid: 7,
    sid: "sid",
    threadId: 5,
    mid: 90,
    at: 1,
    qs: [
      {
        def: { question: "q", options: ["x", "y"] },
        chosen: [],
        mid: 90,
        at: 1,
      },
    ],
  };
  writeFileSync(
    file,
    JSON.stringify({
      ...saved,
      forms: [legacy, ...saved.forms],
      pending: [{ id: "p1", pid: 7 }],
      applied: ["a1"],
    }),
  );
  const b = boot(file);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  expect(disk.forms.map((x: { toolUseId?: string }) => x.toolUseId)).toEqual([
    "tuN",
  ]);
  expect(disk.applied).toEqual(["a1"]);
  expect(disk.pending).toEqual([]);
  expect(b.f.hasNative(7, "tuN")).toBe(true);
  b.f.stop();
});

test("question after its question_end does not reopen; end-then-question", async () => {
  const b = boot();
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.closeNative("t1", { rejected: true });
  b.f.openNative(s, "t1", [single]);
  await flush();
  expect(b.sent).toHaveLength(1);
  expect(b.status.waiting(s)).toBe(false);
  b.f.stop();
});

test("question_end shows the terminal answers for every question, even over Telegram's", async () => {
  const b = boot();
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single, multi]);
  await flush();
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "0"); // Telegram says SQLite
  await flush();
  b.edits.length = 0;
  b.f.closeNative("t1", { answers: { [single.question]: "Postgres" } });
  await flush();
  const texts = b.edits.map((e) => e.text);
  expect(texts.find((t) => t.includes("Database"))).toContain(
    "risposto nel terminale: Database: Postgres",
  );
  // the second question is missing from answers: answered, no text, never annullata
  const second = texts.find((t) => t.includes("Extra")) as string;
  expect(second).toContain("→ risposto nel terminale");
  expect(second).not.toContain("annullata");
  b.f.stop();
});

test("answers keyed like Object.prototype members never throw", async () => {
  const b = boot();
  const { s } = b.hello();
  for (const k of ["constructor", "toString", "__proto__"]) {
    b.f.openNative(s, `t-${k}`, [{ ...single, question: k }]);
    await flush();
    expect(() => b.f.closeNative(`t-${k}`, { answers: {} })).not.toThrow();
  }
  await flush();
  expect(b.edits.every((e) => !e.text.includes("annullata"))).toBe(true);
  expect(
    b.edits.every((e) => e.text.includes("→ risposto nel terminale")),
  ).toBe(true);
  b.f.stop();
});

test("display cuts: question 1000, header 100, label 120, description 200, answer 300", async () => {
  const b = boot();
  const { s } = b.hello();
  const q = {
    question: "Q".repeat(1500),
    header: "H".repeat(150),
    multiSelect: false,
    options: [{ label: "L".repeat(200), description: "D".repeat(300) }],
  };
  b.f.openNative(s, "t1", [q]);
  await flush();
  const t = (b.sent[0] as Out).text;
  expect(t).toContain(`${"Q".repeat(999)}…`);
  expect(t).not.toContain("Q".repeat(1000));
  expect(t).toContain(`${"H".repeat(99)}…`);
  expect(t).toContain(`${"L".repeat(119)}…`);
  expect(t).toContain(`${"D".repeat(199)}…`);
  expect(t.length).toBeLessThan(4096);
  b.f.closeNative("t1", { answers: { [q.question]: "A".repeat(500) } });
  await flush();
  const e = (b.edits.at(-1) as Out).text;
  expect(e).toContain(`${"A".repeat(299)}…`);
  expect(e).not.toContain("A".repeat(300));
  b.f.stop();
});

test("supersede closes a native form as annullata nel terminale", async () => {
  const b = boot();
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.supersede(s);
  await flush();
  expect((b.edits.at(-1) as Out).text).toContain("→ annullata nel terminale");
  b.f.stop();
});

test("a native form that cannot be posted ends silently: Claude gets no ask_failed", async () => {
  const b = boot(undefined, true);
  const { s, delivered } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  expect(delivered).toEqual([]);
  expect(b.f.hasNative(7, "t1")).toBe(false); // ended silently; a later question_end is ignored
  b.f.stop();
});

// ---- Phase 35: press, retry, re-post, withdraw ----
const fixture = (n: string) =>
  readFileSync(join(import.meta.dir, "fixtures/dialog", n), "utf8");
function presser(res: () => PressResult = () => ({ ok: true })) {
  const calls: { kind: "answer" | "withdraw"; want: Want }[] = [];
  return {
    calls,
    answer: async (_s: Session, want: Want) => {
      calls.push({ kind: "answer", want });
      return res();
    },
    withdraw: async (_s: Session, want: Want) => {
      calls.push({ kind: "withdraw", want });
      return res();
    },
  };
}
const kbData = (o: Out) =>
  (o.kb as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard
    .flat()
    .map((b) => b.callback_data.replace(/^f:[0-9a-z]+:/, ""));

test("commit presses the keys with the right Want: single, multi, other", async () => {
  const p = presser();
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single, multi, longLabels]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "1"); // single: Postgres
  await b.tap(id, 102, "1", "0");
  await b.tap(id, 102, "1", "1");
  await b.tap(id, 102, "1", "c"); // multi: uno, due
  await flush();
  expect(p.calls).toEqual([]); // the third question is still open
  b.f.captureText(s, "altro testo", {
    chat: GROUP,
    mid: 9,
    from: { id: USER } as never,
  }); // no pending «Altro»
  await b.tap(id, 103, "2", "x");
  expect(
    b.f.captureText(s, "testo libero", {
      chat: GROUP,
      mid: 9,
      from: { id: USER } as never,
    }),
  ).toBe(true);
  await flush();
  expect(p.calls).toHaveLength(1);
  expect(p.calls[0]?.kind).toBe("answer");
  expect(p.calls[0]?.want).toEqual({
    questions: [
      {
        question: single.question,
        header: "Database",
        multiSelect: false,
        options: ["SQLite", "Postgres"],
      },
      {
        question: multi.question,
        header: "Extra",
        multiSelect: true,
        options: ["uno", "due"],
      },
      {
        question: "Quale?",
        header: "Lungo",
        multiSelect: false,
        options: longLabels.options.map((o) => o.label),
      },
    ],
    answers: [
      { kind: "options", idx: [1] },
      { kind: "options", idx: [0, 1] },
      { kind: "other", text: "testo libero" },
    ],
  });
  expect(b.sent.every((m) => !m.text.includes("non riesco"))).toBe(true); // ok posts nothing: waits for question_end
  b.f.stop();
});

test("press failure: R-135 message with Riprova and Rimanda; Riprova delivers once", async () => {
  let ok = false;
  const p = presser(() =>
    ok ? { ok: true } : { ok: false, reason: "mismatch" },
  );
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  await flush();
  expect(b.sent).toHaveLength(2);
  const warn = b.sent[1] as Out;
  golden("native-press-failed", dump(warn));
  expect(kbData(warn)).toEqual(["r", "m"]);
  ok = true;
  await b.tap(id, 102, "r");
  await flush();
  expect(p.calls).toHaveLength(2);
  expect(p.calls[1]?.want).toEqual(p.calls[0]?.want);
  expect(b.sent).toHaveLength(2); // still one warning
  b.f.stop();
});

test("Riprova after question_end already closed the form posts no second warning", async () => {
  let release: (r: PressResult) => void = () => {};
  const p = presser();
  p.answer = (_s, want) => {
    p.calls.push({ kind: "answer", want });
    return new Promise<PressResult>((r) => {
      release = r;
    });
  };
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "0");
  b.f.closeNative("t1", { answers: { [single.question]: "SQLite" } });
  release({ ok: false, reason: "no_dialog" });
  await flush();
  expect(b.sent).toHaveLength(1);
  b.f.stop();
});

test("Rimanda domande and /domande re-post the open question with the choices so far", async () => {
  const p = presser(() => ({ ok: false, reason: "timeout" }));
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single, multi]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  await b.tap(id, 102, "1", "1"); // toggled, not confirmed
  await flush();
  const n = b.sent.length;
  expect(await b.f.domande(s)).toBe(true);
  await flush();
  expect(b.sent).toHaveLength(n + 1);
  expect((b.sent.at(-1) as Out).text).toContain("Extra");
  expect(JSON.stringify((b.sent.at(-1) as Out).kb)).toContain("☑ b) due");
  expect(await b.f.domande(s)).toBe(true);
  await flush();
  expect(b.sent).toHaveLength(n + 2);
  // every question answered but the keys failed (a stale warning's button does nothing; the live one: next test)
  await b.tap(id, 102, "1", "c");
  await flush();
  const w = b.sent.length;
  await b.tap(id, b.sent.length + 100, "m"); // not the live warning
  expect(b.sent).toHaveLength(w);
  b.f.stop();
});

test("Rimanda on the warning reopens the form: all questions again, earlier choice marked, new answers pressed", async () => {
  const p = presser(() => ({ ok: false, reason: "mismatch" }));
  const file = join(tmpDir("fn-"), "forms.json");
  const b = boot(file, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single, multi]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  await b.tap(id, 102, "1", "1");
  await b.tap(id, 102, "1", "c");
  await flush();
  expect(b.sent).toHaveLength(3); // two questions + the warning (mid 103)
  await b.tap(id, 103, "m");
  await flush();
  expect(b.sent).toHaveLength(5); // every question posted again
  expect(b.sent[3]?.text).toContain("Domanda 1/2");
  expect(b.sent[3]?.text).not.toContain("risposta");
  expect(JSON.stringify(b.sent[3]?.kb)).toContain("a) SQLite ✓");
  expect(JSON.stringify(b.sent[4]?.kb)).toContain("☑ b) due");
  expect(b.cleared).toContain(103); // the old warning lost its buttons
  const saved = JSON.parse(readFileSync(file, "utf8")).forms[0].qs;
  expect(saved.every((q: { answer?: string }) => q.answer === undefined)).toBe(
    true,
  );
  b.f.stop();
});

for (const mode of ["move in flight", "re-post fails"] as const)
  test(`Rimanda with ${mode}: the old messages are answerable in place`, async () => {
    const p = presser(() => ({ ok: false, reason: "mismatch" }));
    const b = boot(undefined, false, { press: p });
    const { s } = b.hello();
    b.f.openNative(s, "t1", [single]);
    await flush();
    const id = b.idOf(b.sent[0] as Out);
    await b.tap(id, 101, "0", "0");
    await flush(); // warning, mid 102
    let release: () => void = () => {};
    if (mode === "move in flight")
      b.net.hold = new Promise((r) => {
        release = r;
      });
    else b.net.fail = true;
    await b.tap(id, 102, "m");
    await flush();
    const last = b.edits.filter((e) => e.mid === 101).at(-1);
    expect(JSON.stringify(last?.kb)).toContain("a) SQLite ✓");
    await b.tap(id, 101, "0", "1"); // accepted: the new answer is pressed
    await flush();
    expect(p.calls).toHaveLength(2);
    expect(p.calls[1]?.want.answers).toEqual([{ kind: "options", idx: [1] }]);
    release();
    b.net.hold = undefined;
    await flush();
    b.f.stop();
  });

test("a late warning's Riprova while questions are open presses nothing; new answers press the new answers", async () => {
  const p = presser(() => ({ ok: false, reason: "mismatch" }));
  let calls = 0;
  let land: () => void = () => {};
  const b = boot(undefined, false, {
    press: p,
    // the second warning is held back, as a slow queue would
    sendInTopic: (_s, send) =>
      ++calls === 2
        ? new Promise((r) => {
            land = () => r(send(5));
          })
        : send(5),
  });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  await flush(); // warning 1 (mid 102)
  await b.tap(id, 102, "r"); // press fails again: warning 2 is held back
  await flush();
  await b.tap(id, 102, "m"); // reopen: questions posted again (mid 103)
  await flush();
  land(); // the late warning lands with live buttons (mid 104)
  await flush();
  expect(b.cleared).toContain(104); // the late warning has no live buttons
  await b.tap(id, 104, "r");
  expect(p.calls).toHaveLength(2); // nothing pressed: a question is open
  await b.tap(id, 103, "0", "1"); // the new answer: Postgres
  await flush();
  expect(p.calls).toHaveLength(3);
  expect(p.calls[2]?.want.answers).toEqual([{ kind: "options", idx: [1] }]);
  b.f.stop();
});

test("/domande: none open is false; a dialog on the pane builds a form that question_end closes", async () => {
  let pane = fixture("F-idle-80.txt");
  const b = boot(undefined, false, {
    press: presser(),
    pane: async () => pane,
  });
  const { s } = b.hello();
  expect(await b.f.domande(s)).toBe(false);
  pane = fixture("A-initial-80.txt");
  expect(await b.f.domande(s)).toBe(true);
  await flush();
  expect(b.sent).toHaveLength(1);
  const t = (b.sent[0] as Out).text;
  expect(t).toContain("Pick a color?");
  expect(t).toContain("warm red");
  expect(b.f.hasNative(7, "any")).toBe(true);
  b.f.closeNative("any", { answers: { "Pick a color?": "Red" } }, 7);
  await flush();
  expect(b.f.hasNative(7, "any")).toBe(false);
  expect((b.edits.at(-1) as Out).text).toContain("risposto nel terminale");
  b.f.stop();
});

test("withdraw: Escape first, then the reason is typed as the next prompt once the box is back", async () => {
  const p = presser();
  const typed: string[] = [];
  let tries = 0;
  const b = boot(undefined, false, {
    press: p,
    sleep: async () => {},
    type: async (_s, text) => {
      if (++tries === 1) return { ok: false, reason: "not_ready" };
      typed.push(text);
      return { ok: true };
    },
  });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "d");
  await flush();
  expect(p.calls.map((c) => c.kind)).toEqual(["withdraw"]);
  expect(b.sent.at(-1)?.text).toBe("motivo? (facoltativo)");
  expect(
    b.f.captureText(s, "nessuna va bene", {
      chat: GROUP,
      mid: 9,
      from: { id: USER } as never,
    }),
  ).toBe(true);
  await flush();
  expect(typed).toEqual(["ritirato: nessuna va bene"]);
  b.f.stop();
});

test("withdraw that cannot press Escape: warning without Riprova, the form stays open", async () => {
  const b = boot(undefined, false, {
    press: presser(() => ({ ok: false, reason: "mismatch" })),
  });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "d");
  await flush();
  expect(kbData(b.sent.at(-1) as Out)).toEqual(["m"]);
  expect(b.cleared).not.toContain(102); // it keeps its «Rimanda domande» button
  expect(b.f.hasNative(7, "t1")).toBe(true);
  b.f.stop();
});

test("/annulla on a native form withdraws it through Escape", async () => {
  const p = presser();
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  expect(b.f.withdrawOpen(s, { mid: 1, from: undefined })).toBe(true);
  await flush();
  expect(p.calls.map((c) => c.kind)).toEqual(["withdraw"]);
  b.f.stop();
});

// ---- Phase 35 fix round ----
const color = {
  question: "Pick a color?",
  header: "Color",
  multiSelect: false,
  options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }],
};
const ctl = (b: ReturnType<typeof boot>, s: Session, text: string) =>
  b.f.captureText(s, text, {
    chat: GROUP,
    mid: 9,
    from: { id: USER } as never,
  });

test("a pane-built form survives a restart and question_end of its chat closes it", async () => {
  const file = join(tmpDir("fn-"), "forms.json");
  const a = boot(file, false, {
    pane: async () => fixture("A-initial-80.txt"),
  });
  const { s } = a.hello();
  expect(await a.f.domande(s)).toBe(true);
  await flush();
  a.f.stop();
  const b = boot(file);
  expect(b.f.hasNative(7, "toolu_other")).toBe(true);
  b.hello();
  b.f.closeNative("toolu_other", { rejected: true }, 7);
  expect(b.f.hasNative(7, "toolu_other")).toBe(false);
  b.f.stop();
});

test("question_end closes the form with its own id, not an older pane-built one", async () => {
  const b = boot(undefined, false, {
    pane: async () => fixture("A-initial-80.txt"),
  });
  const { s } = b.hello();
  await b.f.domande(s);
  b.f.openNative(s, "t2", [single]);
  await flush();
  b.f.closeNative("t2", { rejected: true }, 7);
  expect(b.f.hasNative(7, "zz")).toBe(true); // the pane form is still there
  b.f.stop();
});

test("successful press: sent state on the form, Riprova buttons dead, /domande re-posts without a warning", async () => {
  const p = presser();
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "0");
  await flush();
  expect(b.edits.at(-1)?.text).toContain("inviato al terminale");
  const n = b.sent.length;
  expect(await b.f.domande(s)).toBe(true);
  await flush();
  expect(b.sent).toHaveLength(n + 1);
  expect(b.sent.at(-1)?.text).toContain("inviato al terminale");
  expect(b.sent.every((m) => !m.text.includes("non riesco"))).toBe(true);
  b.f.stop();
});

test("while the keys are pressed: /domande and Ritira say invio in corso", async () => {
  const p = presser();
  p.answer = () => new Promise<PressResult>(() => {});
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  expect(await b.f.domande(s)).toBe("busy");
  await b.tap(id, 101, "w");
  expect(b.answers.at(-1)).toContain("invio in corso");
  b.f.stop();
});

test("/domande on a multi-tab dialog (even its review screen) says so", async () => {
  const b = boot(undefined, false, {
    pane: async () => fixture("B-review-80.txt"),
  });
  const { s } = b.hello();
  expect(await b.f.domande(s)).toBe("multi");
  b.f.stop();
});

test("Riprova on a restored (unbound) form waits for its chat", async () => {
  const file = join(tmpDir("fn-"), "forms.json");
  const a = boot(file);
  const { s } = a.hello();
  a.f.openNative(s, "t1", [single]);
  await flush();
  const id = a.idOf(a.sent[0] as Out);
  a.f.stop();
  const b = boot(file);
  await b.tap(id, 999, "r");
  expect(b.answers.at(-1)).toBe("riprova tra poco");
  b.f.stop();
});

test("a Riprova tap on an old warning (not the live one) is inactive", async () => {
  const p = presser(() => ({ ok: false, reason: "mismatch" }));
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  const id = b.idOf(b.sent[0] as Out);
  await b.tap(id, 101, "0", "0");
  await flush();
  await b.tap(id, 777, "r");
  expect(p.calls).toHaveLength(1);
  b.f.stop();
});

async function restored(pane: string, res: () => PressResult) {
  const file = join(tmpDir("fn-"), "forms.json");
  const a = boot(file);
  const { s } = a.hello();
  a.f.openNative(s, "t1", [color]);
  await flush();
  const id = a.idOf(a.sent[0] as Out);
  a.f.stop();
  const p = presser(res);
  const b = boot(file, false, { press: p, pane: async () => pane });
  await b.tap(id, 101, "0", "0"); // answered while unbound: nothing pressed yet
  await flush();
  expect(p.calls).toEqual([]);
  b.hello();
  await flush();
  return { b, p };
}

test("rebind of an answered form presses when the pane still shows its dialog", async () => {
  const { b, p } = await restored(fixture("A-initial-80.txt"), () => ({
    ok: true,
  }));
  expect(p.calls).toHaveLength(1);
  b.f.stop();
});

test("rebind: the dialog is gone from the pane = no press, form ends quietly", async () => {
  const { b, p } = await restored(fixture("F-idle-80.txt"), () => ({
    ok: true,
  }));
  expect(p.calls).toEqual([]);
  expect(b.f.hasNative(7, "t1")).toBe(false);
  expect(b.sent.every((m) => !m.text.includes("non riesco"))).toBe(true);
  b.f.stop();
});

test("rebind: press says no_dialog = ends quietly, no warning", async () => {
  const { b, p } = await restored(fixture("A-initial-80.txt"), () => ({
    ok: false,
    reason: "no_dialog",
  }));
  expect(p.calls).toHaveLength(1);
  expect(b.f.hasNative(7, "t1")).toBe(false);
  expect(b.sent.every((m) => !m.text.includes("non riesco"))).toBe(true);
  b.f.stop();
});

test("«Altro» text the terminal would refuse is not recorded; the user is asked again", async () => {
  const p = presser();
  const b = boot(undefined, false, { press: p });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  await b.tap(b.idOf(b.sent[0] as Out), 101, "0", "x");
  expect(ctl(b, s, "👩‍💻 dev")).toBe(true);
  await flush();
  expect(p.calls).toEqual([]);
  expect(b.sent.at(-1)?.text).toContain("risposta non valida");
  expect(ctl(b, s, "x".repeat(701))).toBe(true);
  expect(p.calls).toEqual([]);
  expect(ctl(b, s, "va bene")).toBe(true);
  await flush();
  expect(p.calls[0]?.want.answers).toEqual([
    { kind: "other", text: "va bene" },
  ]);
  b.f.stop();
});

test("withdraw: Escape ok but question_end closed the form first: the reason is still typed, with phoneTyping", async () => {
  const typed: string[] = [];
  const typing: boolean[] = [];
  let release: (r: PressResult) => void = () => {};
  const p = presser();
  p.withdraw = () => new Promise<PressResult>((r) => (release = r));
  const b = boot(undefined, false, {
    press: p,
    sleep: async () => {},
    phoneTyping: (_s, on) => void typing.push(on),
    type: async (_s, t) => (typed.push(t), { ok: true }),
  });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  expect(b.f.withdrawOpen(s, { mid: 1, from: undefined }, "motivo")).toBe(true);
  b.f.closeNative("t1", { rejected: true });
  release({ ok: true });
  await flush();
  expect(typed).toEqual(["ritirato: motivo"]);
  expect(typing).toEqual([true]);
  b.f.stop();
});

test("reason typing stops when the text was left in the input box", async () => {
  const typed: string[] = [];
  const b = boot(undefined, false, {
    press: presser(),
    sleep: async () => {},
    type: async (_s, t) => (
      typed.push(t), { ok: false, reason: "dialog", leftInInput: true }
    ),
  });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.withdrawOpen(s, { mid: 1, from: undefined }, "r");
  await flush();
  expect(typed).toHaveLength(1);
  b.f.stop();
});

test("withdraw reason: typed cut to 600 characters after «ritirato: »", async () => {
  const typed: string[] = [];
  const b = boot(undefined, false, {
    press: presser(),
    sleep: async () => {},
    type: async (_s, t) => (typed.push(t), { ok: true }),
  });
  const { s } = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  const long = SECRET + "x".repeat(700);
  b.f.withdrawOpen(s, { mid: 1, from: undefined }, long);
  await flush();
  expect(typed).toEqual([`ritirato: ${long.slice(0, 600)}`]);
  b.f.stop();
});

test("withdraw reason: a notice in the topic when it never goes in, no reason text logged", async () => {
  for (const leftInInput of [false, true]) {
    const typed: string[] = [];
    const b = boot(undefined, false, {
      press: presser(),
      sleep: async () => {},
      type: async (_s, t) => (
        typed.push(t),
        leftInInput
          ? { ok: false, reason: "dialog", leftInInput: true }
          : { ok: false, reason: "not_ready" }
      ),
    });
    const { s } = b.hello();
    b.f.openNative(s, "t1", [single]);
    await flush();
    b.f.withdrawOpen(s, { mid: 1, from: undefined }, SECRET);
    await flush();
    expect(typed).toHaveLength(leftInInput ? 1 : 10); // retries exhausted / left in the box
    expect(b.sent.at(-1)?.text).toContain("motivo non inviato");
    expect(logs.join("")).toContain("router.form_reason_failed");
    b.f.stop();
  }
});
