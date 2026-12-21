// Shared by the router end-to-end tests: a real router on the fake Bot API, plus NDJSON plugin clients.

import { chmodSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { type RouterOptions, startRouter } from "../router/router.ts";
import {
  createLineDecoder,
  encode,
  type PluginMessage,
  parseRouterMessage,
  type RouterMessage,
} from "../shared/protocol.ts";
import { createFakeTelegram, type FakeTelegram } from "./fake-telegram.ts";
import { tmpDir } from "./setup.ts";

export const GROUP = -1001234;
export const USER = 42;

export async function waitFor(
  cond: () => boolean,
  ms = 3000,
  what = "condition",
): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export interface Client {
  pid: number;
  msgs: RouterMessage[];
  closed: boolean;
  send(m: PluginMessage): void;
  next<K extends RouterMessage["type"]>(
    type: K,
    from?: number,
  ): Promise<Extract<RouterMessage, { type: K }>>;
  close(): void;
}

export type Harness = {
  tg: FakeTelegram;
  dir: string;
  stateDir: string;
  socketPath: string;
  router: { stop(): Promise<void> };
  clients: Client[];
  fatal: number;
  /** A project dir whose basename is `name`. */
  project(name: string): string;
  /** Connect and say hello; resolves once connected (not welcomed). */
  connect(pid: number, projectDir: string, hello?: boolean): Promise<Client>;
  /** connect + wait for the welcome. */
  join(
    pid: number,
    projectDir: string,
  ): Promise<{ c: Client; threadId: number; name: string }>;
  ready: Promise<void>;
  restart(extra?: Partial<RouterOptions>): Promise<void>;
  stop(): Promise<void>;
};

export async function startHarness(
  opts: {
    config?: boolean;
    wrapFetch?: (inner: typeof fetch) => typeof fetch;
    router?: Partial<RouterOptions>;
    dir?: string;
    /** Runs before the router boots (seed state.json, fake topics). */
    setup?: (tg: FakeTelegram, stateDir: string) => void;
    /** Do not wait for startRouter: `h.ready` resolves when it is up. */
    defer?: boolean;
    /** Make the router call getMe itself. */
    getMe?: boolean;
  } = {},
): Promise<Harness> {
  const tg = createFakeTelegram({ chatId: GROUP });
  // sun_path is limited to ~108 bytes: keep the directory short
  const dir = opts.dir ?? tmpDir("tgr-");
  chmodSync(dir, 0o700);
  const stateDir = join(dir, "s");
  mkdirSync(stateDir, { recursive: true });
  const socketPath = join(dir, "r.sock");
  const clients: Client[] = [];
  const fetchFn = (
    opts.wrapFetch ? opts.wrapFetch(tg.fetch as typeof fetch) : tg.fetch
  ) as typeof fetch;
  const h: Harness = {
    tg,
    dir,
    stateDir,
    socketPath,
    clients,
    router: undefined as never,
    ready: Promise.resolve(),
    fatal: 0,
    project(name) {
      const p = join(dir, "p", name);
      mkdirSync(p, { recursive: true });
      return p;
    },
    async connect(pid, projectDir, hello = true) {
      const msgs: RouterMessage[] = [];
      const decode = createLineDecoder(() => {});
      const sock = net.connect(socketPath);
      await new Promise<void>((res, rej) => {
        sock.once("connect", res);
        sock.once("error", rej);
      });
      sock.on("error", () => {});
      sock.on("data", (chunk) => {
        for (const raw of decode(chunk)) {
          const m = parseRouterMessage(raw);
          if (m) msgs.push(m);
        }
      });
      const c: Client = {
        pid,
        msgs,
        closed: false,
        send: (m) => void sock.write(encode(m)),
        async next(type, from = 0) {
          await waitFor(
            () => msgs.slice(from).some((m) => m.type === type),
            2000,
            `${type} for ${pid}`,
          );
          return msgs.slice(from).find((m) => m.type === type) as never;
        },
        close: () => sock.end(),
      };
      sock.on("close", () => {
        c.closed = true;
      });
      clients.push(c);
      if (hello) c.send({ type: "hello", v: 1, claudePid: pid, projectDir });
      return c;
    },
    async join(pid, projectDir) {
      const c = await h.connect(pid, projectDir);
      const w = await c.next("welcome");
      return { c, threadId: w.threadId, name: w.topicName };
    },
    async restart(extra = {}) {
      await h.router.stop();
      h.router = await boot(extra);
    },
    async stop() {
      try {
        await h.ready.catch(() => {});
        for (const c of clients) c.close();
        await h.router?.stop();
        tg.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
  const boot = (extra: Partial<RouterOptions>) =>
    startRouter({
      stateDir,
      socketPath,
      token: tg.token,
      config:
        opts.config === false
          ? null
          : { groupChatId: GROUP, allowRawInput: true },
      allowFrom: [String(USER)],
      client: { ...tg.clientOptions, fetch: fetchFn as never },
      botInfo: opts.getMe ? undefined : tg.botInfo,
      fetch: fetchFn,
      perMinute: 1000,
      isAlive: () => true,
      pollBackoffMs: () => 5,
      // no real gsettings, no alert pass during a test
      pc: { vitals: async () => [], alertMs: 3_600_000 },
      // never the host's transcripts or device locks
      exportChat: { projectsRoot: join(dir, "projects") },
      resources: { lockDir: join(dir, "locks"), isAlive: () => true },
      onFatal: () => {
        h.fatal++;
      },
      ...opts.router,
      ...extra,
    });
  opts.setup?.(tg, stateDir);
  if (opts.defer) {
    h.ready = boot({}).then((r) => {
      h.router = r;
    });
    return h;
  }
  h.router = await boot({});
  return h;
}

/** Counts getUpdates calls and the most in flight at once. */
export function countPolls(): {
  wrap: (inner: typeof fetch) => typeof fetch;
  count: () => number;
  maxInFlight: () => number;
  payloads: Record<string, unknown>[];
} {
  const payloads: Record<string, unknown>[] = [];
  let n = 0;
  let inflight = 0;
  let max = 0;
  return {
    count: () => n,
    maxInFlight: () => max,
    payloads,
    wrap: (inner) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (!url.endsWith("/getUpdates")) return inner(input, init);
        n++;
        if (typeof init?.body === "string")
          payloads.push(JSON.parse(init.body));
        max = Math.max(max, ++inflight);
        try {
          return await inner(input, init);
        } finally {
          inflight--;
        }
      }) as typeof fetch,
  };
}
