// Phase 30 safety net for the router's message builders, characterized on today's code (all green today).
// One pass (`gather`) drives every builder through a recording fake Bot API; the tests below read what it recorded:
// the callback_data list, approval safety, HTML escaping of hostile text and the 4096 limit.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InlineKeyboardButton } from "grammy/types";
import { escapeHtml, visibleLength } from "../shared/text.ts";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { tmpDir } from "../test/setup.ts";
import { buttonKit } from "./buttons.ts";
import { createCallbacks } from "./callbacks.ts";
import { costsText, sessionsText } from "./commands.ts";
import { createCostCaps } from "./cost-caps.ts";
import { createCosts } from "./costs.ts";
import { createDiff } from "./diff.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import { HELP_TEXT } from "./inbound.ts";
import { createInboxCmd } from "./inbox-cmd.ts";
import { copyRows, diffButton, finalRows } from "./mirror-format.ts";
import { createPc, pcKeyboard } from "./pc.ts";
import { applyQuiet, QUIET_BUTTONS, quietOnText } from "./quiet.ts";
import type { Session } from "./registry.ts";
import { announceRestart, createRestart } from "./restart.ts";
import { createScreen, render as screenRender } from "./screen.ts";
import { emptyState } from "./state.ts";
import { renderStats } from "./stats.ts";
import { createStatus } from "./status.ts";

const GROUP = -1001234;
const OWNER = 42;
const EVIL = "a<b>&c>d&amp;"; // every character Telegram's HTML mode treats as special, in user-controlled text
const LIMIT = 4096;

type Btn = { text: string; data?: string };
type Out = {
  src: string;
  method: string;
  text: string;
  html: boolean;
  kb: Btn[];
};
const outs: Out[] = [];

const kbOf = (markup: unknown): Btn[] =>
  (
    (markup as { inline_keyboard?: Record<string, string>[][] } | undefined)
      ?.inline_keyboard ?? []
  )
    .flat()
    .map((b) => ({ text: b.text as string, data: b.callback_data }));
const push = (
  src: string,
  method: string,
  text: string,
  opts: Record<string, unknown> | undefined,
) =>
  outs.push({
    src,
    method,
    text,
    html: opts?.parse_mode === "HTML",
    kb: kbOf(opts?.reply_markup),
  });
const plain = (src: string, text: string, kb: Btn[] = []) =>
  outs.push({ src, method: "static", text, html: false, kb });
const htmlOut = (src: string, text: string) =>
  outs.push({ src, method: "static", text, html: true, kb: [] });

/** A Bot API that records what the builders send (and keeps no state). */
function fakeApi(src: string) {
  let mid = 100;
  return {
    sendMessage: async (
      _c: number,
      text: string,
      o?: Record<string, never>,
    ) => {
      push(src, "sendMessage", text, o);
      return { message_id: ++mid };
    },
    editMessageText: async (
      _c: number,
      _m: number,
      text: string,
      o?: Record<string, never>,
    ) => void push(src, "editMessageText", text, o),
    sendDocument: async (
      _c: number,
      _f: unknown,
      o?: Record<string, never>,
    ) => {
      push(src, "sendDocument", String(o?.caption ?? ""), o);
      return { message_id: ++mid };
    },
    editMessageReplyMarkup: async () => true,
    answerCallbackQuery: async () => true,
    pinChatMessage: async () => true,
    getForumTopicIconStickers: async () => [],
    editForumTopic: async () => true,
    deleteMessage: async () => true,
  };
}
const queue = {
  push: (f: () => Promise<unknown>) => Promise.resolve().then(f),
  size: 0,
};
const settle = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const sess = (
  pid: number,
  name: string | null,
  thread: number | null = pid + 10,
) =>
  ({
    claudePid: pid,
    projectDir: `/p/${name ?? "x"}`,
    conn: { send() {} },
    threadId: thread,
    topicName: name,
    startedAt: 0,
    lastActivity: 0,
  }) as unknown as Session;
const tapOf = (data: string, mid: number, chat = GROUP, from = OWNER) =>
  ({
    id: "q",
    from: { id: from },
    message: { message_id: mid, chat: { id: chat } },
    data,
  }) as never;
const ctxOf = (api: unknown) =>
  ({
    api,
    queue,
    groupChatId: GROUP,
    outbox: testOutbox(api as never, { groupChatId: GROUP }),
  }) as never;

// ---- callbacks (permissions) ----
function callbacksSetup(src = "callbacks") {
  const sent: unknown[] = [];
  const acts: string[] = [];
  const routed: string[] = [];
  const s = sess(1, "perm", 7);
  (s.conn as unknown as { send: (m: unknown) => void }).send = (m) =>
    sent.push(m);
  const cb = createCallbacks(ctxOf(fakeApi(src)), {
    events: eventsOf(createDigest({ groupChatId: 1 })),
    allowFrom: new Set([String(OWNER)]),
    isLive: () => true,
    touch() {},
    caps: { renderMs: 0 },
    pc: { render: async () => ({ html: "<b>PC</b>" }) },
    forms: { onCallback: async () => void routed.push("f") },
    screen: { onCallback: async () => void routed.push("t") },
    quiet: { apply: async () => void routed.push("q") as never },
    quick: {
      peek: () => s,
      diff: async () => {},
      capStop: () => s,
      act: (_s, a) => void acts.push(a),
    },
  });
  const req = (id: string, tool: string, description: string) =>
    cb.permissionRequest(s, {
      type: "permission_request",
      request_id: id,
      tool_name: tool,
      description,
      input_preview: JSON.stringify({ command: description }),
    });
  return { cb, s, sent, acts, routed, req };
}
async function gatherCallbacks() {
  const t = callbacksSetup();
  await t.req("r1", `Bash${EVIL}`, `ls ${EVIL}`);
  await t.req("r2", "Edit", "x".repeat(2000)); // two pending: the «tutti» row appears on the newest
  await settle();
  await t.cb.onCallback(tapOf("p:m:2", 102)); // Dettagli
  await settle();
  await t.cb.onCallback(tapOf("p:A:2", 102)); // Consenti tutti
  await settle();
  await t.req("r3", "Bash", "rm");
  await t.cb.onCallback(tapOf("p:d:3", 103));
  await t.cb.onCallback(tapOf("pc:r", 55));
  await settle();
}

// ---- forms ----
async function gatherForms() {
  const api = fakeApi("forms");
  const s = sess(7, "form", 5);
  const f = createForms(
    {
      api: api as never,
      queue: queue as never,
      groupChatId: GROUP,
      outbox: testOutbox(api as never, { groupChatId: GROUP }),
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: () => true,
      touch() {},
      sendInTopic: (_s, send) => send(5),
    },
  );
  f.rebind(s);
  f.openNative(s, "tu1", [
    {
      header: `h${EVIL}`,
      question: `q${EVIL}`,
      multiSelect: false,
      options: [{ label: `o${EVIL}` }, { label: "b" }],
    },
    {
      header: "",
      question: "multi",
      multiSelect: true,
      options: [{ label: "x" }, { label: "y" }],
    },
  ]);
  await settle();
  const id = outs
    .find((o) => o.src === "forms")
    ?.kb.find((b) => b.data?.startsWith("f:"))
    ?.data?.split(":")[1] as string;
  let n = 0;
  const tap = (...rest: string[]) =>
    f.onCallback({ id: `q${++n}`, from: { id: OWNER } } as never, GROUP, 101, [
      "f",
      id,
      ...rest,
    ]);
  await tap("0", "0"); // answer the single-select: the line becomes «<s>…</s> → o…»
  await tap("1", "0"); // tick
  await settle();
  await tap("c");
  await settle();
  f.stop();
}

// ---- small modules ----
function gatherMirrorFormat() {
  const row = (b: InlineKeyboardButton[]): Btn[] =>
    b.map((x) => ({
      text: x.text,
      data: "callback_data" in x ? x.callback_data : undefined,
    }));
  plain("mirror-format", "edited", row(finalRows([], true).flat()));
  plain("mirror-format", "diff", row([diffButton]));
  plain(
    "mirror-format",
    "copy",
    copyRows(`\`git status\` https://x.y/<z>&w`)
      .flat()
      .map((b) => ({ text: b.text })),
  );
}

async function gatherRestartInboxQuiet() {
  const restartApi = fakeApi("restart");
  const state = { restartAsked: undefined as { at: number } | undefined };
  const r = createRestart(ctxOf(restartApi), {
    allowFrom: new Set([String(OWNER)]),
    state,
    save() {},
    pendingCount: () => 3,
    run: async () => 0,
    nonce: () => "n1",
    mono: () => 0,
  });
  await r.ask();
  await r.onCallback(tapOf("rs:n1", 5));
  await settle();
  announceRestart(
    ctxOf(restartApi),
    state,
    () => {},
    (state.restartAsked?.at ?? 0) + 1,
  );
  await settle();

  const dir = tmpDir("chr-ix-");
  writeFileSync(join(dir, "a.txt"), "x");
  const ix = createInboxCmd(ctxOf(fakeApi("inbox")), {
    allowFrom: new Set([String(OWNER)]),
    dir,
    nonce: () => "n1",
    mono: () => 0,
  });
  await ix.ask();
  await ix.onCallback(tapOf("ix:e", 5));
  await ix.onCallback(tapOf("ix:y:n1", 6));
  await settle();

  plain(
    "quiet",
    "buttons",
    QUIET_BUTTONS.flat().map(([text, data]) => ({ text, data })),
  );
  const q = (on: boolean) => ({ set() {}, off: () => on, isOn: () => on });
  for (const arg of ["1h", "bogus", "off", "f8"])
    for (const on of [true, false])
      htmlOut("quiet", (await applyQuiet(q(on), arg, 0)) ?? "(digest)");
  htmlOut("quiet", quietOnText(0));
}

async function gatherCostCaps() {
  const api = fakeApi("cost-caps");
  const costs = createCosts({
    bootMs: 0,
    path: join(tmpDir("chr-cc-"), "costs.json"),
  });
  const a = sess(1, "cap");
  const c = createCostCaps(
    {
      api: api as never,
      queue: queue as never,
      groupChatId: GROUP,
      outbox: testOutbox(api, { groupChatId: GROUP }),
    },
    {
      costs,
      caps: { chatUsd: 10, dayUsd: 20 },
      events: eventsOf(createDigest({ groupChatId: 1 })),
      working: () => [
        { s: a, name: `chat${EVIL}` },
        { s: sess(2, "b"), name: "ü".repeat(60) },
      ],
    },
  );
  c.onDelta(a, { chatTotal: 8, dayTotal: 5, delta: 1 });
  await settle(30);
  c.onDelta(a, { chatTotal: 10, dayTotal: 20, delta: 2 });
  await settle(60); // event-loop yields only: the outbox writes its journal and sends
  expect(outs.filter((o) => o.src === "cost-caps")).toHaveLength(3);
  costs.stop?.();
}

async function gatherStatus() {
  const timers: (() => void)[] = [];
  const api = fakeApi("status");
  const st = createStatus(
    {
      api: api as never,
      queue: queue as never,
      groupChatId: GROUP,
      outbox: testOutbox(api, { groupChatId: GROUP }),
    },
    {
      state: emptyState(),
      save() {},
      now: () => 1_000_000,
      timer: {
        set: (fn) => {
          timers.push(fn);
          return timers.length as never;
        },
        clear() {},
      },
      events: eventsOf(createDigest({ groupChatId: 1 })),
      quietUntil: () => 2_000_000,
    },
  );
  const fire = async () => {
    for (const fn of timers.splice(0)) fn();
    await st.settled();
    await settle(30); // the reminder notice goes through the outbox
  };
  st.hold(sess(1, EVIL), "p:1");
  await fire();
  st.hold(sess(2, "w".repeat(300)), "p:2"); // edit of the same dashboard
  for (let i = 3; i < 40; i++)
    st.working(sess(i, `chat ${"n".repeat(200)} ${i}`));
  await fire();
  st.stop();
}

function gatherDigest() {
  const d = createDigest({ now: () => 5, groupChatId: GROUP });
  const names = [
    EVIL,
    ...Array.from({ length: 60 }, (_, i) => `chat ${i} ${EVIL}`),
  ];
  names.forEach((n, i) => {
    const s = sess(i + 1, n);
    d.count(s, "final");
    d.final(s, `line ${EVIL} ${"y".repeat(150)}`, 9);
    d.milestone(s, `ms ${EVIL} ${"z".repeat(300)}`, 10);
    d.cost(s, 1.5);
  });
  const r = d.render("all");
  for (const p of r.parts)
    outs.push({ src: "digest", method: "static", text: p, html: true, kb: [] });
}

async function gatherPc() {
  const pc = createPc({
    procRoot: tmpDir("chr-pc-"),
    sysRoot: tmpDir("chr-pc-"),
    sleep: async () => {},
    home: "/h",
    which: () => null,
    vitals: async () => [],
    errors24h: () => 0,
    version: EVIL,
    disk: async () => ({ free: 5e10, total: 2e11, dev: 1 }),
    sleepActive: () => false,
  });
  const v = await pc.render();
  const kb = pcKeyboard(buttonKit(ctxOf({})).keyboard);
  outs.push({
    src: "pc",
    method: "static",
    text: v.html,
    html: true,
    kb: kbOf(kb),
  });
}

async function gatherDiff() {
  const dir = tmpDir("chr-df-");
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "commit.gpgsign=false", ...a], {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
  git("init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "c");
  writeFileSync(join(dir, "a.txt"), `two ${EVIL}\n`);
  writeFileSync(join(dir, "n<ew>&.txt"), "untracked\n");
  const df = createDiff({
    api: fakeApi("diff"),
    queue,
    groupChatId: GROUP,
    cwdOf: () => dir,
  } as never);
  await df.send({ session: sess(1, "d") });
}

async function gatherScreen() {
  outs.push({
    src: "screen",
    method: "static",
    text: screenRender(`$ echo ${EVIL}\n\n`).html,
    html: true,
    kb: [],
  });
  outs.push({
    src: "screen",
    method: "static",
    text: screenRender("é".repeat(9000), 200).html,
    html: true,
    kb: [],
  });
  const sc = createScreen(ctxOf(fakeApi("screen")), {
    registry: {
      all: () => [sess(1, `top${EVIL}`, 4)],
      byThread: () => undefined,
      isLive: () => true,
    } as never,
    terminal: {} as never,
  });
  await sc.picker();
}

function gatherTexts() {
  htmlOut("inbound", HELP_TEXT);
  plain(
    "stats",
    renderStats({ costUsd: 1.234, tokens: 12345, contextPct: 55.5 } as never),
  );
  const many = Array.from({ length: 300 }, (_, i) =>
    sess(i, `${EVIL}${"n".repeat(40)}${i}`, i + 1),
  );
  const ended = Array.from({ length: 300 }, (_, i) => ({
    threadId: i + 1,
    name: `${EVIL}${i}`,
    label: "l",
    how: "bye",
    startedAt: 0,
    endedAt: 1,
    costUsd: 1,
  }));
  htmlOut(
    "sessions",
    sessionsText(many, GROUP, ended as never, () => EVIL),
  );
  htmlOut(
    "sessions",
    sessionsText(many.slice(0, 2), GROUP, [], () => EVIL),
  );
  htmlOut("sessions", sessionsText([], GROUP));
  const today: [string, number][] = Array.from({ length: 500 }, (_, i) => [
    `${EVIL}${"c".repeat(80)}${i}`,
    i,
  ]);
  htmlOut(
    "costs",
    costsText(
      { today, todayTotal: 1, yesterday: 2, week: 3 },
      { chatUsd: 1, dayUsd: 2 },
    ),
  );
  htmlOut(
    "costs",
    costsText({ today: [[EVIL, 1]], todayTotal: 1, yesterday: 2, week: 3 }, {}),
  );
}

beforeAll(async () => {
  await gatherCallbacks();
  await gatherForms();
  gatherMirrorFormat();
  await gatherRestartInboxQuiet();
  await gatherCostCaps();
  await gatherStatus();
  gatherDigest();
  await gatherPc();
  await gatherDiff();
  await gatherScreen();
  gatherTexts();
});
afterAll(stopOutboxes);

const from = (src: string) => outs.filter((o) => o.src === src);
const dataList = () =>
  [
    ...new Set(
      outs
        .flatMap((o) => o.kb.map((b) => b.data))
        .filter((d): d is string => d !== undefined)
        .map((d) =>
          d
            .replace(/^f:[^:]+:/, "f:ID:")
            .replace(/^cs:\d+$/, "cs:N")
            .replace(/^p:([a-zA-Z]):\d+$/, "p:$1:N")
            .replace(/^t:p:\d+$/, "t:p:T"),
        ),
    ),
  ].sort();

test("every callback_data the builders emit, against a literal list", () => {
  expect(dataList()).toEqual([
    "cs:N",
    "f:ID:0:0",
    "f:ID:0:1",
    "f:ID:0:d",
    "f:ID:0:x",
    "f:ID:1:0",
    "f:ID:1:1",
    "f:ID:1:c",
    "f:ID:1:d",
    "f:ID:1:x",
    "f:ID:w",
    "ix:e",
    "ix:y:n1",
    "k:d",
    "p:A:N",
    "p:D:N",
    "p:a:N",
    "p:d:N",
    "p:m:N",
    "pc:r",
    "q:1h",
    "q:8h",
    "q:f8",
    "q:off",
    "rs:n1",
    "t:p:T",
  ]);
  // not reached here (need a tmux capture or no builder today): t:r:<thread>:<pid> refresh, f:<id>:s skip-reason
});

test("approval safety: only «✅ Consenti» and «✅ Consenti tutti (N)» carry allow callbacks", () => {
  const all = outs.flatMap((o) => o.kb);
  const allows = all.filter((b) => /^p:[aA]:/.test(b.data ?? ""));
  expect(allows.length).toBeGreaterThan(0);
  for (const b of allows)
    expect(b.text).toMatch(/^✅ Consenti( tutti \(\d+\) in questa chat)?$/);
  for (const b of all.filter((x) => /consent/i.test(x.text)))
    expect(b.data).toMatch(/^p:[aA]:\d+$/);
  for (const b of all.filter((x) => /^p:[dD]:/.test(x.data ?? "")))
    expect(b.text).toMatch(/^❌ Nega( tutti \(\d+\))?$/);
  // the permission message offers exactly these in its row
  const first = from("callbacks").find((o) => o.method === "sendMessage");
  expect(first?.kb.map((b) => b.text)).toEqual([
    "✅ Consenti",
    "❌ Nega",
    "Dettagli",
  ]);
  expect(
    from("callbacks").some((o) =>
      o.kb.some((b) => b.text === "✅ Consenti tutti (2) in questa chat"),
    ),
  ).toBe(true);
});

test("every non-p: callback_data, through createCallbacks' dispatcher (forms, screen, quiet, quick, pc wired; rs:/ix: have their own modules in wire-bot), never allows a pending permission; today's p:a layout routes", async () => {
  const t = callbacksSetup("callbacks-tap");
  await t.req("r1", "Bash", "ls");
  await settle();
  for (const d of dataList().filter((x) => !x.startsWith("p:")))
    await t.cb.onCallback(tapOf(d.replace("f:ID", "f:zz"), 101));
  expect(t.sent).toEqual([]);
  // a tap of the old layout message (`p:a:<seq>` on the message that carried it) still routes
  await t.cb.onCallback(tapOf("p:a:1", 101));
  expect(t.sent).toEqual([
    { type: "permission", request_id: "r1", behavior: "allow" },
  ]);
  await t.cb.onCallback(tapOf("p:a:1", 101)); // second tap: no second delivery
  expect(t.sent).toHaveLength(1);
});

test("hostile < > & in names, commands, paths and errors: escaped in every HTML output", () => {
  const esc = escapeHtml(EVIL);
  const tags = /<\/?(b|i|s|pre|code|a|blockquote)(?: [^<>]*)?>/g;
  const html = outs.filter((o) => o.html);
  expect(html.map((o) => o.src).sort()).toEqual(
    expect.arrayContaining([
      "callbacks",
      "digest",
      "diff",
      "forms",
      "pc",
      "screen",
    ]),
  );
  for (const o of html) {
    const bare = o.text.replace(tags, "");
    expect(bare).not.toMatch(/[<>]/);
    expect(bare).not.toMatch(/&(?!(amp|lt|gt|quot);)/);
    for (const t of ["pre", "b", "s", "code", "a", "blockquote"])
      expect(o.text.split(`<${t}`).length, `${o.src} <${t}>`).toBe(
        o.text.split(`</${t}>`).length,
      );
  }
  for (const src of ["forms", "pc", "diff", "screen"])
    expect(
      from(src).some((o) => o.html && o.text.includes(esc)),
      src,
    ).toBe(true);
  expect(from("digest")[0]?.text).toContain(esc);
  // permission messages carry the escaped tool and description, never a raw injected tag
  expect(
    from("callbacks").some(
      (o) =>
        o.html &&
        o.text.includes(`<code>Bash${esc}</code>`) &&
        o.text.includes(`ls ${esc}`),
    ),
  ).toBe(true);
  expect(from("diff")[0]?.text).toContain("n&lt;ew&gt;&amp;.txt");
  for (const src of ["sessions", "costs", "status"])
    expect(
      from(src).some((o) => o.html && o.text.includes(esc)),
      src,
    ).toBe(true);
  expect(
    from("cost-caps").some((o) => o.kb.some((b) => b.text.includes(EVIL))),
  ).toBe(true);
  expect(from("status").every((o) => o.html || o.text.startsWith("⏰"))).toBe(
    true,
  ); // the reminder is the only plain one
});

test("no builder output is over 4096 visible characters", () => {
  expect(outs.length).toBeGreaterThan(40);
  for (const o of outs)
    expect(visibleLength(o.text), `${o.src}/${o.method}`).toBeLessThanOrEqual(
      LIMIT,
    );
  expect(visibleLength(HELP_TEXT)).toBeLessThan(LIMIT);
  // the long inputs really were long: the builders cut them
  expect(from("sessions")[0]?.text.endsWith("…")).toBe(true);
  expect(from("costs")[0]?.text).toContain("\n…\n");
  expect(from("digest").length).toBeGreaterThan(1);
});

test("«📄 diff» (k:d) closes the keyboard of edited finals; no quick row", () => {
  const rows = (name: string) =>
    from("mirror-format").find((o) => o.text === name)?.kb;
  expect(rows("edited")?.map((b) => b.data)).toEqual(["k:d"]);
  expect(finalRows([], false)).toEqual([]);
  expect(from("mirror-format").find((o) => o.text === "copy")?.kb).toHaveLength(
    2,
  );
});
