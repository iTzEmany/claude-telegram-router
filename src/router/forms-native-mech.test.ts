// Mechanics of native forms (Phase 36 port of the `ask`-era coverage): restart/rebind, applied ids, moves and give-up,
// withdraw reason flow, «Altro», Conferma edges, 4096 fit. Fake timers and a fake clock only; no channel delivery to
// Claude exists any more: a complete form calls the presser (stubbed here).
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visibleLength } from "../shared/text.ts";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox, tgReject } from "../test/outbox-kit.ts";
import { GROUP, USER } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import type { Want } from "./press.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
let logs: string[];
beforeEach(() => {
  jest.useFakeTimers();
  logs = [];
  spyOn(process.stderr, "write").mockImplementation(((c: string) => {
    logs.push(String(c));
    return true;
  }) as never);
});
afterEach(() => jest.useRealTimers());
const logged = (ev: string) => logs.filter((l) => l.includes(ev)).length;

type Call = {
  method: string;
  mid?: number;
  opts?: any;
  text?: string;
  ret?: number;
  args: any[];
};
type O = {
  failSend?: (n: number) => boolean;
  gateSend?: (n: number) => Promise<void> | undefined;
  gateDelete?: () => Promise<void> | undefined;
  failDelete?: boolean;
  queueSize?: number;
  bumpMs?: number;
  defaultGap?: boolean;
  pressOk?: boolean;
  base?: number;
};
let qn = 0;
function boot(file: string, t = { now: 1_000 }, o: O = {}) {
  let mid = o.base ?? 100;
  let sends = 0;
  const calls: Call[] = [];
  const presses: Want[] = [];
  const withdraws: Want[] = [];
  const types: string[] = [];
  const rec =
    (method: string) =>
    async (...a: any[]) => {
      calls.push({
        method,
        mid: a[1],
        opts: method === "editMessageText" ? a[3] : a[2],
        text: a[2],
        args: a,
      });
      if (method === "deleteMessage") {
        await o.gateDelete?.();
        if (o.failDelete) throw tgReject();
      }
      return true;
    };
  const api = {
    sendMessage: async (...a: any[]) => {
      const c: Call = {
        method: "sendMessage",
        opts: a[2],
        text: a[1],
        args: a,
      };
      calls.push(c);
      const n = sends++;
      await o.gateSend?.(n);
      if (o.failSend?.(n)) throw tgReject();
      c.ret = ++mid;
      return { message_id: mid };
    },
    editMessageText: rec("editMessageText"),
    editMessageReplyMarkup: rec("editMessageReplyMarkup"),
    deleteMessage: rec("deleteMessage"),
    answerCallbackQuery: rec("answerCallbackQuery"),
  };
  const live = new Set<Session>();
  const f = createForms(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        get size() {
          return o.queueSize ?? 0;
        },
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(api as never, { groupChatId: GROUP }),
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: (s) => live.has(s),
      touch() {},
      sendInTopic: (_s, send) => send(5),
      now: () => t.now,
      file,
      isAlive: () => true,
      bumpMs: o.bumpMs ?? 0,
      moveGapMs: o.defaultGap ? undefined : 0,
      press: {
        answer: async (_s, w) => {
          presses.push(w);
          return o.pressOk === false
            ? { ok: false, reason: "tmux" }
            : { ok: true };
        },
        withdraw: async (_s, w) => {
          withdraws.push(w);
          return { ok: true };
        },
      },
      type: async (_s, text) => {
        types.push(text);
        return { ok: true };
      },
      sleep: async () => {},
    },
  );
  const hello = (pid = 7, sid = "sid") => {
    const s = {
      claudePid: pid,
      sessionId: sid,
      threadId: 5,
      conn: { send() {} },
    } as unknown as Session;
    live.add(s);
    f.rebind(s);
    return s;
  };
  const tapData = (data: string, m: number, id = `c${++qn}`) =>
    f.onCallback(
      { id, from: { id: USER, username: "u" } } as never,
      GROUP,
      m,
      data.split(":"),
    );
  const sent = () => calls.filter((c) => c.method === "sendMessage");
  const edits = () => calls.filter((c) => c.method === "editMessageText");
  const dels = () =>
    calls.filter((c) => c.method === "deleteMessage").map((c) => c.mid);
  const cleared = () =>
    calls
      .filter((c) => c.method === "editMessageReplyMarkup")
      .map((c) => c.mid);
  const said = () =>
    calls
      .filter((c) => c.method === "answerCallbackQuery")
      .map((c) => c.args[1]?.text as string | undefined);
  const adv = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    await flush();
  };
  return {
    f,
    calls,
    hello,
    tapData,
    t,
    live,
    presses,
    withdraws,
    types,
    sent,
    edits,
    dels,
    cleared,
    said,
    adv,
  };
}
type B = ReturnType<typeof boot>;

const Q = (n: number, multi = false) => ({
  question: `D${n}`,
  header: "H",
  multiSelect: multi,
  options: [{ label: "uno" }, { label: "due" }],
});
const kbOf = (c: Call | undefined) =>
  (
    (c?.opts?.reply_markup?.inline_keyboard ?? []) as {
      text: string;
      callback_data: string;
      style?: string;
    }[][]
  ).flat();
const btn = (c: Call | undefined, text: string) =>
  kbOf(c).find((b) => b.text.includes(text));
const data = (c: Call | undefined, text: string) =>
  btn(c, text)?.callback_data as string;
const formId = (c: Call | undefined) =>
  (kbOf(c)[0]?.callback_data ?? "").split(":")[1] as string;
const fresh = () => join(tmpDir("fm-"), "forms.json");
const META = { chat: GROUP, mid: 1, from: { id: USER } } as never;

/** A saved forms.json with one native form of `qs`, edited by `edit` (the JSON is what a router would have left). */
async function seed(
  qs: ReturnType<typeof Q>[],
  edit?: (f: any) => void,
  file = fresh(),
) {
  const a = boot(file);
  const s = a.hello();
  a.f.openNative(s, "t1", qs);
  await flush();
  a.f.stop();
  const d = JSON.parse(readFileSync(file, "utf8"));
  edit?.(d.forms[0]);
  writeFileSync(file, JSON.stringify(d));
  return { file, a };
}

test("applied ids survive a crash: a re-delivered multiSelect tap does not flip back", async () => {
  const file = fresh();
  const a = boot(file);
  a.f.openNative(a.hello(), "t1", [Q(1, true)]);
  await flush();
  const m = a.sent()[0] as Call;
  const d = data(m, "a) uno");
  await a.tapData(d, m.ret as number, "dup");
  a.f.stop();
  const b = boot(file);
  b.hello();
  await b.tapData(d, m.ret as number, "dup");
  expect(b.edits()).toHaveLength(0);
  expect(JSON.parse(readFileSync(file, "utf8")).forms[0].qs[0].chosen).toEqual([
    0,
  ]);
  b.f.stop();
});

test("hello with another sessionId (/clear while down) ends the form; the same one rebinds", async () => {
  const { file } = await seed([Q(1)]);
  const same = boot(file);
  same.hello();
  expect(same.f.hasNative(7, "t1")).toBe(true);
  same.f.stop();
  const b = boot(file);
  b.hello(7, "other");
  await flush();
  expect(b.f.hasNative(7, "t1")).toBe(false);
  expect(b.edits()[0]?.text).toContain("domande annullate");
  expect(JSON.parse(readFileSync(file, "utf8")).forms).toEqual([]);
  b.f.stop();
});

test("a multiSelect tick made before a restart survives and is pressed on Conferma", async () => {
  const file = fresh();
  const a = boot(file);
  a.f.openNative(a.hello(), "t1", [Q(1, true)]);
  await flush();
  const m = a.sent()[0] as Call;
  await a.tapData(data(m, "b) due"), m.ret as number);
  a.f.stop();
  const b = boot(file);
  b.hello();
  await b.tapData(data(m, "Conferma"), m.ret as number);
  await flush();
  expect(b.presses[0]?.answers).toEqual([{ kind: "options", idx: [1] }]);
  b.f.stop();
});

test("a restored form with a never-posted question: both are posted after hello, the old one deleted", async () => {
  const { file } = await seed([Q(1), Q(2)], (f) => {
    f.qs[1].mid = undefined;
    f.qs[1].at = undefined;
  });
  const b = boot(file, { now: 1_000 }, { base: 200 });
  b.hello();
  await b.adv(5);
  expect(b.sent()).toHaveLength(2);
  expect(b.dels()).toEqual([101]);
  expect(
    JSON.parse(readFileSync(file, "utf8")).forms[0].qs.every(
      (q: any) => q.mid > 102,
    ),
  ).toBe(true);
  b.f.stop();
});

test("a v1 file (one shared message): first move gives each open question its own message, deletes the shared one once", async () => {
  const { file } = await seed([Q(1), Q(2)], (f) => {
    for (const q of f.qs) {
      q.mid = undefined;
      q.at = undefined;
    }
  });
  const b = boot(file, { now: 1_000 }, { base: 200 });
  b.hello();
  await b.adv(5);
  expect(b.sent()).toHaveLength(2);
  expect(b.dels()).toEqual([101]);
  b.f.stop();
});

test("unwritable forms.json: one log event, the form keeps working in memory", async () => {
  const b = boot(tmpDir("fm-")); // a directory: the rename fails
  const s = b.hello();
  b.f.openNative(s, "t1", [Q(1), Q(2)]);
  await flush();
  const [m1, m2] = b.sent();
  await b.tapData(data(m1, "a) uno"), m1?.ret as number);
  await b.tapData(data(m2, "a) uno"), m2?.ret as number);
  await flush();
  expect(logged("forms_save_error")).toBe(1);
  expect(b.presses).toHaveLength(1);
  b.f.stop();
});

test("a send that fails in the middle of a move deletes the copies already sent; the old messages keep working", async () => {
  const b = boot(fresh(), { now: 1_000 }, { failSend: (n) => n === 3 });
  b.f.openNative(b.hello(), "t1", [Q(1), Q(2)]);
  await flush();
  b.f.posted(5);
  await b.adv(5);
  expect(b.dels()).toEqual([103]);
  expect(logged("form_bump_failed")).toBe(1);
  const m1 = b.sent()[0] as Call;
  await b.tapData(data(m1, "a) uno"), m1.ret as number);
  expect(b.said().at(-1)).toBe("registrato");
  b.f.stop();
});

test("a question that never lands: five retries, then it is withdrawn and «Ritira tutto» moves up", async () => {
  const { file } = await seed([Q(1), Q(2)], (f) => {
    f.qs[1].mid = undefined;
    f.qs[1].at = undefined;
  });
  const b = boot(file, { now: 1_000 }, { failSend: () => true });
  b.hello();
  for (let i = 0; i < 12; i++) await b.adv(5);
  expect(b.sent()).toHaveLength(6); // first try + 5 retries
  expect(logged("form_bump_failed")).toBe(6);
  const last = b
    .edits()
    .filter((e) => e.mid === 101)
    .at(-1);
  expect(btn(last, "Ritira tutto")).toBeDefined();
  expect(b.f.hasNative(7, "t1")).toBe(true);
  b.f.stop();
});

test("give-up with every other question answered: the keys are pressed at once", async () => {
  const { file } = await seed([Q(1), Q(2)], (f) => {
    f.qs[0].answer = "a";
    f.qs[0].shown = "a";
    f.qs[0].chosen = [0];
    f.qs[1].mid = undefined;
    f.qs[1].at = undefined;
  });
  const b = boot(file, { now: 1_000 }, { failSend: () => true });
  b.hello();
  await b.adv(5);
  expect(b.presses).toHaveLength(1);
  b.f.stop();
});

test("a busy queue defers a move, but at most 60 s", async () => {
  const o: O = { bumpMs: 1000, queueSize: 1 };
  const b = boot(fresh(), { now: 1_000 }, o);
  b.f.openNative(b.hello(), "t1", [Q(1)]);
  await flush();
  b.f.posted(5);
  await b.adv(1000);
  await b.adv(1000);
  expect(b.sent()).toHaveLength(1);
  b.t.now += 61_000;
  await b.adv(1000);
  expect(b.sent()).toHaveLength(2);
  b.f.stop();
});

test("default gap is 20 s: a second move waits for it", async () => {
  const b = boot(
    fresh(),
    { now: 10_000_000 },
    { bumpMs: 1500, defaultGap: true },
  );
  b.f.openNative(b.hello(), "t1", [Q(1)]);
  await flush();
  b.f.posted(5);
  await b.adv(1500);
  expect(b.sent()).toHaveLength(2);
  b.f.posted(5);
  await b.adv(19_000);
  expect(b.sent()).toHaveLength(2);
  await b.adv(1_000);
  expect(b.sent()).toHaveLength(3);
  b.f.stop();
});

test("a tap on the old message while its copies are in flight still answers, and the new copy shows it", async () => {
  const o: O = {};
  const b = boot(fresh(), { now: 1_000 }, o);
  b.f.openNative(b.hello(), "t1", [Q(1), Q(2)]);
  await flush();
  const [m1] = b.sent();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  o.gateSend = (n) => (n === 2 ? gate : undefined);
  b.f.posted(5);
  await b.adv(5);
  await b.tapData(data(m1, "a) uno"), m1?.ret as number);
  expect(b.said().at(-1)).toBe("registrato");
  release();
  await flush();
  const newMid = b.sent()[2]?.ret;
  expect(
    b
      .edits()
      .some((e) => e.mid === newMid && String(e.text).includes("risposta")),
  ).toBe(true);
  b.f.stop();
});

test("a tap on the old message between the mid switch and its delete still answers", async () => {
  const o: O = {};
  const b = boot(fresh(), { now: 1_000 }, o);
  b.f.openNative(b.hello(), "t1", [Q(1), Q(2)]);
  await flush();
  const [m1, m2] = b.sent();
  const release: (() => void)[] = []; // one delete per old message
  o.gateDelete = () =>
    new Promise<void>((r) => {
      release.push(r);
    });
  b.f.posted(5);
  await b.adv(5);
  await b.tapData(data(m1, "a) uno"), m1?.ret as number);
  await b.tapData(data(m2, "a) uno"), m2?.ret as number);
  expect(b.said().slice(-1)).toEqual(["inviato"]);
  expect(b.presses).toHaveLength(1);
  for (let i = 0; i < 3; i++) {
    for (const r of release.splice(0)) r(); // the outbox runs a topic's deletes one after the other
    await flush();
  }
  b.f.stop();
});

test("a failed delete clears the old keyboard", async () => {
  const b = boot(fresh(), { now: 1_000 }, { failDelete: true });
  b.f.openNative(b.hello(), "t1", [Q(1)]);
  await flush();
  b.f.posted(5);
  await b.adv(5);
  expect(b.cleared()).toContain(101);
  b.f.stop();
});

test("a completed form does not move; closing it with a bump pending leaves no timer", async () => {
  const b = boot(fresh());
  const s = b.hello();
  b.f.openNative(s, "t1", [Q(1)]);
  await flush();
  const base = jest.getTimerCount();
  const m = b.sent()[0] as Call;
  await b.tapData(data(m, "a) uno"), m.ret as number);
  await flush();
  b.f.posted(5);
  await b.adv(5);
  expect(b.sent()).toHaveLength(1);
  b.f.openNative(s, "t2", [Q(2)]);
  await flush();
  b.f.posted(5);
  b.f.closeNative("t2", { rejected: true });
  b.f.closeNative("t1", { rejected: true });
  expect(jest.getTimerCount()).toBe(base);
  b.f.stop();
});

test("a v1 form older than 48 h gets a silent reminder, not a delete; it is saved with the form", async () => {
  const { file } = await seed([Q(1), Q(2)], (f) => {
    for (const q of f.qs) {
      q.mid = undefined;
      q.at = undefined;
    }
  });
  const b = boot(file, { now: 1_000_000_000 });
  b.hello();
  await b.adv(5);
  expect(b.sent()).toHaveLength(1);
  expect(b.sent()[0]?.text).toContain("2 domande aperte");
  expect(b.dels()).toEqual([]);
  expect(JSON.parse(readFileSync(file, "utf8")).forms[0].rem.mid).toBe(
    b.sent()[0]?.ret,
  );
  b.f.stop();
});

// withdraw reason flow
async function withdrawn(b: B, toolUseId = "t1") {
  const s = b.hello();
  b.f.openNative(s, toolUseId, [Q(1)]);
  await flush();
  const m = b.sent().at(-1) as Call;
  await b.tapData(data(m, "Ritira tutto"), m.ret as number);
  await flush();
  const prompt = b.sent().at(-1) as Call;
  return { s, m, prompt, salta: data(prompt, "salta") };
}

test("withdraw: «salta» ends without a reason; a second tap says modulo chiuso", async () => {
  const b = boot(fresh());
  const { prompt, salta } = await withdrawn(b);
  expect(prompt.text).toBe("motivo? (facoltativo)");
  await b.tapData(salta, prompt.ret as number);
  await b.tapData(salta, prompt.ret as number);
  expect(b.said().slice(-2)).toEqual([undefined, "modulo chiuso"]);
  expect(b.types).toEqual([]);
  expect(b.cleared()).toContain(prompt.ret);
  b.f.stop();
});

test("withdraw: a question-level :s is not «salta»: the reason typed later still counts", async () => {
  const b = boot(fresh());
  const { m, s, prompt } = await withdrawn(b);
  await b.tapData(`f:${formId(m)}:0:s`, m.ret as number);
  expect(b.said().at(-1)).toBe("modulo chiuso");
  expect(b.f.captureText(s, "perché no", META)).toBe(true);
  await flush();
  expect(b.types).toEqual(["ritirato: perché no"]);
  expect(prompt.ret).toBeDefined();
  b.f.stop();
});

test("withdraw: the reason wait ends plain after the TTL", async () => {
  const b = boot(fresh());
  const { s, prompt } = await withdrawn(b);
  await b.adv(600_000);
  expect(b.cleared()).toContain(prompt.ret);
  expect(b.f.captureText(s, "tardi", META)).toBe(false);
  expect(b.types).toEqual([]);
  b.f.stop();
});

test("withdraw: a disconnected chat retries every 5 s and stops at RETRY_MAX", async () => {
  const b = boot(fresh());
  const { s, prompt } = await withdrawn(b);
  b.live.delete(s);
  await b.adv(600_000);
  await b.adv(5_000 * 118);
  expect(logged("form_withdraw_expired")).toBe(0);
  await b.adv(5_000 * 3);
  expect(logged("form_withdraw_expired")).toBe(1);
  expect(b.cleared()).toContain(prompt.ret);
  b.f.stop();
});

test("withdraw: a chat that reconnects before RETRY_MAX ends the wait normally", async () => {
  const b = boot(fresh());
  const { s, prompt } = await withdrawn(b);
  b.live.delete(s);
  await b.adv(600_000);
  b.live.add(s);
  await b.adv(5_000);
  expect(b.cleared()).toContain(prompt.ret);
  expect(logged("form_withdraw_expired")).toBe(0);
  b.f.stop();
});

test("drop() clears a withdraw's wait", async () => {
  const b = boot(fresh());
  const { s } = await withdrawn(b);
  await b.adv(500); // the outbox journal's sync timer is done
  const before = jest.getTimerCount();
  b.f.drop(s);
  expect(jest.getTimerCount()).toBeLessThan(before);
  b.f.stop();
});

test("a second withdraw ends the first one's wait; the reason goes to the second", async () => {
  const b = boot(fresh());
  const { s, prompt: pA } = await withdrawn(b, "tA");
  b.f.openNative(s, "tB", [Q(2)]);
  await flush();
  const mB = b.sent().at(-1) as Call;
  await b.tapData(data(mB, "Ritira tutto"), mB.ret as number);
  await flush();
  expect(b.cleared()).toContain(pA.ret);
  expect(b.f.captureText(s, "why", META)).toBe(true);
  await flush();
  expect(b.types).toEqual(["ritirato: why"]);
  b.f.stop();
});

test("/annulla <text> skips the prompt and types the reason", async () => {
  const b = boot(fresh());
  const s = b.hello();
  b.f.openNative(s, "t1", [Q(1)]);
  await flush();
  expect(
    b.f.withdrawOpen(s, { mid: 1, from: { id: USER } as never }, "stanco"),
  ).toBe(true);
  await flush();
  expect(b.withdraws).toHaveLength(1);
  expect(b.sent().some((c) => c.text === "motivo? (facoltativo)")).toBe(false);
  expect(b.types).toEqual(["ritirato: stanco"]);
  b.f.stop();
});

// «Altro»
async function altro(b: B, qs = [Q(1)]) {
  const s = b.hello();
  b.f.openNative(s, "t1", qs);
  await flush();
  const m = b.sent()[0] as Call;
  await b.tapData(data(m, "Altro"), m.ret as number);
  await flush();
  return { s, m };
}

test("«Altro»: a force_reply prompt, the answer is shown on its question and pressed", async () => {
  const b = boot(fresh());
  const { s, m } = await altro(b);
  const p = b.sent().at(-1) as Call;
  expect(p.text).toBe("scrivi la risposta alla domanda 1");
  expect(p.opts.reply_markup).toEqual({ force_reply: true });
  expect(b.f.captureText(s, "mia risposta", META)).toBe(true);
  await flush();
  expect(
    b
      .edits()
      .some((e) => e.mid === m.ret && String(e.text).includes("mia risposta")),
  ).toBe(true);
  expect(b.presses[0]?.answers).toEqual([
    { kind: "other", text: "mia risposta" },
  ]);
  b.f.stop();
});

test("«Altro» expires after 10 minutes", async () => {
  const b = boot(fresh());
  const { s } = await altro(b);
  b.t.now += 600_001;
  expect(b.f.captureText(s, "tardi", META)).toBe(false);
  expect(b.presses).toHaveLength(0);
  b.f.stop();
});

test("«Altro»: the longest text the terminal takes is whole and fits 4096; a longer one is asked again", async () => {
  const b = boot(fresh());
  const { s, m } = await altro(b);
  expect(b.f.captureText(s, "x".repeat(1500), META)).toBe(true);
  await flush();
  expect(b.sent().at(-1)?.text).toContain("risposta non valida");
  expect(b.presses).toHaveLength(0);
  const long = "&".repeat(700);
  expect(b.f.captureText(s, long, META)).toBe(true);
  await flush();
  const e = b.edits().find((x) => x.mid === m.ret);
  expect(String(e?.text)).toContain(long.replace(/&/g, "&amp;"));
  expect(visibleLength(String(e?.text))).toBeLessThanOrEqual(4096);
  b.f.stop();
});

test("«Altro»: empty text is not consumed; a letter after «Altro» answers and the late text is ignored", async () => {
  const b = boot(fresh());
  const { s, m } = await altro(b);
  expect(b.f.captureText(s, " \n ", META)).toBe(false);
  await altro(b); // pending again (a second form is not needed: the same topic)
  await b.tapData(data(m, "a) uno"), m.ret as number);
  await flush();
  expect(b.presses).toHaveLength(1);
  expect(b.f.captureText(s, "zzz", META)).toBe(false);
  b.f.stop();
});

// Conferma
test("Conferma confirms only its own question, leaves a single-select open, is green; an empty one refuses", async () => {
  const b = boot(fresh());
  b.f.openNative(b.hello(), "t1", [Q(1, true), Q(2)]);
  await flush();
  const [m0, m1] = b.sent() as Call[];
  expect(btn(m0, "Conferma")?.style).toBe("success");
  const conf = data(m0, "Conferma");
  const n = b.edits().length;
  await b.tapData(conf, m0?.ret as number);
  expect(b.said().at(-1)).toBe("scegli almeno un'opzione");
  expect(b.edits()).toHaveLength(n);
  await b.tapData(data(m0, "a) uno"), m0?.ret as number);
  await b.tapData(conf, m0?.ret as number);
  expect(b.said().at(-1)).toBe("registrato");
  expect(b.presses).toHaveLength(0);
  await b.tapData(
    `${conf.split(":").slice(0, 2).join(":")}:1:c`,
    m1?.ret as number,
  ); // Conferma on a single-select
  expect(b.edits().filter((e) => e.mid === m1?.ret)).toHaveLength(0);
  await b.tapData(data(m1, "b) due"), m1?.ret as number);
  expect(b.presses).toHaveLength(1);
  b.f.stop();
});

test("stale Conferma: «già risposto» after the dialog closed, «chat non attiva» after a move", async () => {
  const b = boot(fresh());
  const s = b.hello();
  b.f.openNative(s, "t1", [Q(1, true)]);
  b.f.openNative(s, "t2", [Q(2, true)]);
  await flush();
  const [m1, m2] = b.sent() as Call[];
  b.f.closeNative("t1", { answers: {} });
  await b.tapData(data(m1, "Conferma"), m1?.ret as number);
  expect(b.said().at(-1)).toBe("già risposto");
  b.f.posted(5);
  await b.adv(5);
  await b.tapData(data(m2, "Conferma"), m2?.ret as number);
  expect(b.said().at(-1)).toBe("chat non attiva");
  b.f.stop();
});

test("a tap before hello or while the chat is not live: «riprova tra poco», keyboard kept", async () => {
  const { file } = await seed([Q(1), Q(2)]);
  const b = boot(file);
  const m1 = { mid: 101 };
  const id = JSON.parse(readFileSync(file, "utf8")).forms[0].id;
  await b.tapData(`f:${id}:0:x`, m1.mid);
  expect(b.said().at(-1)).toBe("riprova tra poco");
  const s = b.hello();
  b.live.delete(s);
  await b.tapData(`f:${id}:0:0`, 101);
  expect(b.said().at(-1)).toBe("riprova tra poco");
  expect(b.cleared()).toEqual([]);
  expect(b.edits()).toHaveLength(0);
  b.f.stop();
});

test("the largest legal native question fits 4096", async () => {
  const b = boot(fresh());
  const opt = (c: string) => ({
    label: c.repeat(120),
    description: c.repeat(200),
  });
  b.f.openNative(b.hello(), "t1", [
    {
      question: "&".repeat(1000),
      header: "<".repeat(100),
      multiSelect: true,
      options: [opt("&"), opt("<"), opt(">"), opt("x")],
    },
  ]);
  await flush();
  expect(visibleLength(String(b.sent()[0]?.text))).toBeLessThanOrEqual(4096);
  b.f.stop();
});
