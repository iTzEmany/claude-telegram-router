// Outbox spec "Done when": the real router (`bun src/router/main.ts`) killed with SIGKILL at the bad moments, on a fake
// Bot API served over HTTP. Each test owns its dirs, router processes, live "claude" pids (sleep), sockets and server.
import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { Subprocess } from "bun";
import {
  createLineDecoder,
  encode,
  type PluginMessage,
  parseRouterMessage,
  type RouterMessage,
} from "../shared/protocol.ts";
import {
  type FakeBotServer,
  startFakeBotServer,
} from "../test/fake-bot-server.ts";
import { waitFor } from "../test/router-harness.ts";
import { shortTmpDir, tmpDir } from "../test/setup.ts";

const GROUP = -1001234;
const USER = 42;
const REPO = join(import.meta.dir, "..", "..");

type Client = {
  msgs: RouterMessage[];
  send(m: PluginMessage | object): void;
  close(): void;
};
type Run = {
  srv: FakeBotServer;
  state: string;
  xdg: string;
  home: string;
  router: Subprocess<"ignore", "ignore", "pipe"> | null;
  logs: string;
  procs: Subprocess[];
  socks: net.Socket[];
};
let r: Run;

afterEach(async () => {
  for (const s of r.socks) s.destroy();
  for (const p of r.procs) p.kill("SIGKILL");
  await Promise.all(r.procs.map((p) => p.exited));
  r.srv.close();
  rmSync(r.xdg, { recursive: true, force: true });
});

function setup(): Run {
  const dir = tmpDir("tgc-");
  const state = join(dir, "s");
  mkdirSync(state, { recursive: true });
  // sockets: a short path (108-byte limit), not the host's XDG_RUNTIME_DIR
  const xdg = shortTmpDir("oc-");
  const srv = startFakeBotServer(GROUP);
  writeFileSync(join(state, ".env"), `TELEGRAM_BOT_TOKEN=${srv.tg.token}\n`, {
    mode: 0o600,
  });
  writeFileSync(
    join(state, "router.json"),
    JSON.stringify({ groupChatId: GROUP }),
  );
  writeFileSync(
    join(state, "access.json"),
    JSON.stringify({ allowFrom: [String(USER)] }),
  );
  r = {
    srv,
    state,
    xdg,
    home: dir,
    router: null,
    logs: "",
    procs: [],
    socks: [],
  };
  return r;
}

const sockPath = () => join(r.xdg, "telegram-router.sock");
const journal = () => join(r.state, "outbox", "journal.jsonl");

async function boot(): Promise<void> {
  const p = Bun.spawn([process.execPath, "src/router/main.ts"], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      HOME: r.home, // never the host's ~/.claude
      TELEGRAM_ROUTER_STATE_DIR: r.state,
      XDG_RUNTIME_DIR: r.xdg,
      TELEGRAM_ROUTER_API_ROOT: r.srv.root,
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  r.procs.push(p);
  r.router = p;
  const start = r.logs.length;
  void (async () => {
    const dec = new TextDecoder();
    for await (const chunk of p.stderr) r.logs += dec.decode(chunk);
  })();
  await waitFor(
    () => r.logs.slice(start).includes("router.started"),
    15_000,
    "router.started",
  );
}

async function kill(): Promise<void> {
  r.router?.kill("SIGKILL");
  await r.router?.exited;
  r.router = null;
}

/** A live process standing in for a claude pid (the registry checks liveness and identity). */
function claudePid(): number {
  const p = Bun.spawn(["sleep", "600"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  r.procs.push(p);
  return p.pid;
}

async function connect(hello?: {
  pid: number;
  project: string;
}): Promise<Client> {
  const sock = net.connect(sockPath());
  await new Promise<void>((res, rej) => {
    sock.once("connect", res);
    sock.once("error", rej);
  });
  sock.on("error", () => {});
  r.socks.push(sock);
  const msgs: RouterMessage[] = [];
  const decode = createLineDecoder(() => {});
  sock.on("data", (chunk) => {
    for (const raw of decode(chunk)) {
      const m = parseRouterMessage(raw);
      if (m) msgs.push(m);
    }
  });
  const c: Client = {
    msgs,
    send: (m) => void sock.write(encode(m as PluginMessage)),
    close: () => sock.end(),
  };
  if (hello)
    c.send({
      type: "hello",
      v: 1,
      claudePid: hello.pid,
      projectDir: hello.project,
    });
  return c;
}

/** A chat says hello and gets its topic. */
async function join_(
  pid: number,
  name: string,
): Promise<{ c: Client; thread: number; project: string }> {
  const project = join(r.home, "p", name);
  mkdirSync(project, { recursive: true });
  const c = await connect({ pid, project });
  await waitFor(
    () => c.msgs.some((m) => m.type === "welcome"),
    10_000,
    "welcome",
  );
  const w = c.msgs.find((m) => m.type === "welcome") as Extract<
    RouterMessage,
    { type: "welcome" }
  >;
  return { c, thread: w.threadId, project };
}

async function final(pid: number, text: string): Promise<void> {
  const hook = await connect(); // the Stop hook: its own connection, no hello
  hook.send({
    type: "mirror",
    v: 1,
    claudePid: pid,
    kind: "final",
    text,
    parts: [{ html: text, plain: text }],
  });
}
let toolId = 0;
const reply = (c: Client, text: string) =>
  c.send({
    type: "tool",
    id: `t${++toolId}`,
    name: "reply",
    args: { chat_id: String(GROUP), text },
  });

/** Texts of the messages Telegram accepted into `thread`, in order (a held answer counts: the message exists). */
const texts = (thread: number) =>
  r.srv.results
    .filter(
      (x) =>
        x.method === "sendMessage" && x.payload.message_thread_id === thread,
    )
    .map((x) => String(x.payload.text));
const count = (thread: number, t: string) =>
  texts(thread).filter((x) => x === t).length;

/** The items are journaled, then kept ≥ 100 ms (spec 1: "read from a socket and kept for 100 ms"). */
async function journaled(...ts: string[]): Promise<void> {
  await waitFor(
    () =>
      existsSync(journal()) &&
      ts.every((t) => readFileSync(journal(), "utf8").includes(t)),
    5000,
    "journaled",
  );
  await Bun.sleep(150);
}

/** Order barrier: a later reply in the same topic arrives only after everything queued before it. */
async function barrier(c: Client, thread: number, tag: string): Promise<void> {
  reply(c, tag);
  await waitFor(() => count(thread, tag) > 0, 30_000, tag);
}

test("killed between reading and sending: after restart each item arrives once, in order", async () => {
  setup();
  await boot();
  const pid = claudePid();
  const { c, thread, project } = await join_(pid, "alpha");
  r.srv.down();
  await final(pid, "a-final");
  await journaled("a-final"); // the hook and the plugin use two sockets: fix the read order
  reply(c, "a-reply");
  await journaled("a-reply");
  await kill();
  r.srv.up();
  await boot();
  const again = await connect({ pid, project });
  await waitFor(
    () => again.msgs.some((m) => m.type === "welcome"),
    10_000,
    "welcome after restart",
  );
  await barrier(again, thread, "a-end");
  expect(texts(thread).filter((t) => t.startsWith("a-"))).toEqual([
    "a-final",
    "a-reply",
    "a-end",
  ]);
}, 60_000);

test("killed between sending and recording: the in-flight send may repeat once, the rest once, in order", async () => {
  setup();
  await boot();
  const pid = claudePid();
  const { c, thread, project } = await join_(pid, "beta");
  r.srv.hang("sendMessage", (p) => p.text === "b-1"); // reaches Telegram, the answer never comes back
  reply(c, "b-1");
  await waitFor(() => r.srv.held === 1, 10_000, "b-1 in flight");
  await final(pid, "b-2");
  await journaled("b-2");
  reply(c, "b-3");
  await journaled("b-3");
  await kill();
  r.srv.release();
  await boot();
  const again = await connect({ pid, project });
  await waitFor(
    () => again.msgs.some((m) => m.type === "welcome"),
    10_000,
    "welcome after restart",
  );
  await barrier(again, thread, "b-end");
  const got = texts(thread).filter((t) => t.startsWith("b-"));
  const duplicates = count(thread, "b-1");
  console.log(
    `outbox-crash case b: the in-flight item reached Telegram ${duplicates} time(s)`,
  );
  expect(duplicates).toBeGreaterThanOrEqual(1);
  expect(duplicates).toBeLessThanOrEqual(2);
  expect(got.slice(duplicates)).toEqual(["b-2", "b-3", "b-end"]); // the repeat comes before everything after it
  expect(got.slice(0, duplicates).every((t) => t === "b-1")).toBe(true);
}, 60_000);

test("torn write: a garbage line and a torn tail are skipped with one log, valid items still go", async () => {
  setup();
  await boot();
  const pid = claudePid();
  const { c, thread, project } = await join_(pid, "gamma");
  r.srv.down();
  reply(c, "c-1");
  await journaled("c-1");
  await final(pid, "c-2");
  await journaled("c-2");
  await kill();
  appendFileSync(journal(), 'deadbeef {"t":"put","garbage"\n0000');
  r.srv.up();
  const before = r.logs.length;
  await boot();
  expect(r.logs.slice(before).match(/outbox\.corrupt/g)).toEqual([
    "outbox.corrupt",
  ]);
  expect(r.logs.slice(before)).toContain("outbox.corrupt lines=2");
  const again = await connect({ pid, project });
  await waitFor(
    () => again.msgs.some((m) => m.type === "welcome"),
    10_000,
    "welcome after restart",
  );
  await barrier(again, thread, "c-end");
  expect(texts(thread).filter((t) => t.startsWith("c-"))).toEqual([
    "c-1",
    "c-2",
    "c-end",
  ]);
}, 60_000);

test("Telegram down, then up: delivery resumes without a restart; a failing topic does not stall another", async () => {
  setup();
  await boot();
  const x = await join_(claudePid(), "xray");
  const y = await join_(claudePid(), "yank");
  r.srv.down();
  for (const [chat, tag] of [
    [x, "x"],
    [y, "y"],
  ] as const) {
    reply(chat.c, `${tag}-1`);
    reply(chat.c, `${tag}-2`);
    reply(chat.c, `${tag}-3`);
  }
  await journaled("x-3", "y-3");
  // x's topic answers 5xx once Telegram is back: the outbox Api rethrows it at once (no autoRetry holding the shared
  // paced queue), x backs off, y's goes through
  r.srv.fail(
    "sendMessage",
    { error_code: 500, description: "Internal Server Error" },
    {
      match: (p) => p.message_thread_id === x.thread,
    },
  );
  r.srv.up();
  await waitFor(
    () => count(y.thread, "y-3") === 1,
    30_000,
    "y delivered while x fails",
  );
  expect(texts(y.thread).filter((t) => t.startsWith("y-"))).toEqual([
    "y-1",
    "y-2",
    "y-3",
  ]);
  expect(texts(x.thread).filter((t) => t.startsWith("x-"))).toEqual([]);
  const refused = r.srv.tg
    .callsOf("sendMessage")
    .filter((p) => p.message_thread_id === x.thread && p.text === "x-1");
  expect(refused.length).toBeGreaterThan(0); // x really was failing meanwhile
  r.srv.clear();
  await waitFor(
    () => count(x.thread, "x-3") === 1,
    40_000,
    "x delivered after its errors stop",
  );
  expect(texts(x.thread).filter((t) => t.startsWith("x-"))).toEqual([
    "x-1",
    "x-2",
    "x-3",
  ]);
  expect(r.router?.exitCode).toBeNull(); // the same process all along
}, 90_000);
