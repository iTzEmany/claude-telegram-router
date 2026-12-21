import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallbackQuery } from "grammy/types";
import { tmpDir } from "../test/setup.ts";
import type { Conn } from "./conn.ts";
import { aliasOf, createControl } from "./control.ts";
import { createPacedQueue } from "./queue.ts";
import { Registry, type Session } from "./registry.ts";

const GROUP = -100123;
const OWNER = 42;
const THREAD = 11;
const PID = 1001;
const IDLE = readFileSync(
  join(import.meta.dir, "fixtures", "pane-e-idle-80.txt"),
  "utf8",
);

let root: string;
let registry: Registry;
let s: Session;
let screen: string;
let echoed: string;
let keys: string[][];
let active: boolean;
let calls: { m: string; a: Record<string, unknown> }[];
let control: ReturnType<typeof createControl>;
let nextMid: number;
let sendGate: Promise<void> | null;

const typed = () => keys.filter((a) => a.includes("-l")).map((a) => a.at(-1));
const edits = (mid: number) =>
  calls
    .filter((c) => c.m === "edit" && c.a.mid === mid)
    .map((c) => c.a.text as string);
const sentTexts = () => calls.filter((c) => c.m === "send");
const lastMid = () => nextMid - 1;
const markup = (c: { a: Record<string, unknown> }) =>
  JSON.stringify(c.a.markup ?? "");

beforeEach(() => {
  root = tmpDir("ctl-");
  mkdirSync(join(root, String(PID)));
  writeFileSync(
    join(root, String(PID), "stat"),
    `${PID} (claude) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0`,
  );
  registry = new Registry({ onEnd: () => {}, isAlive: () => true });
  const conn: Conn = { id: PID, send: () => {}, close() {} };
  s = registry.hello(conn, {
    type: "hello",
    v: 1,
    claudePid: PID,
    projectDir: "/work/p",
  }).session;
  s.tmuxSocket = "/tmp/s";
  s.tmuxPane = "%1";
  s.identity = { starttime: 777 };
  registry.setTopic(PID, THREAD, "t");
  screen = IDLE;
  echoed = "";
  keys = [];
  active = false;
  calls = [];
  nextMid = 100;
  sendGate = null;
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      o: Record<string, unknown>,
    ) => {
      await sendGate;
      calls.push({ m: "send", a: { text, markup: o.reply_markup } });
      return { message_id: nextMid++ };
    },
    editMessageText: async (
      _c: number,
      mid: number,
      text: string,
      o: Record<string, unknown>,
    ) => {
      calls.push({ m: "edit", a: { mid, text, markup: o.reply_markup } });
      return true;
    },
    answerCallbackQuery: async (_id: string, o?: { text?: string }) => {
      calls.push({ m: "answer", a: { text: o?.text } });
      return true;
    },
  };
  control = createControl(
    {
      api: api as never,
      queue: createPacedQueue({ perMinute: 1000 }),
      groupChatId: GROUP,
    },
    {
      registry,
      terminal: {
        procRoot: root,
        home: join(root, "home"),
        isLive: () => true,
        run: async (argv: string[]) => {
          if (argv.includes("#{cursor_x}")) return "2\n";
          if (argv.includes("display-message")) return `${PID}\n`;
          if (argv.includes("capture-pane"))
            // biome-ignore lint/suspicious/noControlCharactersInRegex: SGR
            return screen.replace(/^(?:\x1b\[[\d;]*m)*❯.*$/m, `❯ ${echoed}`);
          if (argv.includes("send-keys")) {
            keys.push(argv);
            if (argv.includes("-l")) echoed = argv.at(-1) ?? "";
            if (argv.includes("Enter")) echoed = "";
          }
          return "";
        },
      },
      allowFrom: new Set([String(OWNER)]),
      isActive: () => active,
      model: () => "claude-opusplan-x",
      afterFinalMs: 5,
    },
  );
});
afterEach(() => {
  control.stop();
  rmSync(root, { recursive: true, force: true });
});

const tap = (data: string, mid = lastMid(), from = OWNER, thread = THREAD) =>
  control.onCallback({
    id: "q",
    from: { id: from },
    data,
    message: {
      message_id: mid,
      message_thread_id: thread,
      chat: { id: GROUP },
    },
  } as unknown as CallbackQuery);

test("aliasOf: opusplan before opus, unknown -> none", () => {
  expect(aliasOf("claude-opusplan-x")).toBe("opusplan");
  expect(aliasOf("claude-sonnet-4-5")).toBe("sonnet");
  expect(aliasOf(undefined)).toBeUndefined();
});

test("/modello buttons mark the current model; a tap types /model <alias> and edits the message; haiku warns", async () => {
  await control.post({ kind: "model" }, s, THREAD);
  expect(markup(sentTexts()[0] as never)).toContain("✓ opusplan");
  await tap(`c:m:sonnet:${PID}`);
  expect(typed()).toEqual(["/model sonnet"]);
  expect(edits(100).at(-1)).toContain("✅ modello: sonnet");
  await tap(`c:m:haiku:${PID}`);
  expect(edits(100).at(-1)).toContain("haiku");
  expect(typed()).toEqual(["/model sonnet", "/model haiku"]);
});

test("effort: buttons, a valid typed level acts at once with its own message, max notes the session", async () => {
  await control.post({ kind: "effort" }, s, THREAD);
  await tap(`c:e:high:${PID}`);
  expect(typed()).toEqual(["/effort high"]);
  expect(edits(100).at(-1)).toBe("✅ effort: high");
  await control.post({ kind: "effort", level: "max" }, s, THREAD);
  expect(typed()).toEqual(["/effort high", "/effort max"]);
  expect(edits(lastMid()).at(-1)).toContain("max");
});

test("a visible dialog: nothing is typed and the message shows the reason", async () => {
  screen = `${IDLE}\nDo you want to proceed?\nEsc to cancel`;
  await control.post({ kind: "model" }, s, THREAD);
  await tap(`c:m:opus:${PID}`);
  expect(typed()).toEqual([]);
  expect(edits(100).at(-1)).toContain("dialogo");
});

test("compact asks first: annulla types nothing, Compatta types /compact (no arguments)", async () => {
  await control.post({ kind: "compact" }, s, THREAD);
  await tap(`c:k:n:${PID}`);
  expect(edits(100).at(-1)).toBe("annullato");
  expect(typed()).toEqual([]);
  await control.post({ kind: "compact" }, s, THREAD);
  await tap(`c:k:y:${PID}`, 101);
  expect(typed()).toEqual(["/compact"]);
});

test("busy chat: queued, replaced («sostituito»), typed once 2 s after the final, with the result", async () => {
  active = true;
  await control.post({ kind: "model" }, s, THREAD);
  await tap(`c:m:haiku:${PID}`);
  expect(edits(100).at(-1)).toContain("in coda");
  expect(
    markup({
      a: { markup: calls.filter((c) => c.m === "edit").at(-1)?.a.markup },
    }),
  ).toContain("c:x:");
  await control.post({ kind: "model" }, s, THREAD);
  await tap(`c:m:opus:${PID}`);
  expect(edits(100).at(-1)).toBe("sostituito");
  expect(typed()).toEqual([]);
  control.turnEnded(s);
  active = false;
  await Bun.sleep(60);
  expect(typed()).toEqual(["/model opus"]);
  expect(edits(101).at(-1)).toContain("✅ modello: opus");
  control.turnEnded(s);
  await Bun.sleep(30);
  expect(typed()).toEqual(["/model opus"]);
});

test("a new turn at the final: the slot keeps waiting and is never typed into a running turn (K-28)", async () => {
  active = true;
  await control.post({ kind: "effort", level: "low" }, s, THREAD);
  control.turnEnded(s);
  await Bun.sleep(40);
  expect(typed()).toEqual([]);
  active = false;
  control.turnEnded(s);
  await Bun.sleep(40);
  expect(typed()).toEqual(["/effort low"]);
});

test("«annulla» drops the slot: the final types nothing", async () => {
  active = true;
  await control.post({ kind: "effort", level: "low" }, s, THREAD);
  await tap(`c:x:${PID}`);
  expect(edits(lastMid()).at(-1)).toBe("annullato");
  active = false;
  control.turnEnded(s);
  await Bun.sleep(40);
  expect(typed()).toEqual([]);
});

test("chat end: the queued message says «chat chiusa» and nothing is typed", async () => {
  active = true;
  await control.post({ kind: "effort", level: "low" }, s, THREAD);
  control.drop(s);
  await Bun.sleep(20);
  expect(edits(lastMid()).at(-1)).toBe("chat chiusa");
  control.turnEnded(s);
  await Bun.sleep(40);
  expect(typed()).toEqual([]);
});

test("taps of a stranger are dropped; a button of another chat on the topic is «chat non attiva»", async () => {
  await control.post({ kind: "model" }, s, THREAD);
  await tap(`c:m:opus:${PID}`, 100, 999);
  await tap(`c:m:opus:${PID + 1}`);
  await tap(`c:m:bogus:${PID}`);
  expect(typed()).toEqual([]);
  expect(calls.filter((c) => c.m === "answer").map((c) => c.a.text)).toEqual([
    undefined,
    "chat non attiva",
    undefined,
  ]);
});

const MID = readFileSync(
  join(import.meta.dir, "fixtures", "pane-mid-80.txt"),
  "utf8",
);

test("a running turn seen only on the pane (esc to interrupt) queues instead of typing", async () => {
  screen = MID;
  await control.post({ kind: "effort", level: "low" }, s, THREAD);
  expect(typed()).toEqual([]);
  expect(sentTexts().at(-1)?.a.text).toContain("in coda");
  control.turnEnded(s);
  await Bun.sleep(40); // still running: stays queued
  expect(typed()).toEqual([]);
  screen = IDLE; // after /stop's Escape the pane is clear
  control.turnEnded(s);
  await Bun.sleep(40);
  expect(typed()).toEqual(["/effort low"]);
});

test("slot A queued, final, tap B within 2 s: only B is typed", async () => {
  active = true;
  await control.post({ kind: "effort", level: "low" }, s, THREAD);
  active = false;
  control.turnEnded(s);
  await control.post({ kind: "effort", level: "high" }, s, THREAD);
  await Bun.sleep(60);
  expect(typed()).toEqual(["/effort high"]);
});

test("a second, different tap during the first act is applied after it: B typed last", async () => {
  await control.post({ kind: "model" }, s, THREAD);
  const mid = lastMid();
  await Promise.all([
    tap(`c:m:opus:${PID}`, mid),
    tap(`c:m:haiku:${PID}`, mid),
  ]);
  await Bun.sleep(60);
  expect(typed()).toEqual(["/model opus", "/model haiku"]);
});

test("a tap queued behind an act in flight is dropped when the chat ends meanwhile", async () => {
  await control.post({ kind: "model" }, s, THREAD);
  const mid = lastMid();
  registry.touch = () => {
    registry.isLive = () => false; // the chat ends while A's act is still in flight
  };
  const both = Promise.all([
    tap(`c:m:opus:${PID}`, mid),
    tap(`c:m:haiku:${PID}`, mid),
  ]);
  await both;
  await Bun.sleep(30);
  expect(typed()).not.toContain("/model haiku");
});

test("a final during the send of the «in coda» message still flushes the slot", async () => {
  active = true;
  let release: () => void = () => {};
  sendGate = new Promise<void>((r) => {
    release = r;
  });
  const p = control.post({ kind: "effort", level: "high" }, s, THREAD);
  await Bun.sleep(20); // the slot is set, the send is blocked
  active = false;
  control.turnEnded(s);
  await Bun.sleep(30);
  release();
  await p;
  await Bun.sleep(30);
  expect(typed()).toEqual(["/effort high"]);
});

test("a double tap on a model types once; the buttons are stripped before typing", async () => {
  await control.post({ kind: "model" }, s, THREAD);
  const mid = lastMid();
  await Promise.all([tap(`c:m:opus:${PID}`), tap(`c:m:opus:${PID}`)]);
  expect(typed()).toEqual(["/model opus"]);
  expect(edits(mid)[0]).toBe("…");
  expect(calls.filter((c) => c.m === "edit").every((c) => !c.a.markup)).toBe(
    true,
  );
});

test("«annulla» while the choice is being typed answers «già in corso»; a stale c:x with another message id keeps the slot", async () => {
  active = true;
  await control.post({ kind: "effort", level: "low" }, s, THREAD);
  const mid = lastMid();
  await tap(`c:x:${PID}`, 999); // wrong message
  expect(edits(mid).at(-1)).toContain("in coda");
  active = false;
  control.turnEnded(s);
  await Bun.sleep(40);
  expect(typed()).toEqual(["/effort low"]);
  calls.length = 0;
  await tap(`c:x:${PID}`, mid);
  expect(calls.some((c) => c.m === "edit" && c.a.text === "annullato")).toBe(
    false,
  );
});

test("pid, liveness and effort-level guards", async () => {
  await control.post({ kind: "model" }, s, THREAD);
  await tap(`c:m:opus:${PID + 1}`); // another pid
  await tap(`c:e:turbo:${PID}`); // unknown level
  await tap(`c:m:nope:${PID}`); // unknown model
  expect(typed()).toEqual([]);
  expect(
    calls.filter((c) => c.m === "answer").some((c) => c.a.text !== undefined),
  ).toBe(true);
});
