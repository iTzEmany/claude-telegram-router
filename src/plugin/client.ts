import {
  createLineDecoder,
  encode,
  type Hello,
  helloSchema,
  MAX_LINE_BYTES,
  type PluginMessage,
  parseRouterMessage,
  TOOL_NAMES,
} from "../shared/protocol.ts";

export type PermissionRequest = Omit<
  Extract<PluginMessage, { type: "permission_request" }>,
  "type"
>;
export type ToolOutcome =
  | { ok: true; text: string }
  | { ok: false; error: string };
export type ClientEvents = {
  onInbound(content: string, meta: Record<string, string>): void;
  onPermission(requestId: string, behavior: "allow" | "deny"): void;
  // afterDown: this welcome follows a failed first attempt or a lost connection (D-45 notice)
  onConnected(info: {
    topicName: string;
    threadId: number;
    chatId: string;
    afterDown: boolean;
  }): void;
};
export interface RouterClient {
  start(): void;
  call(name: string, args: unknown): Promise<ToolOutcome>;
  // relays Claude Code's permission prompt; kept (last 20, 30 min) until the router's verdict and sent again after a reconnect
  permissionRequest(p: PermissionRequest): void;
  bye(): Promise<void>; // sends bye if connected, closes and stops; resolves within 500 ms
  stop(): void; // like bye without sending anything
  readonly connected: boolean;
}

const MAX_PENDING = 64;
const KEEP_MAX = 20;
const KEEP_MS = 30 * 60_000;
const NO_DIR =
  "this folder's path contains control characters: Telegram is unavailable for this chat";
const NOT_RUNNING =
  "router not running: Telegram is unavailable for this chat (start it with: systemctl --user start telegram-router)";

export function helloFromEnv(
  env: Record<string, string | undefined>,
  cwd: string,
  ppid: number,
): Omit<Hello, "type" | "v"> | undefined {
  // same limits as the router's helloSchema: an invalid field is dropped, never sent
  const valid = <
    K extends "sessionId" | "projectDir" | "tmuxSocket" | "tmuxPane",
  >(
    k: K,
    v: unknown,
  ) =>
    v !== undefined && helloSchema.shape[k].safeParse(v).success
      ? v
      : undefined;
  const sessionId = valid(
    "sessionId",
    env.CLAUDE_CODE_SESSION_ID || undefined,
  ) as string | undefined;
  const tmuxSocket = valid("tmuxSocket", env.TMUX?.split(",")[0]) as
    | string
    | undefined;
  const tmuxPane = valid("tmuxPane", env.TMUX_PANE) as string | undefined;
  const projectDir = (valid("projectDir", env.CLAUDE_PROJECT_DIR) ??
    valid("projectDir", cwd)) as string | undefined;
  if (projectDir === undefined) return undefined; // the router would drop the hello forever
  return {
    // Claude Code does not set CLAUDE_PID for the plugin and an inherited one would collapse chats: the parent is Claude Code
    claudePid: ppid,
    ...(sessionId && { sessionId }),
    projectDir,
    ...(tmuxSocket && { tmuxSocket }),
    ...(tmuxPane && { tmuxPane }),
  };
}

const warn = (what: string) => process.stderr.write(`tgrouter: ${what}\n`);

export function createRouterClient(opts: {
  socketPath: string;
  hello: Omit<Hello, "type" | "v"> | undefined; // undefined: no valid project dir, never connect
  events: ClientEvents;
  retryMs?: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  helloTimeoutMs?: number;
  now?: () => number; // clock for the kept requests' age (tests)
  stableMs?: number; // a lost connection counts as "router was down" only if it lived this long
}): RouterClient {
  const retryMs = opts.retryMs ?? 5000;
  const timeoutMs = opts.timeoutMs ?? 2000;
  const connectTimeoutMs = opts.connectTimeoutMs ?? 1000;
  const helloTimeoutMs = opts.helloTimeoutMs ?? 2000;
  const stableMs = opts.stableMs ?? 10_000;
  const now = opts.now ?? Date.now;

  type Sock = Bun.Socket<undefined>;
  type Pending = { resolve(o: ToolOutcome): void; timer: Timer };
  const pending = new Map<string, Pending>();
  let sock: Sock | undefined;
  let connected = false;
  let down = false;
  let stopped = false;
  let started = false;
  let refused: string | undefined;
  let retryTimer: Timer | undefined;
  let nextId = 1;
  let welcomedAt = 0;
  let helloTimer: Timer | undefined;
  let outbox: Uint8Array[] = [];
  // permission requests with no verdict yet; `sent` false = the router has not (or no longer) got it
  const kept = new Map<
    string,
    { p: PermissionRequest; at: number; sent: boolean }
  >();
  const resendKept = () => {
    for (const [id, k] of kept) {
      if (now() - k.at > KEEP_MS) kept.delete(id);
      else if (!k.sent && sock && connected) {
        k.sent = true;
        send(sock, { type: "permission_request", ...k.p, resent: true });
      }
    }
  };
  let onDrained: (() => void) | undefined;
  let onClosed: (() => void) | undefined;

  const settle = (id: string, o: ToolOutcome) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(o);
  };
  const failAll = (error: string) => {
    for (const id of [...pending.keys()]) settle(id, { ok: false, error });
  };

  const flush = (s: Sock) => {
    while (outbox.length > 0) {
      const head = outbox[0] as Uint8Array;
      const n = Math.max(0, s.write(head));
      if (n < head.length) {
        outbox[0] = head.subarray(n);
        return;
      }
      outbox.shift();
    }
    onDrained?.();
  };
  const enqueue = (s: Sock, b: Uint8Array) => {
    outbox.push(b);
    flush(s);
  };
  const send = (s: Sock, msg: PluginMessage) => {
    try {
      enqueue(s, Buffer.from(encode(msg)));
    } catch {
      /* the close handler reports the loss */
    }
  };

  const lost = (s: Sock) => {
    if (s !== sock) return;
    if (connected && Date.now() - welcomedAt >= stableMs) down = true;
    sock = undefined;
    connected = false;
    refused = undefined;
    clearTimeout(helloTimer);
    outbox = [];
    for (const k of kept.values()) k.sent = false;
    failAll("router connection lost");
    schedule();
  };
  const schedule = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void connect();
    }, retryMs);
  };

  async function connect(): Promise<void> {
    const hello = opts.hello;
    if (stopped || !hello) return;
    const decode = createLineDecoder(() => warn("bad line from router"));
    let s: Sock | undefined;
    let timer: Timer | undefined;
    try {
      const attempt = Bun.connect<undefined>({
        unix: opts.socketPath,
        socket: {
          open(sk) {
            if (stopped) {
              sk.end();
              return;
            }
            if (sock) {
              sk.end(); // late connect after the attempt timed out
              return;
            }
            sock = sk;
            send(sk, { type: "hello", v: 1, ...hello });
            helloTimer = setTimeout(() => {
              if (sk !== sock || connected) return;
              down = true;
              sk.terminate();
              lost(sk);
            }, helloTimeoutMs);
          },
          drain(sk) {
            flush(sk);
          },
          data(sk, chunk) {
            if (sk !== sock) return;
            for (const raw of decode(chunk)) {
              const m = parseRouterMessage(raw);
              if (!m) continue;
              try {
                onMessage(sk, m);
              } catch {
                warn("handler error");
              }
            }
          },
          close: (sk) => {
            onClosed?.();
            lost(sk);
          },
          error: () => {},
        },
      });
      attempt.catch(() => {}); // late failure after the timeout
      s = await Promise.race([
        attempt,
        new Promise<never>((_, rej) => {
          timer = setTimeout(
            () => rej(new Error("connect timeout")),
            connectTimeoutMs,
          );
        }),
      ]);
    } catch {
      down = true;
      refused = undefined;
      schedule();
      return;
    } finally {
      clearTimeout(timer);
    }
    if (stopped) s.end(); // stopped while connecting
  }

  function onMessage(
    s: Sock,
    m: NonNullable<ReturnType<typeof parseRouterMessage>>,
  ) {
    switch (m.type) {
      case "welcome": {
        connected = true;
        welcomedAt = Date.now();
        clearTimeout(helloTimer);
        refused = undefined;
        const afterDown = down;
        down = false;
        opts.events.onConnected({
          topicName: m.topicName,
          threadId: m.threadId,
          chatId: m.chatId,
          afterDown,
        });
        resendKept();
        break;
      }
      case "inbound":
        opts.events.onInbound(m.content, m.meta);
        break;
      case "permission":
        kept.delete(m.request_id);
        opts.events.onPermission(m.request_id, m.behavior);
        break;
      case "result":
        settle(
          m.id,
          m.ok ? { ok: true, text: m.text } : { ok: false, error: m.error },
        );
        break;
      case "refused":
        s.end();
        lost(s);
        refused = m.reason; // after lost(), which clears it
        down = true;
        break;
    }
  }

  const shutdown = () => {
    stopped = true;
    clearTimeout(retryTimer);
    clearTimeout(helloTimer);
    retryTimer = undefined;
    failAll("router connection closed");
  };

  return {
    get connected() {
      return connected;
    },
    start() {
      if (started) return;
      started = true;
      void connect();
    },
    async call(name, args) {
      if (!(TOOL_NAMES as readonly string[]).includes(name))
        return { ok: false, error: `unknown tool ${name}` };
      if (!opts.hello) return { ok: false, error: NO_DIR };
      // a refusal stays the answer while the client retries, until a welcome or a failed connect clears it
      if (!connected)
        return {
          ok: false,
          error: refused
            ? `router refused this chat: ${refused}`
            : sock
              ? "router is connecting: retry in a moment"
              : NOT_RUNNING,
        };
      if (pending.size >= MAX_PENDING)
        return { ok: false, error: "too many pending calls" };
      const id = String(nextId++);
      let line: Buffer;
      try {
        line = Buffer.from(
          encode({ type: "tool", id, name: name as never, args }),
        );
      } catch {
        return { ok: false, error: "arguments cannot be serialized" };
      }
      if (line.length > MAX_LINE_BYTES)
        return { ok: false, error: "arguments too large" };
      const s = sock as Sock; // connected implies a current socket
      return new Promise<ToolOutcome>((resolve) => {
        const timer = setTimeout(
          () =>
            settle(id, {
              ok: false,
              error: `router did not answer within ${timeoutMs / 1000} s`,
            }),
          timeoutMs,
        );
        pending.set(id, { resolve, timer });
        try {
          enqueue(s, line);
        } catch {
          /* the close handler reports the loss */
        }
      });
    },
    permissionRequest(p) {
      for (const [id, k] of kept) if (now() - k.at > KEEP_MS) kept.delete(id);
      kept.delete(p.request_id);
      kept.set(p.request_id, { p, at: now(), sent: false });
      while (kept.size > KEEP_MAX)
        kept.delete(kept.keys().next().value as string);
      if (!connected || !sock) return;
      (kept.get(p.request_id) as { sent: boolean }).sent = true;
      send(sock, { type: "permission_request", ...p });
    },
    async bye() {
      const s = sock;
      const wasConnected = connected;
      shutdown();
      sock = undefined;
      connected = false;
      if (!s) return;
      try {
        if (wasConnected) {
          const drained = new Promise<void>((r) => {
            onDrained = r;
          });
          send(s, { type: "bye" });
          if (outbox.length === 0) onDrained?.();
          let t: Timer | undefined;
          await Promise.race([
            drained,
            new Promise<void>((r) => {
              t = setTimeout(r, 400);
            }),
          ]);
          clearTimeout(t);
        }
        const closed = new Promise<void>((r) => {
          onClosed = r;
        });
        s.end();
        let t: Timer | undefined;
        await Promise.race([
          closed,
          new Promise<void>((r) => {
            t = setTimeout(r, 100);
          }),
        ]);
        clearTimeout(t);
      } catch {
        /* closing anyway */
      }
      s.terminate();
    },
    stop() {
      const s = sock;
      shutdown();
      sock = undefined;
      connected = false;
      s?.terminate();
    },
  };
}
