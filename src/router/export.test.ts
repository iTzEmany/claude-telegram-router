import { expect, spyOn, test } from "bun:test";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { InputFile } from "grammy";
import { tmpDir } from "../test/setup.ts";
import {
  BUSY_TEXT,
  createExport,
  EMPTY_TEXT,
  UNAVAILABLE_TEXT,
} from "./export.ts";
import * as logMod from "./log.ts";
import { ICON, notice } from "./look.ts";

const SID = "0b1e5c2a-1234-4abc-8def-0123456789ab";
const SID2 = "f00dcafe-0000-4000-8000-000000000001";
const FIXTURE = join(import.meta.dir, "fixtures", "export-transcript.jsonl");
const NOW = new Date(2026, 11, 10, 9, 5).getTime();

/** A projects root with `<sid>.jsonl` (content or the fixture) in one project dir. */
function projects(sid = SID, content?: string) {
  const root = tmpDir("exp-");
  mkdirSync(join(root, "-home-u-proj"));
  const p = join(root, "-home-u-proj", `${sid}.jsonl`);
  if (content === undefined) copyFileSync(FIXTURE, p);
  else writeFileSync(p, content);
  return root;
}

type Call = {
  m: "msg" | "doc";
  text?: string;
  file?: InputFile;
  opts: Record<string, unknown>;
};
function harness(root: string, o: { maxBytes?: number } = {}) {
  const calls: Call[] = [];
  let gate: Promise<void> = Promise.resolve();
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      opts: Record<string, unknown>,
    ) => void calls.push({ m: "msg", text, opts }),
    sendDocument: async (
      _c: number,
      file: InputFile,
      opts: Record<string, unknown>,
    ) => {
      await gate;
      calls.push({ m: "doc", file, opts });
    },
  };
  const queue = { push: <T>(f: () => Promise<T>) => f() };
  const ex = createExport({
    api,
    queue,
    groupChatId: 5,
    projectsRoot: root,
    now: () => NOW,
    ...o,
  } as never);
  return {
    ex,
    calls,
    hold(p: Promise<void>) {
      gate = p;
    },
  };
}
const session = (o: Record<string, unknown> = {}) =>
  ({
    claudePid: 1,
    threadId: 7,
    projectDir: "/home/u/proj",
    topicName: "proj",
    sessionId: SID,
    ...o,
  }) as never;
const body = async (f: InputFile | undefined) => {
  const raw = (f as unknown as { fileData: Buffer }).fileData;
  return Buffer.from(raw).toString("utf8");
};

const N = (t: string) => notice(ICON.info, "/export", t);

test("renders prompts, Claude text and tool names; drops tool I/O, thinking, sidechain, compact summary, meta, injected origins, notices, command output", async () => {
  const h = harness(projects());
  await h.ex.send({ session: session() });
  expect(h.calls).toHaveLength(1);
  const c = h.calls[0] as Call;
  expect(c.m).toBe("doc");
  expect(c.file?.filename).toBe("proj-2026-12-10.md");
  expect(c.opts).toMatchObject({
    caption: "7 messaggi",
    message_thread_id: 7,
    disable_notification: true,
  });
  const md = await body(c.file);
  expect(md).toBe(
    [
      "# proj — 2026-12-10 09:05",
      "",
      "## 👤 Tu",
      "",
      "/model",
      "",
      "## 👤 Tu",
      "",
      "Prima domanda dal terminale",
      "",
      "## 🤖 Claude",
      "",
      "Risposta uno",
      "",
      "🔧 Bash",
      "",
      "Dopo il comando",
      "",
      "## 👤 Tu",
      "",
      "Domanda dal telefono",
      "",
      "## 👤 Tu",
      "",
      "/pilot fai SLASHARG",
      "",
      "## 👤 Tu",
      "",
      "Con id",
      "",
      "## 🤖 Claude",
      "",
      "Fine",
      "",
    ].join("\n"),
  );
  expect(md).not.toContain("SECRET");
  for (const s of [
    "<bash-input",
    "ls -la",
    "<channel",
    "<command",
    "chat_id",
    "987654321",
    "-100123",
  ])
    expect(md).not.toContain(s);
  expect(md).not.toContain("Request interrupted");
});

const prompt = (content: unknown) =>
  JSON.stringify({ type: "user", message: { content } });

test("every <channel> tag is stripped, also with > inside an attribute value", async () => {
  const t =
    '<channel source="s" user="a>b" message_id="6">uno</channel>\n<channel source="s">due</channel>';
  const h = harness(projects(SID, prompt(t)));
  await h.ex.send({ session: session() });
  expect(await body(h.calls[0]?.file)).toContain("## 👤 Tu\n\nuno\ndue\n");
});

test("U+2028 and U+2029 inside a prompt do not split the line", async () => {
  const h = harness(projects(SID, `${prompt("a\u2028b\u2029c")}\n`));
  await h.ex.send({ session: session() });
  expect(await body(h.calls[0]?.file)).toContain("a\u2028b\u2029c");
});

test("lines longer than one read chunk are joined whole", async () => {
  const big = "y".repeat(200_000);
  const h = harness(projects(SID, `${prompt(big)}\n${prompt("dopo")}`));
  await h.ex.send({ session: session() });
  const md = await body(h.calls[0]?.file);
  expect(md).toContain(big);
  expect(md).toContain("dopo");
});

test("a tool name with control characters stays on one line", async () => {
  const t = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Evil\n## 👤 Tu\u0007x" }] },
  });
  const h = harness(projects(SID, t));
  await h.ex.send({ session: session() });
  expect(await body(h.calls[0]?.file)).toContain("🔧 Evil ## 👤 Tu x\n");
});

test("file name: unsafe characters become _, at most 60 characters", async () => {
  const h = harness(projects());
  await h.ex.send({ session: session({ topicName: "a/b c🙂" }) });
  expect(h.calls[0]?.file?.filename).toBe("a_b_c_-2026-12-10.md");
  await h.ex.send({ session: session({ topicName: "é".repeat(100) }) });
  expect(h.calls[1]?.file?.filename).toBe(`${"é".repeat(60)}-2026-12-10.md`);
  await h.ex.send({
    session: session({ topicName: null, projectDir: "/home/u/my proj" }),
  });
  expect(h.calls[2]?.file?.filename).toBe("my_proj-2026-12-10.md");
});

test("the status line's session id wins over the hello's", async () => {
  const root = projects(SID2);
  const h = harness(root);
  await h.ex.send({ session: session({ statusSessionId: SID2 }) });
  expect(h.calls[0]?.m).toBe("doc");
  await h.ex.send({ session: session() }); // hello id only: no such file
  expect(h.calls[1]?.text).toBe(N(UNAVAILABLE_TEXT));
  expect(h.calls[1]?.opts.parse_mode).toBe("HTML");
});

test("a non-UUID id never reaches the file system", async () => {
  const root = projects();
  writeFileSync(join(root, "x.jsonl"), readFileSync(FIXTURE));
  const h = harness(root); // ../x would resolve to root/x.jsonl without the UUID check
  for (const sid of ["../x", "x", `${SID}/..`, ""])
    await h.ex.send({ session: session({ sessionId: sid }) });
  expect(h.calls.map((c) => c.text)).toEqual(
    Array(4).fill(N(UNAVAILABLE_TEXT)),
  );
  // a missing projects root is "not available" too, not an error
  const g = harness(join(root, "nope"));
  await g.ex.send({ session: session() });
  expect(g.calls[0]?.text).toBe(N(UNAVAILABLE_TEXT));
});

test("a symlinked transcript is refused", async () => {
  const root = tmpDir("exp-");
  mkdirSync(join(root, "p"));
  const real = join(tmpDir("exp-real-"), "t.jsonl");
  copyFileSync(FIXTURE, real);
  symlinkSync(real, join(root, "p", `${SID}.jsonl`));
  const h = harness(root);
  await h.ex.send({ session: session() });
  expect(h.calls).toEqual([
    expect.objectContaining({ m: "msg", text: N(UNAVAILABLE_TEXT) }),
  ]);
});

test("a hard-linked transcript is refused", async () => {
  const root = tmpDir("exp-");
  mkdirSync(join(root, "p"));
  const t = join(root, "p", `${SID}.jsonl`);
  copyFileSync(FIXTURE, t);
  linkSync(t, join(root, "p", "other.jsonl"));
  const h = harness(root);
  await h.ex.send({ session: session() });
  expect(h.calls).toEqual([
    expect.objectContaining({ m: "msg", text: N(UNAVAILABLE_TEXT) }),
  ]);
});

test("malformed and non-object lines are skipped; nothing left gives the empty text", async () => {
  const ok = JSON.stringify({ type: "user", message: { content: "ciao" } });
  const h = harness(
    projects(SID, `{bad\n42\nnull\n"s"\n[1]\n${ok}\n{"type":"user"`),
  );
  await h.ex.send({ session: session() });
  expect(await body(h.calls[0]?.file)).toContain("## 👤 Tu\n\nciao\n");
  const e = harness(projects(SID, "{bad\n[1]\n"));
  await e.ex.send({ session: session() });
  expect(e.calls[0]?.text).toBe(N(EMPTY_TEXT));
});

test("output over maxBytes stops at the cap with the truncation line", async () => {
  const line = (t: string) =>
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: t }] },
    });
  const lines = Array.from({ length: 50 }, (_, i) =>
    line(`è ${i} ${"x".repeat(40)}`),
  );
  const h = harness(projects(SID, lines.join("\n")), { maxBytes: 600 });
  await h.ex.send({ session: session() });
  const md = await body(h.calls[0]?.file);
  expect(Buffer.byteLength(md)).toBeLessThanOrEqual(600);
  expect(md).toEndWith("… troncata (limite 50 MB)\n");
  expect(md).not.toContain("è 49");
  expect(md).not.toContain("�");
});

test("output of exactly maxBytes is sent whole, one byte less truncates", async () => {
  const content = prompt("ciao");
  const full = harness(projects(SID, content));
  await full.ex.send({ session: session() });
  const whole = await body(full.calls[0]?.file);
  const n = Buffer.byteLength(whole);
  const exact = harness(projects(SID, content), { maxBytes: n });
  await exact.ex.send({ session: session() });
  expect(await body(exact.calls[0]?.file)).toBe(whole);
  const less = harness(projects(SID, content), { maxBytes: n - 1 });
  await less.ex.send({ session: session() });
  const cutMd = await body(less.calls[0]?.file).catch(() => "");
  expect(cutMd).not.toBe(whole);
});

test("at the cap whole messages are kept, none is left half, the caption counts the kept sections", async () => {
  const a = (t: string) =>
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: t }] },
    });
  const lines = [prompt("p".repeat(100)), a("r".repeat(100)), prompt("q")];
  const header = "# proj — 2026-12-10 09:05\n";
  const first = `\n## 👤 Tu\n\n${"p".repeat(100)}\n`;
  const trunc = "\n\n… troncata (limite 50 MB)\n";
  // room for the first section and the truncation line, not for the second message
  const max = Buffer.byteLength(header + first + trunc) + 5;
  const h = harness(projects(SID, lines.join("\n")), { maxBytes: max });
  await h.ex.send({ session: session() });
  const md = await body(h.calls[0]?.file);
  expect(md).toBe(`${header}${first}${trunc}`);
  expect(h.calls[0]?.opts.caption).toBe("1 messaggi");
  // a cap below the first message: nothing kept -> the empty answer
  const t = harness(projects(SID, lines.join("\n")), {
    maxBytes: Buffer.byteLength(header) + 35,
  });
  await t.ex.send({ session: session() });
  expect(t.calls[0]?.text).toBe(N(EMPTY_TEXT));
});

test("a second /export while one runs answers busy; the first still sends", async () => {
  const h = harness(projects());
  let release = () => {};
  h.hold(new Promise<void>((r) => (release = r)));
  const first = h.ex.send({ session: session() }); // marks busy before its first await
  await h.ex.send({ session: session() });
  expect(h.calls).toEqual([expect.objectContaining({ text: N(BUSY_TEXT) })]);
  release();
  await first;
  expect(h.calls.at(-1)?.m).toBe("doc");
});

test("a send failure logs codes only and answers «invio non riuscito»", async () => {
  const logs: unknown[] = [];
  spyOn(logMod, "log").mockImplementation(
    (...a: unknown[]) => void logs.push(a),
  );
  const calls: string[] = [];
  const ex = createExport({
    api: {
      sendMessage: async (_c: number, t: string) => void calls.push(t),
      sendDocument: async () => {
        throw Object.assign(new Error(`/secret/${SID}.jsonl`), { code: "EIO" });
      },
    },
    queue: { push: <T>(f: () => Promise<T>) => f() },
    groupChatId: 5,
    projectsRoot: projects(),
  } as never);
  await ex.send({ session: session() });
  expect(calls).toEqual([notice(ICON.warn, "/export", "invio non riuscito")]);
  expect(logs).toContainEqual(["export_error", { code: "EIO", name: "Error" }]);
  expect(JSON.stringify(logs)).not.toContain("secret");
  expect(JSON.stringify(logs)).not.toContain("Prima domanda");
});

test("hostile input: 14 000 unclosed <command-name> tags in 200 KB parse in linear time", async () => {
  const hostile = `<command-name>x${"<command-name>".repeat(14_000)}`;
  const h = harness(projects(SID, `${prompt(hostile)}\n${prompt("ciao")}`));
  const t0 = performance.now();
  await h.ex.send({ session: session() });
  expect(performance.now() - t0).toBeLessThan(100);
});

test("a single message bigger than the cap is dropped: the answer is the empty text", async () => {
  const h = harness(projects(SID, prompt("x".repeat(2000))), { maxBytes: 600 });
  await h.ex.send({ session: session() });
  expect(h.calls[0]?.text).toBe(N(EMPTY_TEXT));
});
