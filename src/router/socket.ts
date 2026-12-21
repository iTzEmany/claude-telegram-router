import { lstatSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import {
  createLineDecoder,
  encode,
  type PluginMessage,
  parsePluginMessage,
  type RouterMessage,
} from "../shared/protocol.ts";
import type { Conn } from "./conn.ts";
import { errorFields, log } from "./log.ts";

interface SocketHandlers {
  onMessage(conn: Conn, msg: PluginMessage): void; // only schema-valid messages
  onClose(conn: Conn): void; // once per conn, after the peer closes or close() is called
}
export interface SocketServer {
  readonly path: string;
  stop(): Promise<void>; // closes all conns, unlinks the socket file
}

type Impl = Conn & {
  attach(s: Bun.Socket<ConnData>): void;
  flush(): void;
  finish(): void;
};
type ConnData = { conn: Impl; decode: ReturnType<typeof createLineDecoder> };

let nextId = 1;

/** A peer that accepts the connection is live, even if it never answers. */
export async function routerAnswers(
  path: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (live: boolean, s?: Bun.Socket) => {
      s?.end(); // also when the open arrives after the timeout
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(live);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    Bun.connect({
      unix: path,
      socket: {
        open: (s) => finish(true, s),
        data() {},
        error() {},
        connectError: () => finish(false),
      },
    }).catch(() => finish(false));
  });
}

function checkParentDir(path: string): void {
  const dir = dirname(path);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(dir);
  } catch {
    throw new Error(`socket directory ${dir} does not exist`);
  }
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (st.uid !== process.getuid?.())
    throw new Error(`socket directory ${dir} is not owned by the current user`);
  if ((st.mode & 0o077) !== 0)
    throw new Error(
      `socket directory ${dir} must not be accessible by group/other (chmod 700)`,
    );
}

async function clearStale(path: string, staleCheckMs: number): Promise<void> {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (!st.isSocket()) throw new Error(`${path} exists and is not a socket`);
  if (await routerAnswers(path, staleCheckMs))
    throw new Error("router already running");
  unlinkSync(path);
}

export async function startSocketServer(
  path: string,
  h: SocketHandlers,
  opts: {
    maxPendingBytes?: number;
    staleCheckMs?: number;
    maxConnections?: number;
  } = {},
): Promise<SocketServer> {
  const maxPending = opts.maxPendingBytes ?? 8 * 1024 * 1024;
  const maxConns = opts.maxConnections ?? 64;
  checkParentDir(path);
  await clearStale(path, opts.staleCheckMs ?? 500);

  const sockets = new Map<Conn, Bun.Socket<ConnData>>();

  const guarded = (what: string, conn: Conn, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      log(`socket.${what}_error`, { conn: conn.id, ...errorFields(err) });
    }
  };

  function makeConn(): Impl {
    const queue: Uint8Array[] = [];
    let pending = 0;
    let socket: Bun.Socket<ConnData> | undefined;
    let isClosed = false;
    const finish = (terminate: boolean) => {
      if (isClosed) return;
      isClosed = true;
      queue.length = 0;
      pending = 0;
      if (socket) {
        sockets.delete(conn);
        if (terminate) socket.terminate();
        else socket.end();
      }
      guarded("on_close", conn, () => h.onClose(conn));
    };
    const conn: Impl = {
      id: nextId++,
      attach(s) {
        socket = s;
      },
      send(msg: RouterMessage) {
        if (isClosed || !socket) return;
        try {
          const bytes = Buffer.from(encode(msg));
          const written =
            queue.length === 0 ? Math.max(0, socket.write(bytes)) : 0;
          if (written < bytes.length) {
            queue.push(bytes.subarray(written));
            pending += bytes.length - written;
            if (pending > maxPending) {
              log("socket.slow_consumer", { conn: conn.id, pending });
              finish(true);
            }
          }
        } catch (err) {
          log("socket.send_error", { conn: conn.id, ...errorFields(err) });
        }
      },
      flush() {
        while (socket && queue.length > 0) {
          const head = queue[0] as Uint8Array;
          const n = Math.max(0, socket.write(head));
          pending -= n;
          if (n < head.length) {
            queue[0] = head.subarray(n);
            return;
          }
          queue.shift();
        }
      },
      close: () => finish(false),
      finish: () => finish(false),
    };
    return conn;
  }

  const prev = process.umask(0o177);
  let listener: Bun.UnixSocketListener<ConnData>;
  try {
    listener = Bun.listen<ConnData>({
      unix: path,
      socket: {
        open(s) {
          if (sockets.size >= maxConns) {
            log("socket.too_many_conns", { max: maxConns });
            s.terminate();
            return;
          }
          const conn = makeConn();
          const id = conn.id;
          conn.attach(s);
          s.data = {
            conn,
            decode: createLineDecoder((reason) =>
              log("socket.bad_line", { conn: id, reason }),
            ),
          };
          sockets.set(conn, s);
        },
        data(s, chunk) {
          if (!s.data) return;
          const { conn, decode } = s.data;
          for (const raw of decode(chunk)) {
            const msg = parsePluginMessage(raw);
            if (!msg) {
              log("socket.bad_message", { conn: conn.id });
              continue;
            }
            guarded("handler", conn, () => h.onMessage(conn, msg));
          }
        },
        drain(s) {
          if (!s.data) return;
          s.data.conn.flush();
        },
        close(s) {
          if (!s.data) return; // rejected over the connection cap
          s.data.conn.finish();
        },
        end(s) {
          if (!s.data) return;
          s.data.conn.finish();
        },
        error(s, err) {
          log("socket.error", { conn: s.data?.conn.id, ...errorFields(err) });
        },
      },
    });
  } finally {
    process.umask(prev);
  }

  const server: SocketServer = {
    path,
    async stop() {
      for (const conn of [...sockets.keys()]) conn.close();
      listener.stop(true);
      try {
        unlinkSync(path);
      } catch {
        // already gone: listener.stop may unlink it
      }
    },
  };
  if ((statSync(path).mode & 0o777) !== 0o600) {
    await server.stop();
    throw new Error(`socket ${path} is not mode 0600`);
  }
  return server;
}
