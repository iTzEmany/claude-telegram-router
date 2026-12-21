// The offline Bot API fake (fake-telegram.ts) served over real HTTP on 127.0.0.1, for routers run as a subprocess
// (TELEGRAM_ROUTER_API_ROOT=srv.root). Its state (topics, message ids, calls, updates) outlives down()/up() and router restarts.
import {
  createFakeTelegram,
  type FakeTelegram,
  type TgError,
} from "./fake-telegram.ts";

type Payload = Record<string, unknown>;
type Match = (p: Payload) => boolean;

export interface FakeBotServer {
  tg: FakeTelegram;
  /** API root to hand to the router (no trailing slash). */
  readonly root: string;
  /**
   * Matching calls are processed at once (recorded in tg.calls, the message exists) but their answer is held until
   * release(): a send that reached Telegram whose reply never came back.
   */
  hang(method: string, match?: Match): void;
  /** Answers the held calls and stops holding. */
  release(): void;
  /** Answered calls (failures and getUpdates excluded) with their result, in order. */
  results: { method: string; payload: Payload; result: unknown }[];
  /** Calls held right now. */
  readonly held: number;
  /** Matching calls fail `times` times (default: until clear()): a Bot API error, or "close" (a non-JSON 502). */
  fail(
    method: string,
    err: TgError | "close",
    o?: { times?: number; match?: Match },
  ): void;
  clear(): void;
  /** Stops listening: connections are refused until up() (same port). */
  down(): void;
  up(): void;
  close(): void;
}

export function startFakeBotServer(chatId: number): FakeBotServer {
  const tg = createFakeTelegram({ chatId });
  let holding: { method: string; match: Match } | null = null;
  const waiting: Array<() => void> = [];
  let fails: {
    method: string;
    err: TgError | "close";
    times: number;
    match: Match;
  }[] = [];
  const any: Match = () => true;

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const method = url.pathname.split("/").pop() ?? "";
    const isJson = req.headers.get("content-type")?.includes("json") ?? false;
    // fake-telegram reads a JSON body as a string, anything else as multipart with the original headers
    const raw = isJson ? await req.text() : await req.arrayBuffer();
    const payload: Payload =
      typeof raw === "string" && raw !== "" ? JSON.parse(raw) : {};
    const f = fails.find((x) => x.method === method && x.match(payload));
    if (f) {
      if (--f.times <= 0) fails = fails.filter((x) => x !== f);
      tg.calls.push({ method, payload }); // a failed call reached Telegram too
      if (f.err === "close")
        return new Response("bad gateway", { status: 502 });
      return Response.json({ ok: false, ...f.err });
    }
    const res = await tg.fetch(`https://api.telegram.org${url.pathname}`, {
      method: "POST",
      headers: req.headers,
      body:
        (typeof raw === "string" ? raw.length : raw.byteLength) > 0
          ? raw
          : undefined,
      signal: req.signal,
    });
    const out = (await res.clone().json()) as { ok: boolean; result?: unknown };
    if (method !== "getUpdates" && out.ok)
      srv.results.push({ method, payload, result: out.result });
    if (holding && holding.method === method && holding.match(payload))
      await new Promise<void>((r) => waiting.push(r));
    return res;
  }

  let server: ReturnType<typeof Bun.serve> | null = null;
  const listen = (port: number) => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: handle,
      idleTimeout: 0, // long-polls and held calls stay open
      error: () => new Response("aborted", { status: 500 }), // a long-poll whose client went away
    });
  };
  listen(0);
  const port = (server as unknown as { port: number }).port;

  const srv: FakeBotServer = {
    tg,
    root: `http://127.0.0.1:${port}`,
    results: [],
    hang(method, match = any) {
      holding = { method, match };
    },
    release() {
      holding = null;
      for (const w of waiting.splice(0)) w();
    },
    get held() {
      return waiting.length;
    },
    fail(method, err, o = {}) {
      fails.push({
        method,
        err,
        times: o.times ?? Number.POSITIVE_INFINITY,
        match: o.match ?? any,
      });
    },
    clear() {
      fails = [];
    },
    down() {
      srv.release();
      tg.stop(); // wakes long-polls so stop() is not left waiting on them
      server?.stop(true);
      server = null;
    },
    up() {
      if (!server) listen(port);
    },
    close() {
      srv.down();
    },
  };
  return srv;
}
