import pkg from "../../package.json" with { type: "json" };
import type { PluginMessage } from "../shared/protocol.ts";
import type { Conn } from "./conn.ts";
import { recentErrors } from "./log.ts";
import { startSocketServer } from "./socket.ts";

export const refuse = (conn: Conn, reason: string) => {
  conn.send({ type: "refused", reason });
  conn.close();
};

// First thing: the "router already running" check, before state or Telegram is touched.
// Until `attach` runs (or forever when unconfigured) the socket only refuses.
export async function openSocket(o: {
  socketPath: string;
  configured: boolean;
}) {
  const startedAt = Date.now();
  let dispatch: ((conn: Conn, msg: PluginMessage) => void) | null = null;
  let closed: (conn: Conn) => void = () => {};
  const socket = await startSocketServer(o.socketPath, {
    onMessage(conn, msg) {
      if (dispatch) return dispatch(conn, msg);
      if (msg.type === "hello")
        refuse(
          conn,
          o.configured
            ? "router starting, retrying"
            : "router not configured: run telegram-router setup",
        );
      else if (msg.type === "question_wait")
        conn.close(); // the hook reconnects with backoff
      else if (msg.type === "admin_status")
        conn.send({
          type: "admin_status_result",
          state: o.configured ? "starting" : "unconfigured",
          startedAt,
          version: pkg.version,
          sessions: [],
          lastErrors: recentErrors(),
        });
      else if (msg.type === "status" && o.configured)
        conn.send({ type: "status_result", topicName: null });
      else if (msg.type === "tool")
        conn.send({
          type: "result",
          id: msg.id,
          ok: false,
          error: "hello first",
        });
    },
    onClose: (conn) => closed(conn),
  });
  return {
    socket,
    startedAt,
    attach(s: {
      dispatch: (conn: Conn, msg: PluginMessage) => void;
      closed: (conn: Conn) => void;
    }) {
      closed = s.closed;
      dispatch = s.dispatch;
    },
  };
}
