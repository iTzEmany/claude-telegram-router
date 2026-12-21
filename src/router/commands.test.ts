import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Message } from "grammy/types";
import {
  createFakeTelegram,
  type FakeTelegram,
} from "../test/fake-telegram.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { waitFor } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createBot } from "./bot.ts";
import {
  COMMAND_MENU,
  classify,
  costsText,
  createCommands,
  sessionsText,
} from "./commands.ts";
import type { Conn } from "./conn.ts";
import { createControl, refusalText } from "./control.ts";
import { createTopicChains } from "./deliver.ts";
import { createDigest, type Digest } from "./digest.ts";
import { createInbound, HELP_TEXT, INACTIVE_TEXT } from "./inbound.ts";
import { createDownloader } from "./inbox.ts";
import { Ownership } from "./ownership.ts";
import { createPacedQueue } from "./queue.ts";
import { createQuiet, type Quiet } from "./quiet.ts";
import { Registry } from "./registry.ts";
import { createRing } from "./ring.ts";
import type { EndedChat } from "./state.ts";
import type { TerminalDeps } from "./terminal.ts";

const T = (text: string) => ({ kind: "type" as const, text });
const R = (text: string) => ({ ...T(text), raw: true as const });

test("classify table", () => {
  const c = (t: string, raw = true) =>
    classify(t, { allowRawInput: raw, botUsername: "MyBot" });
  expect(c("hello")).toEqual({ kind: "channel" });
  expect(c("/stop")).toEqual({ kind: "stop" });
  expect(c("/stop@mybot")).toEqual({ kind: "stop" });
  expect(c("/help@MyBot")).toEqual({ kind: "help" });
  expect(c("/sessions")).toEqual({ kind: "sessions" });
  expect(c("/mute")).toEqual({ kind: "mute" });
  expect(c("/terminale")).toEqual({ kind: "terminal" });
  expect(c("/schermo@mybot")).toEqual({ kind: "screen" });
  expect(c("/PC")).toEqual({ kind: "pc" });
  expect(c("/file  ~/a b.txt ")).toEqual({ kind: "file", arg: "~/a b.txt" });
  expect(c("/file")).toEqual({ kind: "file", arg: "" });
  // K-18: what is typed today stays typed
  for (const x of ["/terminal", "/filex", "/pcs", "/schermo2", "/model x"])
    expect(c(x)).toEqual(T(x));
  expect(c("/diff")).toEqual({ kind: "diff" });
  expect(c("/diffs")).toEqual(T("/diffs"));
  expect(c("/export")).toEqual({ kind: "export" });
  expect(c("/export foo")).toEqual({ kind: "export" });
  expect(c("/exports")).toEqual(T("/exports"));
  expect(c("/risorse")).toEqual({ kind: "resources" });
  expect(c("/risorse foo")).toEqual({ kind: "resources" });
  expect(c("/risorsex")).toEqual(T("/risorsex"));
  expect(c("/costi")).toEqual({ kind: "costs" });
  expect(c("/costi@mybot")).toEqual({ kind: "costs" });
  expect(c("/costix")).toEqual(T("/costix"));
  expect(c("> /file x")).toEqual(R("/file x"));
  expect(c("/pilot status")).toEqual(T("/pilot status"));
  expect(c("/pilot@MyBot status")).toEqual(T("/pilot status"));
  expect(c("/pilot@OtherBot status")).toEqual({ kind: "channel" });
  expect(c("/stop@OtherBot")).toEqual({ kind: "channel" });
  expect(c("/a@MyBot@MyBot")).toEqual({ kind: "channel" });
  expect(c("/STOP")).toEqual({ kind: "stop" });
  expect(c("/stop ")).toEqual({ kind: "stop" });
  expect(c("/help me")).toEqual({ kind: "help" });
  expect(c("/stop now")).toEqual({ kind: "stop" });
  expect(c("/sessions x")).toEqual({ kind: "sessions" });
  expect(c("/stop@mybot now")).toEqual({ kind: "stop" });
  expect(c("/stopper")).toEqual(T("/stopper"));
  expect(
    classify("/stop", {
      allowRawInput: true,
      botUsername: "MyBot",
      forwarded: true,
    }),
  ).toEqual({ kind: "channel" });
  expect(c("  /pilot x")).toEqual(T("/pilot x"));
  expect(c("/")).toEqual(T("/"));
  expect(c("/x\ny")).toEqual(T("/x\ny"));
  expect(c("/x\ry")).toEqual(T("/x\ry"));
  expect(c("/nome a\nb")).toEqual({ kind: "reject_multiline" });
  expect(c("/help\nx")).toEqual({ kind: "reject_multiline" });
  expect(c("/x@OtherBot\ny")).toEqual({ kind: "channel" });
  expect(c("> !pwd")).toEqual(R("!pwd"));
  expect(c(">  a  b")).toEqual(R(" a  b"));
  expect(c("> a\nb")).toEqual({ kind: "reject_multiline" });
  expect(c("> !pwd", false)).toEqual({ kind: "raw_disabled" });
  expect(c(">nospace")).toEqual({ kind: "channel" });
  expect(c("a > b")).toEqual({ kind: "channel" });
  expect(classify("/stop", { allowRawInput: true })).toEqual({ kind: "stop" });
  expect(classify("> x", { allowRawInput: true })).toEqual(R("x"));
});

const GROUP = -100123;
const ALLOWED = 42;
let tg: FakeTelegram;
let dir: string;
let root: string;
let registry: Registry;
let inbound: ReturnType<typeof createInbound>;
let ended: EndedChat[] = [];
let ring = createRing();
let keys: string[][]; // send-keys argv, with the pane
let screen: string;
let echoed = "";
let prompt = "❯"; // "!" after a lone "!" was typed: Claude enters shell mode
let sent: unknown[];
let openForm = false;
let failLabel = false;
const labelCalls: [number, string | undefined][] = [];
let muted = false;
let quiet: Quiet;
let digest: Digest;
const quietPosts: { html: string; ring: boolean }[] = [];
let active = true; // presence.isActive of every chat
const pcCalls: string[] = [];
const fileCalls: { session?: number; arg: string }[] = [];
const diffCalls: number[] = [];
const exportCalls: number[] = [];
let failExport = false;
let resourcesMode: "ok" | "throw" | "none" = "ok";
const shots: (number | undefined)[] = [];
const toggled: number[] = [];
const withdrawn: number[] = []; // pids whose form /annulla withdrew
const conns: Record<number, { sent: unknown[] }> = {};
const IDLE = readFileSync(
  join(import.meta.dir, "fixtures", "pane-e-idle-80.txt"),
  "utf8",
);

function setup(
  allowRawInput?: boolean,
  bot = createBot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo }),
  spillDir?: string,
) {
  const term: TerminalDeps = {
    procRoot: root,
    home: join(root, "home"),
    isLive: () => true,
    run: async (argv) => {
      if (argv.includes("#{cursor_x}")) return "2\n";
      if (argv.includes("display-message"))
        return `${argv[argv.indexOf("-t") + 1] === "%1" ? 1001 : 1002}\n`;
      if (argv.includes("capture-pane")) {
        if (!echoed && prompt === "❯") return screen;
        // the typed text shows in the input box, as in a real pane
        return screen.replace(
          // biome-ignore lint/suspicious/noControlCharactersInRegex: SGR
          /^(?:\x1b\[[\d;]*m)*❯.*$/m,
          `${prompt} ${echoed}`,
        );
      }
      if (argv.includes("send-keys")) {
        keys.push(argv);
        if (argv.includes("-l")) {
          const t = argv[argv.length - 1] ?? "";
          if (t === "!") prompt = "!";
          else echoed = t;
        }
        if (argv.includes("Enter")) {
          echoed = "";
          prompt = "❯";
        }
      }
      return "";
    },
  };
  const bot0 = bot;
  const control = createControl(
    {
      api: bot0.api,
      queue: createPacedQueue({ perMinute: 1000 }),
      groupChatId: GROUP,
    },
    {
      registry,
      terminal: term,
      allowFrom: new Set([String(ALLOWED)]),
      isActive: () => active,
      model: () => undefined,
      afterFinalMs: 5,
    },
  );
  digest = createDigest({ groupChatId: GROUP });
  quiet = createQuiet({
    state: {},
    save: () => {},
    digest,
    post: async (html, ring) => void quietPosts.push({ html, ring }),
  });
  ended = [];
  inbound = createInbound({
    ended: () => ended,
    ring,
    quiet,
    digest,
    api: bot.api,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: GROUP,
    stateDir: dir,
    ownership: new Ownership(),
    chains: createTopicChains(),
    downloader: createDownloader({
      api: bot.api,
      token: tg.token,
      inboxDir: join(dir, "inbox"),
      fetch: tg.fetch as never,
    }),
    outbox: testOutbox(bot.api, { groupChatId: GROUP }),
    allowFrom: new Set([String(ALLOWED)]),
    registry,
    forms: {
      captureText: () => false,
      withdrawOpen: (s) => {
        if (openForm) withdrawn.push(s.claudePid);
        return openForm;
      },
      domande: async () => openForm,
    },
    pc: {
      render: async () => {
        pcCalls.push("render");
        return { html: "<b>PC</b>" };
      },
    },
    files: {
      send: async (t, arg) =>
        void fileCalls.push({ session: t.session?.claudePid, arg }),
    },
    diff: { send: async (t) => void diffCalls.push(t.session.claudePid) },
    exportChat: {
      send: async (t) => {
        if (failExport) throw new Error("boom");
        exportCalls.push(t.session.claudePid);
      },
    },
    desktop: { screenshot: async (th) => void shots.push(th) },
    resources:
      resourcesMode === "none"
        ? undefined
        : {
            text: async () => {
              if (resourcesMode === "throw") throw new Error("boom");
              return "🔒 Risorse in uso\n📱 X";
            },
          },
    label: async (s, l) => {
      if (failLabel) throw new Error("boom");
      labelCalls.push([s.claudePid, l]);
    },
    labelOf: (id) => (id === 11 ? "auth" : undefined),
    mute: (s) => {
      muted = !muted;
      toggled.push(s.claudePid);
      return muted;
    },
    botId: tg.botId,
    botUsername: tg.botInfo?.username,
    allowRawInput,
    terminal: term,
    spillDir,
    now: spillDir ? () => 1 : undefined,
    presence: {
      received: () => {},
      stop: () => {},
      isActive: () => active,
    },
    control,
  });
}

beforeEach(() => {
  ring = createRing();
  muted = false;
  active = true;
  pcCalls.length = 0;
  quietPosts.length = 0;
  fileCalls.length = 0;
  diffCalls.length = 0;
  exportCalls.length = 0;
  resourcesMode = "ok";
  shots.length = 0;
  toggled.length = 0;
  spyOn(process.stderr, "write").mockImplementation(() => true);
  tg = createFakeTelegram();
  dir = tmpDir("cmd-");
  root = tmpDir("cmdproc-");
  keys = [];
  openForm = false;
  withdrawn.length = 0;
  echoed = "";
  prompt = "❯";
  sent = [];
  screen = IDLE;
  registry = new Registry({ onEnd: () => {}, isAlive: () => true });
  for (const [pid, thread, pane] of [
    [1001, 11, "%1"],
    [1002, 12, "%2"],
  ] as const) {
    mkdirSync(join(root, String(pid)));
    writeFileSync(
      join(root, String(pid), "stat"),
      `${pid} (claude) S 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0`,
    );
    const conn: Conn = { id: pid, send: (m) => sent.push(m), close() {} };
    conns[pid] = { sent };
    const { session: s } = registry.hello(conn, {
      type: "hello",
      v: 1,
      claudePid: pid,
      projectDir: `/work/proj${pid}`,
    });
    s.tmuxSocket = "/tmp/s";
    s.tmuxPane = pane;
    s.identity = { starttime: 777 };
    registry.setTopic(pid, thread, `t${pid}`);
    tg.topics.set(thread, { name: `t${pid}`, open: true });
  }
  setup();
});
afterEach(async () => {
  await stopOutboxes();
  tg.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

let mid = 100;
const msg = (text: string, thread?: number, extra: object = {}): Message =>
  ({
    message_id: ++mid,
    date: 1_700_000_000,
    chat: { id: GROUP, type: "supergroup" },
    from: { id: ALLOWED, is_bot: false, first_name: "U" },
    text,
    ...extra,
    ...(thread ? { message_thread_id: thread, is_topic_message: true } : {}),
  }) as never;
const texts = () => tg.callsOf("sendMessage").map((p) => String(p.text));
const typed = () => keys.filter((a) => a.includes("-l")).map((a) => a.at(-1));

test("/pilot status is typed exactly, with a reaction; isolated to its pane", async () => {
  await inbound.onMessage(msg(`/pilot@${tg.botInfo?.username} status`, 11));
  await waitFor(() => tg.callsOf("setMessageReaction").length === 1);
  const r = tg.callsOf("setMessageReaction")[0] as Record<string, unknown>;
  expect(r.message_id).toBe(mid);
  expect(JSON.stringify(r.reaction)).toBe('[{"type":"emoji","emoji":"✍"}]');
  expect(registry.byThread(11)?.lastActivity).toBeGreaterThan(0);
  expect(typed()).toEqual(["/pilot status"]);
  expect(keys.every((a) => a.includes("%1") && !a.includes("%2"))).toBe(true);
  expect(sent).toEqual([]);
  await inbound.onMessage(msg("> !pwd", 12));
  await waitFor(() => typed().length === 3);
  expect(typed().slice(1)).toEqual(["!", "pwd"]);
  expect(keys.at(-2)?.includes("%2")).toBe(true);
});

test("/stop: Escape and «fermato» while running; «niente in corso» and no key when idle; a dialog counts as running", async () => {
  await inbound.onMessage(msg("/stop", 11));
  await waitFor(() => texts().length === 1);
  expect(keys.map((a) => a.at(-1))).toEqual(["Escape"]);
  expect(texts()).toEqual(["⏹ <b>Fermato</b>"]);
  active = false;
  await inbound.onMessage(msg("/stop", 12));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]).toBe("ℹ️ <b>Niente in corso</b>");
  expect(keys.map((a) => a.at(-1))).toEqual(["Escape"]);
});

test("/stop: «esc to interrupt» on the pane counts as running even when presence forgot", async () => {
  active = false;
  screen = `${IDLE}\nesc to interrupt`;
  await inbound.onMessage(msg("/stop", 11));
  await waitFor(() => texts().length === 1);
  expect(keys.map((a) => a.at(-1))).toEqual(["Escape"]);
});

test("/stop with a dialog visible sends Escape even when no turn is running", async () => {
  active = false;
  screen = `${IDLE}\nEsc to cancel`;
  await inbound.onMessage(msg("/stop", 11));
  await waitFor(() => texts().length === 1);
  expect(keys.map((a) => a.at(-1))).toEqual(["Escape"]);
  expect(texts()).toEqual(["⏹ <b>Fermato</b>"]);
});

test("/stop with a native AskUserQuestion dialog open sends Escape (stop = stop) and says «fermato»", async () => {
  active = false;
  screen = readFileSync(
    join(import.meta.dir, "fixtures", "dialog", "A-initial-80.txt"),
    "utf8",
  );
  await inbound.onMessage(msg("/stop", 11));
  await waitFor(() => texts().length === 1);
  expect(keys.map((a) => a.at(-1))).toEqual(["Escape"]);
  expect(texts()).toEqual(["⏹ <b>Fermato</b>"]);
});

test("/stop twice within 2 s: one Escape, the second says «già inviato»", async () => {
  await inbound.onMessage(msg("/stop", 11));
  await inbound.onMessage(msg("/stop", 11));
  await Bun.sleep(100);
  expect(texts().sort()).toEqual(["ℹ️ <b>Già inviato</b>", "⏹ <b>Fermato</b>"]);
  expect(keys).toHaveLength(1);
});

test("K-27/K-28: /effort <level> acts at once; /model and /compact stay typed; other arguments show buttons", async () => {
  const c = (t: string) => classify(t, { allowRawInput: true });
  expect(c("/effort high")).toEqual({ kind: "effort", level: "high" });
  expect(c("/effort")).toEqual({ kind: "effort" });
  expect(c("/effort turbo")).toEqual({ kind: "effort" });
  expect(c("/effort high now")).toEqual({ kind: "effort" });
  expect(c("/modello")).toEqual({ kind: "model" });
  expect(c("/compatta")).toEqual({ kind: "compact" });
  expect(c("/model sonnet")).toEqual(T("/model sonnet"));
  expect(c("/compact")).toEqual(T("/compact"));
  active = false;
  await inbound.onMessage(msg("/model sonnet", 11));
  await inbound.onMessage(msg("/compact", 11));
  await waitFor(() => typed().length === 2);
  expect(typed()).toEqual(["/model sonnet", "/compact"]);
  await inbound.onMessage(msg("/effort high", 11));
  await waitFor(() => typed().length === 3);
  expect(typed()[2]).toBe("/effort high");
  await waitFor(() =>
    tg
      .callsOf("editMessageText")
      .some((p) => String(p.text) === "✅ effort: high"),
  );
  await inbound.onMessage(msg("/effort", 11));
  await waitFor(() => tg.callsOf("sendMessage").some((p) => p.reply_markup));
  expect(typed()).toHaveLength(3);
});

test("R-84: the three words answer a hint in General", async () => {
  for (const w of ["/modello", "/effort high", "/compatta"])
    await inbound.onMessage({
      ...msg(w, 11),
      is_topic_message: false,
      message_thread_id: undefined,
    } as Message);
  await waitFor(() => texts().length === 3);
  expect(texts()).toEqual(
    Array(3).fill("ℹ️ <b>Solo in un topic</b> · usalo nel topic della chat"),
  );
  expect(keys).toEqual([]);
});

test("/annulla withdraws the open form; with none it answers plainly; never typed", async () => {
  expect(classify("/annulla", { allowRawInput: true })).toEqual({
    kind: "cancel",
  });
  expect(COMMAND_MENU.map((m) => m.command)).toContain("annulla");
  await inbound.onMessage(msg("/annulla", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toBe("nessun modulo aperto");
  openForm = true;
  await inbound.onMessage(msg("/annulla", 11));
  await waitFor(() => withdrawn.length === 1);
  expect(withdrawn).toEqual([1001]);
  expect(texts()).toHaveLength(1);
  expect(typed()).toEqual([]);
});

test("/domande re-posts the open native form; with none it answers plainly; never typed", async () => {
  expect(classify("/domande", { allowRawInput: true })).toEqual({
    kind: "questions",
  });
  openForm = false;
  await inbound.onMessage(msg("/domande", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toBe("nessuna domanda aperta");
  openForm = true;
  await inbound.onMessage(msg("/domande", 11));
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  expect(texts()).toHaveLength(1);
  expect(typed()).toEqual([]);
});

test("/mute toggles with a silent answer and is never typed", async () => {
  await inbound.onMessage(msg("/mute", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toBe("🔕 silenziato");
  await inbound.onMessage(msg("/mute", 11));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]).toBe("🔔 suoni attivi");
  expect(toggled).toEqual([1001, 1001]);
  expect(tg.callsOf("sendMessage")[0]?.disable_notification).toBe(true);
  expect(typed()).toEqual([]);
});

test("dialog: warning with the dialog text, nothing typed", async () => {
  screen = "Do you want to proceed?\n 1. Yes\n 2. No\nEsc to cancel";
  await inbound.onMessage(msg("/pilot", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toStartWith(
    "c'è un dialogo aperto: rispondi prima a quello\n",
  );
  expect(typed()).toEqual([]);
  expect(tg.callsOf("setMessageReaction")).toEqual([]);
});

test("multi-line command and disabled raw input: notices, never typed", async () => {
  await inbound.onMessage(msg("/stop\ny", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toBe(
    "i comandi devono stare su una riga: niente è stato scritto",
  );
  setup(false);
  await inbound.onMessage(msg("> !pwd", 11));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]).toBe("ℹ️ <b>Input diretto</b>: disattivato");
  expect(keys).toEqual([]);
});

test("plain text still goes to the channel", async () => {
  await inbound.onMessage(msg("hello", 11));
  await waitFor(() => sent.length === 1);
  expect(sent[0]).toMatchObject({ type: "inbound", content: "hello" });
  expect(keys).toEqual([]);
});

test("/sessions: list in General", async () => {
  await inbound.onMessage(msg("/sessions"));
  await waitFor(() => texts().length === 1);
  const t = texts()[0] ?? "";
  expect(t).toStartWith("🗂 <b>Sessioni di oggi</b>\n\n▌ <b>Attive</b>\n");
  expect(t).toContain(
    '▸ <a href="https://t.me/c/123/11">auth</a>\n   <code>proj1001</code> · ',
  );
  expect(t).toContain('▸ <a href="https://t.me/c/123/12">proj1002</a>');
  expect(sessionsText([], GROUP)).toBe(
    "🗂 <b>Sessioni di oggi</b>\nnessuna chat oggi",
  );
});

test("sessionsText characterization: one line per chat, link, project, start and last activity; empty text", () => {
  const at = (h: number, m: number) => new Date(2026, 11, 8, h, m).getTime();
  const sess = [
    {
      threadId: 11,
      projectDir: "/home/u/alpha",
      startedAt: at(9, 5),
      lastActivity: at(10, 30),
    },
    {
      threadId: 12,
      projectDir: "/x/beta",
      startedAt: at(0, 0),
      lastActivity: at(23, 59),
    },
  ] as unknown as Parameters<typeof sessionsText>[0];
  expect(sessionsText(sess, -1001234567890)).toBe(
    '🗂 <b>Sessioni di oggi</b>\n\n▌ <b>Attive</b>\n▸ <a href="https://t.me/c/1234567890/11">alpha</a>\n   <code>alpha</code> · 09:05 · attiva · ultima attività 10:30\n▸ <a href="https://t.me/c/1234567890/12">beta</a>\n   <code>beta</code> · 00:00 · attiva · ultima attività 23:59',
  );
});

test("/sessions in a topic answers there with the same list; ended chats follow; nothing -> «nessuna chat oggi»", async () => {
  await inbound.onMessage(msg("/sessions", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]?.match(/▸ /g)).toHaveLength(2);
  expect(texts()[0]).not.toContain("General");
  const at = new Date(2026, 11, 8, 14, 7).getTime();
  ended = [
    {
      threadId: 21,
      name: "old · 1",
      startedAt: at - 1,
      endedAt: at,
      how: "interrotta",
      costUsd: 1.234,
    },
    {
      threadId: 20,
      name: "old · 2",
      startedAt: at - 2,
      endedAt: at - 60000,
      how: "finita",
      costUsd: 0,
    },
  ];
  await inbound.onMessage(msg("/sessions", 12));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]?.split("\n").slice(-6)).toEqual([
    "",
    "▌ <b>Finite</b>",
    '▸ <a href="https://t.me/c/123/21">old · 1</a>',
    "   <code>old · 1</code> · 14:06 · interrotta 14:07 · $1.23",
    '▸ <a href="https://t.me/c/123/20">old · 2</a>',
    "   <code>old · 2</code> · 14:06 · finita 14:06 · $0.00",
  ]);
  expect(sessionsText([], GROUP)).toBe(
    "🗂 <b>Sessioni di oggi</b>\nnessuna chat oggi",
  );
  expect(sessionsText([], GROUP, ended.slice(1))).toBe(
    '🗂 <b>Sessioni di oggi</b>\n\n▌ <b>Finite</b>\n▸ <a href="https://t.me/c/123/20">old · 2</a>\n   <code>old · 2</code> · 14:06 · finita 14:06 · $0.00',
  );
});

test("/help in a topic and in General", async () => {
  await inbound.onMessage(msg("/help", 11));
  await inbound.onMessage(msg("/help"));
  await waitFor(() => texts().length === 2);
  expect(texts()).toEqual([HELP_TEXT, HELP_TEXT]);
});

test("/pc posts the render silently with the refresh button, in General and in a topic; /file and /schermo dispatch with the right target; nothing is typed", async () => {
  await inbound.onMessage(msg("/pc"));
  await inbound.onMessage(msg("/pc", 11));
  await inbound.onMessage(msg("/file a b.txt"));
  await inbound.onMessage(msg("/file x.txt", 11));
  await inbound.onMessage(msg("/schermo"));
  await inbound.onMessage(msg("/schermo", 12));
  await waitFor(() => texts().length === 2 && shots.length === 2);
  expect(texts()).toEqual(["<b>PC</b>", "<b>PC</b>"]);
  const [g, t] = tg.callsOf("sendMessage");
  expect(g).not.toHaveProperty("message_thread_id");
  expect(t?.message_thread_id).toBe(11);
  for (const p of [g, t]) {
    expect(p).toMatchObject({ disable_notification: true, parse_mode: "HTML" });
    expect(JSON.stringify(p?.reply_markup)).toContain("pc:r");
  }
  expect(fileCalls).toEqual([
    { session: undefined, arg: "a b.txt" },
    { session: 1001, arg: "x.txt" },
  ]);
  expect(shots).toEqual([undefined, 12]);
  expect(keys).toEqual([]);
});

test("/diff goes to the topic's session; in General it is the topic-only hint", async () => {
  await inbound.onMessage(msg("/diff"));
  await inbound.onMessage(msg("/diff", 11));
  await waitFor(() => texts().length === 1 && diffCalls.length === 1);
  expect(texts()).toEqual([
    "ℹ️ <b>Solo in un topic</b> · usalo nel topic della chat",
  ]);
  expect(diffCalls).toEqual([1001]);
  expect(keys).toEqual([]);
});

test("/export goes to the topic's session, never typed; in General it is the topic-only hint", async () => {
  await inbound.onMessage(msg("/export"));
  await inbound.onMessage(msg("/export ignored", 11));
  await waitFor(() => texts().length === 1 && exportCalls.length === 1);
  expect(texts()).toEqual([
    "ℹ️ <b>Solo in un topic</b> · usalo nel topic della chat",
  ]);
  expect(exportCalls).toEqual([1001]);
  expect(keys).toEqual([]);
  failExport = true;
  await inbound.onMessage(msg("/export", 11));
  await waitFor(() => texts().at(-1) === "⚠️ <b>/export</b>: non riuscito");
  failExport = false;
});

test("/risorse answers in General and in a topic, never typed", async () => {
  await inbound.onMessage(msg("/risorse"));
  await inbound.onMessage(msg("/risorse x", 11));
  await waitFor(() => texts().length === 2);
  expect(texts()).toEqual([
    "🔒 Risorse in uso\n📱 X",
    "🔒 Risorse in uso\n📱 X",
  ]);
  expect(keys).toEqual([]);
  const calls = tg.callsOf("sendMessage");
  expect(calls[0]).not.toHaveProperty("message_thread_id");
  expect(calls[1]?.message_thread_id).toBe(11);
});

test("/risorse: «non riuscito» when the read throws, «non disponibile» without the service", async () => {
  resourcesMode = "throw";
  await inbound.onMessage(msg("/risorse", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()).toEqual(["⚠️ <b>/risorse</b>: non riuscito"]);
  resourcesMode = "none";
  setup();
  await inbound.onMessage(msg("/risorse"));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]).toBe("ℹ️ <b>Non disponibile</b>");
});

test("/nome sets, clears, refuses bad labels and General", async () => {
  labelCalls.length = 0;
  failLabel = false;
  await inbound.onMessage(msg("/nome  auth ", 11));
  await inbound.onMessage(msg("/nome", 11));
  await inbound.onMessage(msg(`/nome ${"x".repeat(33)}`, 11));
  await inbound.onMessage(msg("/nome a\u202Eb", 11));
  await inbound.onMessage(msg("/nome 👨\u200D💻 lavoro", 11));
  await inbound.onMessage(msg("/nome a\u0007b", 11));
  await inbound.onMessage(msg("/nome x", undefined));
  await waitFor(() => texts().length === 7);
  expect(labelCalls).toEqual([
    [1001, "auth"],
    [1001, undefined],
    [1001, "👨\u200D💻 lavoro"],
  ]);
  const got = texts();
  expect(got).toContain("✏️ nome: auth");
  expect(got).toContain("nome rimosso");
  expect(got).toContain(
    "ℹ️ <b>Solo in un topic</b> · usalo nel topic della chat",
  );
  expect(got.filter((t) => t.startsWith("nome non valido"))).toHaveLength(3);
  await inbound.onMessage(msg(`/nome ${"x".repeat(32)}`, 11));
  await waitFor(() => labelCalls.length === 4);
  failLabel = true;
  await inbound.onMessage(msg("/nome y", 11));
  await waitFor(() => texts().at(-1) === "⚠️ <b>/nome</b>: non riuscito");
  failLabel = false;
});

test("sessionsText shows labels of live and ended chats", () => {
  const live = [
    { threadId: 11, projectDir: "/p/proj", startedAt: 0, lastActivity: 0 },
    { threadId: 12, projectDir: "/p/proj", startedAt: 0, lastActivity: 0 },
  ] as unknown as Parameters<typeof sessionsText>[0];
  const done = [
    {
      threadId: 5,
      name: "proj",
      label: "old",
      startedAt: 0,
      endedAt: 0,
      how: "finita",
      costUsd: 0,
    },
  ] as EndedChat[];
  const lines = sessionsText(live, GROUP, done, (id) =>
    id === 11 ? "auth" : undefined,
  ).split("\n");
  expect(lines[3]).toContain(">auth</a>");
  expect(lines[5]).toContain(">proj</a>");
  expect(lines[9]).toContain(">old</a>");
});

test("the menu has the 26 commands (/domande added in Phase 35)", () => {
  expect(COMMAND_MENU.map((c) => c.command)).toEqual([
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

test("replies are silent", async () => {
  await inbound.onMessage(msg("/help", 11));
  await waitFor(() => texts().length === 1);
  expect(tg.callsOf("sendMessage")[0]?.disable_notification).toBe(true);
});

test("/help in General answers every time, no 60 s limit", async () => {
  await inbound.onMessage(msg("/help"));
  await inbound.onMessage(msg("/help me"));
  await waitFor(() => texts().length === 2);
  expect(texts()).toEqual([HELP_TEXT, HELP_TEXT]);
});

test("forwarded and other-bot commands go to the channel, never typed", async () => {
  await inbound.onMessage(
    msg("/pilot x", 11, { forward_origin: { type: "user" } }),
  );
  await inbound.onMessage(msg("/pilot@OtherBot x", 11));
  await waitFor(() => sent.length === 2);
  expect(keys).toEqual([]);
});

test("a stuck reaction does not hold the topic chain", async () => {
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  bot.api.setMessageReaction = () => new Promise(() => {});
  setup(true, bot);
  await inbound.onMessage(msg("/pilot", 11));
  await inbound.onMessage(msg("/stop", 11));
  await waitFor(() => keys.length === 3, 1000, "escape while reaction hangs");
});

test("order: channel message then a command in the same topic", async () => {
  await inbound.onMessage(msg("hello", 11));
  await inbound.onMessage(msg("/pilot", 11));
  await waitFor(() => typed().length === 1);
  expect(sent).toHaveLength(1);
});

test("a command in a topic without live session always answers, even twice", async () => {
  const gone = registry.byThread(11);
  if (gone) gone.conn = null;
  await inbound.onMessage(msg("/stop", 11));
  await inbound.onMessage(msg("/pilot", 11));
  await waitFor(() => texts().length === 2);
  expect(texts()).toEqual([INACTIVE_TEXT, INACTIVE_TEXT]);
  expect(keys).toEqual([]);
});

test("/sessions skips sessions that are not live", async () => {
  const gone = registry.byThread(12);
  if (gone) gone.conn = null;
  const live = spyOn(registry, "isLive").mockImplementation(
    (s) => s.claudePid === 1001,
  );
  await inbound.onMessage(msg("/sessions"));
  await waitFor(() => texts().length === 1);
  live.mockRestore();
  expect(texts()[0]?.match(/▸ /g)).toHaveLength(1);
});

test("refusalText covers every reason", () => {
  const r = (reason: string, x: object = {}) =>
    refusalText({ ok: false, reason: reason as never, ...x });
  expect(r("vim_mode")).toStartWith("modalità vim attiva");
  expect(r("bad_text")).toStartWith("testo non valido");
  expect(r("too_long")).toBe(
    "comando troppo lungo (max 700 caratteri): niente è stato scritto",
  );
  expect(r("dialog")).toBe("c'è un dialogo aperto: rispondi prima a quello");
  expect(r("dialog", { dialog: "D" })).toBe(
    "c'è un dialogo aperto: rispondi prima a quello\nD",
  );
  expect(r("dialog", { dialog: "D", leftInInput: true })).toBe(
    "c'è un dialogo aperto: il testo è rimasto nel terminale, non inviato\nD",
  );
  expect(r("not_ready")).toStartWith("chat non pronta");
  expect(r("draft")).toBe(
    "nel terminale c'è un testo non inviato: invialo o cancellalo, poi riprova",
  );
  expect(r("not_echoed")).toBe(
    "il testo è rimasto nel terminale, non inviato: controlla la chat",
  );
  expect(r("shell_mode")).toBe(
    "il terminale è in modalità shell (!): premi Esc e riprova",
  );
  expect(r("no_identity")).toBe(
    "questa chat non accetta comandi da Telegram (identità non verificata): riavviala con ctg",
  );
  for (const x of ["tmux_error", "pane_mismatch", "dead"])
    expect(r(x)).toBe("non riesco a scrivere nel terminale di questa chat");
});

test("/stop ends the typing indicator of that session", async () => {
  const stopped: number[] = [];
  const cmds = createCommands(
    {
      api: createBot(tg.token, {
        client: tg.clientOptions,
        botInfo: tg.botInfo,
      }).api,
      queue: createPacedQueue(),
      groupChatId: -1,
    } as never,
    {
      ring: { phoneTyping: () => {} },
      digest: createDigest({ groupChatId: 1 }),
      registry: new Registry({ onEnd: () => {} }),
      terminal: {} as never,
      helpText: "",
      presence: {
        stop: (s) => void stopped.push(s.claudePid),
        isActive: () => true,
      },
    },
  );
  await cmds
    .topic({ kind: "stop" }, { claudePid: 9, threadId: 3 } as never, 1, 3)
    .catch(() => {});
  expect(stopped).toEqual([9]);
});

test("costsText: per chat, totals, caps only when set, list-price footer", () => {
  const r = {
    today: [
      ["a", 2.5],
      ["b", 0.5],
    ] as [string, number][],
    todayTotal: 3,
    yesterday: 1.234,
    week: 10,
  };
  expect(costsText(r, {})).toBe(
    "💰 <b>Costi di oggi</b>\n▸ a · $2.50\n▸ b · $0.50\n<b>Totale</b> · <b>$3.00</b>\nIeri · $1.23\nUltimi 7 giorni · $10.00\n<i>stima a prezzo di listino</i>",
  );
  expect(costsText(r, { chatUsd: 5, dayUsd: 20 })).toContain(
    "Limite per chat · $5.00\nLimite giornaliero · $20.00\n<i>stima",
  );
});

test("costsText: 150 chats stay under Telegram's limit and say they were cut", () => {
  const today = Array.from({ length: 150 }, (_, i) => [
    `chat-${"x".repeat(50)}-${i}`,
    1,
  ]) as [string, number][];
  const t = costsText(
    { today, todayTotal: 150, yesterday: 0, week: 0 },
    { chatUsd: 1, dayUsd: 2 },
  );
  expect(t.length).toBeLessThanOrEqual(4096);
  expect(t).toContain("…\n");
  expect(t).toEndWith("<i>stima a prezzo di listino</i>");
});

test("/annulla <text> carries the text as the reason", () => {
  expect(classify("/annulla non serve più", { allowRawInput: true })).toEqual({
    kind: "cancel",
    reason: "non serve più",
  });
});

test("classify: /silenzio keeps its argument, /riepilogo ignores it", () => {
  const c = (t: string) => classify(t, { allowRawInput: true });
  expect(c("/silenzio 30m")).toEqual({ kind: "quiet", arg: "30m" });
  expect(c("/silenzio fino 7:30")).toEqual({ kind: "quiet", arg: "fino 7:30" });
  expect(c("/silenzio")).toEqual({ kind: "quiet", arg: "" });
  expect(c("/riepilogo x")).toEqual({ kind: "digest" });
});

test("/silenzio in General and in a topic: silent answer, usage, buttons, off", async () => {
  await inbound.onMessage(msg("/silenzio 30m"));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toStartWith("🔕 <b>Silenzio</b> · fino alle ");
  expect(quiet.isOn()).toBe(true);
  await inbound.onMessage(msg("/silenzio 30h", 11));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]).toStartWith("ℹ️ <b>Silenzio</b>: uso: /silenzio");
  await inbound.onMessage(msg("/silenzio", 12));
  await waitFor(() => texts().length === 3);
  const p = tg.callsOf("sendMessage")[2] as Record<string, unknown>;
  expect(JSON.stringify(p.reply_markup)).toContain('"q:off"');
  expect(JSON.stringify(p.reply_markup)).toContain('"q:f8"');
  expect(p.message_thread_id).toBe(12);
  await inbound.onMessage(msg("/silenzio off", 11));
  await waitFor(() => quietPosts.length === 1);
  expect(quiet.isOn()).toBe(false);
  expect(quietPosts[0]).toEqual({
    html: "🔔 <b>Silenzio finito</b>",
    ring: false,
  });
  expect(tg.callsOf("sendMessage").every((m) => m.disable_notification)).toBe(
    true,
  );
  expect(typed()).toEqual([]);
});

test("/riepilogo: General covers all chats, a topic only its own; silent; moves baselines", async () => {
  for (const pid of [1001, 1002]) {
    const s = registry.byThread(pid === 1001 ? 11 : 12) as never;
    digest.count(s, "final");
    digest.final(s, "SECRET first line");
  }
  await inbound.onMessage(msg("/riepilogo", 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toContain("t1001");
  expect(texts()[0]).not.toContain("t1002");
  await inbound.onMessage(msg("/riepilogo", 11));
  await waitFor(() => texts().length === 2);
  expect(texts()[1]).toBe("📋 <b>Riepilogo</b>\nniente di nuovo");
  await inbound.onMessage(msg("/riepilogo"));
  await waitFor(() => texts().length === 3);
  expect(texts()[2]).toContain("t1002");
  expect(
    tg
      .callsOf("sendMessage")
      .every((m) => m.disable_notification && m.parse_mode === "HTML"),
  ).toBe(true);
  expect(typed()).toEqual([]);
});

test("a line typed from the phone: its prompt record does not open the presence window, a later terminal prompt does (R-91)", async () => {
  const who = { claudePid: 1001 };
  ring.terminalPrompt(who); // the owner was at the PC
  await inbound.onMessage(msg("> hola", 11));
  await waitFor(() => typed().length === 1);
  expect(ring.rings("final", who)).toBe(true); // the phone ended the window
  ring.terminalPrompt(who); // the hook reports the line typed by typeLine
  expect(ring.rings("final", who)).toBe(true);
  ring.terminalPrompt(who); // a real terminal prompt
  expect(ring.rings("final", who)).toBe(false);
});

test("a refused phone line leaves no mark: the next terminal prompt opens the window", async () => {
  const who = { claudePid: 1001 };
  await inbound.onMessage(msg("> !", 11)); // bad_text: refused
  await waitFor(() => tg.callsOf("sendMessage").length >= 1);
  ring.terminalPrompt(who);
  expect(ring.rings("final", who)).toBe(false);
});

test("sessionsText stays under Telegram's 4096 limit and says it cut", () => {
  const live = Array.from({ length: 40 }, (_, i) => ({
    threadId: 100 + i,
    projectDir: `/x/${"p".repeat(100)}`,
    startedAt: 1,
    lastActivity: 2,
  })) as unknown as Parameters<typeof sessionsText>[0];
  const done = Array.from({ length: 20 }, (_, i) => ({
    threadId: i + 1,
    name: "n".repeat(128),
    startedAt: 1,
    endedAt: 2,
    how: "finita" as const,
    costUsd: 1,
  }));
  const t = sessionsText(live, GROUP, done);
  expect(t.length).toBeLessThanOrEqual(4096);
  expect(t.endsWith("…")).toBe(true);
});

const SPILL_LINE = (p: string) =>
  `/refactor (richiesta completa nel file ${p}: leggilo prima di iniziare)`;

test("D-279: a long or multi-line slash command is spilled to a file", async () => {
  const spill = join(dir, "spill");
  setup(true, undefined, spill);
  const long = "x".repeat(800);
  await inbound.onMessage(msg(`/refactor ${long}`, 11));
  await waitFor(() => typed().length === 1);
  const files = () => readdirSync(spill).sort();
  const p = join(spill, files()[0] as string);
  expect(files()[0]).toMatch(/^1-[0-9a-f]{12}-cmd\.md$/);
  expect(typed()).toEqual([SPILL_LINE(p)]);
  expect(readFileSync(p, "utf8")).toBe(long);
  expect(statSync(p).mode & 0o777).toBe(0o600);
  expect(statSync(spill).mode & 0o777).toBe(0o700);
  // same millisecond: a second file, the first one untouched
  await inbound.onMessage(msg("/refactor a\nb", 11));
  await waitFor(() => typed().length === 2);
  expect(files().length).toBe(2);
  expect(readFileSync(p, "utf8")).toBe(long);
  const q = join(spill, files().find((f) => join(spill, f) !== p) as string);
  expect(readFileSync(q, "utf8")).toBe("a\nb");
  expect(typed()[1]).toBe(SPILL_LINE(q));
});

test("D-279: a short single-line command is typed as is, no file", async () => {
  const spill = join(dir, "spill");
  setup(true, undefined, spill);
  await inbound.onMessage(msg("/refactor x", 11));
  await waitFor(() => typed().length === 1);
  expect(typed()).toEqual(["/refactor x"]);
  expect(existsSync(spill)).toBe(false);
});

test("D-279: a failed write types nothing and answers «non riuscito»", async () => {
  const spill = join(dir, "notadir");
  writeFileSync(spill, "");
  setup(true, undefined, spill);
  await inbound.onMessage(msg("/refactor a\nb", 11));
  await waitFor(() => texts().at(-1) === "⚠️ <b>Messaggio</b>: non riuscito");
  expect(keys).toEqual([]);
});

test("D-279: a long raw `> /…` line is never spilled (too_long as before)", async () => {
  const spill = join(dir, "spill");
  setup(true, undefined, spill);
  await inbound.onMessage(msg(`> /x ${"y".repeat(800)}`, 11));
  await waitFor(() => texts().length === 1);
  expect(texts()[0]).toContain("troppo lungo");
  expect(keys).toEqual([]);
  expect(existsSync(spill)).toBe(false);
});
