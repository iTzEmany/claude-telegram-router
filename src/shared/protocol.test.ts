import { expect, test } from "bun:test";
import {
  createLineDecoder,
  encode,
  MAX_LINE_BYTES,
  type PluginMessage,
  parsePluginMessage,
  parseRouterMessage,
  type RouterMessage,
  toolArgs,
} from "./protocol.ts";

const pluginMsgs: PluginMessage[] = [
  { type: "hello", v: 1, claudePid: 42, projectDir: "/p", sessionId: "s" },
  { type: "tool", id: "1", name: "reply", args: { chat_id: "1", text: "x" } },
  { type: "bye" },
  {
    type: "mirror",
    v: 1,
    claudePid: 4,
    kind: "final",
    text: "x",
    parts: [{ html: "x", plain: "x" }],
  },
  {
    type: "stats",
    v: 1,
    claudePid: 4,
    costUsd: 2.15,
    tokens: 4_100_000,
    contextPct: null,
    windowSize: null,
  },
  {
    type: "permission_request",
    request_id: "abcde",
    tool_name: "Bash",
    description: "run ls",
    input_preview: '{"command":"ls"}',
  },
];
const routerMsgs: RouterMessage[] = [
  { type: "welcome", topicName: "t", threadId: 3, chatId: "-100" },
  { type: "inbound", content: "hi", meta: { a: "b" } },
  { type: "permission", request_id: "abcde", behavior: "deny" },
  { type: "result", id: "1", ok: true, text: "sent" },
  { type: "result", id: "1", ok: false, error: "boom" },
  { type: "refused", reason: "no" },
];

test("round-trips every message", () => {
  for (const m of pluginMsgs) {
    const s = encode(m);
    expect(s.endsWith("\n") && !s.slice(0, -1).includes("\n")).toBe(true);
    expect(parsePluginMessage(JSON.parse(s))).toEqual(m);
  }
  for (const m of routerMsgs) {
    const s = encode(m);
    expect(s.endsWith("\n") && !s.slice(0, -1).includes("\n")).toBe(true);
    expect(parseRouterMessage(JSON.parse(s))).toEqual(m);
  }
});

test("rejects invalid", () => {
  const bad = [
    null,
    "x",
    42,
    [],
    {},
    { type: "nope" },
    { type: "hello", v: 2, claudePid: 1, projectDir: "/p" },
    { type: "hello", v: 1, claudePid: 1, projectDir: "rel" },
    { type: "tool", id: "1", name: "rm", args: {} },
  ];
  for (const b of bad) expect(parsePluginMessage(b)).toBeNull();
  expect(parsePluginMessage(routerMsgs[0])).toBeNull();
  expect(parseRouterMessage(pluginMsgs[0])).toBeNull();
  expect(parseRouterMessage(null)).toBeNull();
});

test("tool args schemas", () => {
  expect(toolArgs.reply.safeParse({ chat_id: "1" }).success).toBe(false);
  expect(toolArgs.reply.safeParse({ text: "x" }).success).toBe(false);
  expect(
    toolArgs.reply.safeParse({
      chat_id: "1",
      text: "x",
      reply_to: "2",
      files: ["/a"],
      format: "markdownv2",
    }).success,
  ).toBe(true);
  expect(
    toolArgs.react.safeParse({ chat_id: "1", message_id: "2" }).success,
  ).toBe(false);
  expect(toolArgs.download_attachment.safeParse({}).success).toBe(false);
  expect(toolArgs.download_attachment.safeParse({ file_id: "f" }).success).toBe(
    true,
  );
});

test("decoder", () => {
  const errs: string[] = [];
  const d = createLineDecoder((r) => errs.push(r));
  expect(d('{"a":')).toEqual([]);
  expect(d("1}\n")).toEqual([{ a: 1 }]);
  expect(d('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);

  const bytes = new TextEncoder().encode('{"s":"€"}\n');
  const cut = bytes.indexOf(0xe2) + 1; // inside the 3-byte char
  expect(d(bytes.slice(0, cut))).toEqual([]);
  expect(d(bytes.slice(cut))).toEqual([{ s: "€" }]);

  expect(errs).toEqual([]);
  const big = `"${"a".repeat(MAX_LINE_BYTES)}"\n`;
  expect(d(big.slice(0, 1000))).toEqual([]);
  expect(d(`${big.slice(1000)}{"ok":true}\n`)).toEqual([{ ok: true }]);
  expect(errs).toHaveLength(1);
  expect(d("not json\n")).toEqual([]);
  expect(errs).toHaveLength(2);
});

test("decoder: tiny chunks of one overlong line are linear and bounded", () => {
  const errs: string[] = [];
  const d = createLineDecoder((r) => errs.push(r));
  const t0 = Date.now();
  d('"');
  for (let i = 0; i < 200_000; i++) d("aaaaaaaaaa"); // 2 MB in 10-byte chunks
  expect(d('"\n{"ok":1}\n')).toEqual([{ ok: 1 }]);
  expect(errs).toEqual(["line too long"]);
  expect(Date.now() - t0).toBeLessThan(1000);
});

test("decoder: skip branch and size limits", () => {
  const errs: string[] = [];
  const d = createLineDecoder((r) => errs.push(r));
  const kb64 = "a".repeat(65536);
  for (let i = 0; i < 20; i++) expect(d(kb64)).toEqual([]);
  expect(errs).toEqual(["line too long"]);
  expect(d('tail\n{"ok":1}\n')).toEqual([{ ok: 1 }]);
  expect(errs).toHaveLength(1);

  const exact = `"${"a".repeat(MAX_LINE_BYTES - 2)}"`;
  expect(d(`${exact}\n`)).toHaveLength(1);
  expect(errs).toHaveLength(1);
  expect(d(`"${"a".repeat(MAX_LINE_BYTES - 1)}"\n`)).toEqual([]);
  expect(errs).toHaveLength(2);
  expect(d(`${JSON.stringify("€".repeat(400000))}\n`)).toEqual([]);
  expect(errs).toHaveLength(3);
});

test("hello trust boundary", () => {
  const h = (o: object) =>
    parsePluginMessage({
      type: "hello",
      v: 1,
      claudePid: 1,
      projectDir: "/p",
      ...o,
    }) !== null;
  expect(h({ tmuxPane: "%3", tmuxSocket: "/tmp/s" })).toBe(true);
  for (const o of [
    { tmuxPane: "-t x" },
    { tmuxPane: "main:0" },
    { tmuxSocket: "rel" },
    { tmuxSocket: "/a\nb" },
    { projectDir: "/p\x00x" },
    { projectDir: "/p\x1b[0m" },
    { projectDir: `/${"a".repeat(4096)}` },
    { sessionId: "s".repeat(129) },
  ])
    expect(h(o)).toBe(false);
  expect(
    parseRouterMessage({
      type: "welcome",
      topicName: "t",
      threadId: 0,
      chatId: "1",
    }),
  ).toBeNull();
});

test("mirror schema limits", () => {
  const ok = {
    type: "mirror",
    v: 1,
    claudePid: 4,
    kind: "progress",
    text: "x",
  };
  const p = (o: object) => parsePluginMessage({ ...ok, ...o });
  expect(p({})).toMatchObject({ parts: [] });
  expect(p({ kind: "bad" })).toBeNull();
  expect(p({ text: "x".repeat(200_001) })).toBeNull();
  expect(p({ parts: Array(101).fill({ html: "a", plain: "a" }) })).toBeNull();
  expect(p({ parts: [{ html: "a".repeat(16_385), plain: "a" }] })).toBeNull();
  expect(p({ parts: [{ html: "a", plain: "a".repeat(4_001) }] })).toBeNull();
});

test("an old hook's mirror with a legacy usage key still parses, the key is dropped", () => {
  const m = parsePluginMessage({
    type: "mirror",
    v: 1,
    claudePid: 4,
    kind: "final",
    text: "x",
    usage: { in: 1, out: 1, ctx: 1, model: "m" },
  });
  expect(m).not.toBeNull();
  expect(m).not.toHaveProperty("usage");
});

test("stats schema bounds", () => {
  const ok = {
    type: "stats",
    v: 1,
    claudePid: 4,
    costUsd: 1,
    tokens: 10,
    contextPct: 50,
    windowSize: 1000,
  };
  const p = (o: object) => parsePluginMessage({ ...ok, ...o });
  expect(p({})).not.toBeNull();
  expect(p({ model: "claude-sonnet-4-5" })).not.toBeNull();
  expect(p({ model: 5 })).toBeNull();
  expect(p({ contextPct: 0, windowSize: null })).not.toBeNull();
  expect(p({ contextPct: 100, costUsd: 1e6, tokens: 1e13 })).not.toBeNull();
  for (const bad of [
    { claudePid: 0 },
    { v: 2 },
    { costUsd: -0.01 },
    { costUsd: 1e6 + 1 },
    { tokens: -1 },
    { tokens: 1.5 },
    { tokens: 1e13 + 1 },
    { contextPct: -1 },
    { contextPct: 100.5 },
    { windowSize: 0 },
    { windowSize: 1.5 },
    { contextPct: undefined },
  ])
    expect(p(bad)).toBeNull();
});

test("permission messages reject bad ids, sizes and behaviors", () => {
  const req = {
    type: "permission_request",
    request_id: "a",
    tool_name: "t",
    description: "d",
    input_preview: "p",
  };
  expect(parsePluginMessage(req)).not.toBeNull();
  for (const bad of [
    { request_id: "" },
    { request_id: "x".repeat(65) },
    { input_preview: "x".repeat(20_001) },
  ])
    expect(parsePluginMessage({ ...req, ...bad })).toBeNull();
  const v = { type: "permission", request_id: "a", behavior: "maybe" };
  expect(parseRouterMessage(v)).toBeNull();
});

test("status query and result schemas", () => {
  expect(
    parsePluginMessage({ type: "status", v: 1, claudePid: 5 }),
  ).not.toBeNull();
  expect(parsePluginMessage({ type: "status", v: 1, claudePid: 0 })).toBeNull();
  expect(
    parseRouterMessage({ type: "status_result", topicName: null }),
  ).not.toBeNull();
});

test("reply milestone: kind and length", () => {
  const base = { chat_id: "1", text: "x" };
  const ok = (m: unknown) =>
    toolArgs.reply.safeParse({ ...base, milestone: m }).success;
  for (const kind of ["pr", "ci_red", "merged", "phase", "blocked"])
    expect(ok({ kind, text: "t" })).toBe(true);
  expect(toolArgs.reply.safeParse(base).success).toBe(true);
  expect(ok({ kind: "done", text: "t" })).toBe(false);
  expect(ok({ kind: "pr", text: "" })).toBe(false);
  expect(ok({ kind: "pr", text: "a".repeat(300) })).toBe(true);
  expect(ok({ kind: "pr", text: "a".repeat(301) })).toBe(false);
});

test("mirror agent_start / agent_stop carry an id and a short single-line description", () => {
  const m = (extra: object) =>
    parsePluginMessage({
      type: "mirror",
      v: 1,
      claudePid: 5,
      kind: "agent_start",
      text: "",
      ...extra,
    });
  expect(m({ agentId: "a1", description: "scan repo" })).not.toBeNull();
  expect(m({ kind: "agent_stop", agentId: "a1" })).toMatchObject({
    kind: "agent_stop",
    agentId: "a1",
    parts: [],
  });
  expect(m({ agentId: "a1", description: "x".repeat(61) })).toBeNull();
  expect(m({ agentId: "a1", description: "a\nb" })).toBeNull();
  expect(m({ agentId: "" })).toBeNull();
  expect(m({ kind: "agent_other" })).toBeNull();
});

const nq = {
  type: "question",
  v: 1,
  claudePid: 4,
  toolUseId: "toolu_1",
  questions: [
    {
      question: "q",
      header: "h",
      multiSelect: false,
      options: [{ label: "a", description: "d" }, { label: "b" }],
    },
  ],
};
test("native question messages: accepted shapes", () => {
  for (const m of [
    nq,
    {
      type: "question_end",
      v: 1,
      claudePid: 4,
      toolUseId: "t",
      answers: { q: "a, b" },
    },
    {
      type: "question_end",
      v: 1,
      claudePid: 4,
      toolUseId: "t",
      rejected: true,
    },
  ])
    expect(parsePluginMessage(m)).toEqual(m as never);
});

test("native question messages: limits and exactly one of answers/rejected", () => {
  const end = { type: "question_end", v: 1, claudePid: 4, toolUseId: "t" };
  const bad: unknown[] = [
    { ...nq, toolUseId: "" },
    { ...nq, toolUseId: "x".repeat(129) },
    { ...nq, questions: [] },
    { ...nq, questions: Array(9).fill(nq.questions[0]) },
    { ...nq, questions: [{ ...nq.questions[0], options: [] }] },
    { ...nq, questions: [{ ...nq.questions[0], question: "x".repeat(2001) }] },
    end,
    { ...end, answers: { q: "a" }, rejected: true },
    { ...end, answers: { q: "x".repeat(20_001) } },
    {
      ...end,
      answers: Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`q${i}`, "a"]),
      ),
    },
    { ...end, rejected: false },
  ];
  for (const m of bad) expect(parsePluginMessage(m)).toBeNull();
});
