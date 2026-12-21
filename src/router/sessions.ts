import { basename } from "node:path";
import type { PluginMessage } from "../shared/protocol.ts";
import type { createCallbacks } from "./callbacks.ts";
import type { Conn } from "./conn.ts";
import type { RouterCtx } from "./context.ts";
import type { Digest } from "./digest.ts";
import type { Events } from "./events.ts";
import type { createForms } from "./forms.ts";
import { errorFields, log, recentErrors } from "./log.ts";
import type { createMirror } from "./mirror.ts";
import type { Ownership } from "./ownership.ts";
import { type EndReason, Registry, type Session } from "./registry.ts";
import { appendEnded, type RouterState } from "./state.ts";
import type { createStats } from "./stats.ts";
import type { createStatus } from "./status.ts";
import { GONE_PATTERNS } from "./tg-errors.ts";
import { runTool } from "./tools.ts";
import type { createTopicSend } from "./topic-send.ts";
import type { Topics } from "./topics.ts";

type Msg<T extends PluginMessage["type"]> = Extract<PluginMessage, { type: T }>;

export function createSessions(d: {
  ctx: RouterCtx;
  registry: Registry;
  topics: Topics;
  refuse: (conn: Conn, reason: string) => void;
  mirror: ReturnType<typeof createMirror>;
  stats: ReturnType<typeof createStats>;
  status: ReturnType<typeof createStatus>;
  callbacks: ReturnType<typeof createCallbacks>;
  /** The mirror reported a final/prompt: permwatch resolves the session's pending requests once the pane is idle. */
  turnEnded: (s: Session) => void;
  forms: ReturnType<typeof createForms>;
  events: Events;
  topicSend: ReturnType<typeof createTopicSend>;
  dropSessionState: (s: Session, chatEnded?: boolean) => number;
  startedAt?: number;
  version?: string;
}): {
  dispatch(conn: Conn, msg: PluginMessage): void;
  closed(conn: Conn): void;
} {
  const { ctx, registry, topics, refuse, mirror, callbacks, topicSend } = d;
  const { welcome, recreate } = topicSend;

  async function onHello(conn: Conn, msg: Msg<"hello">) {
    const before = registry.byPid(msg.claudePid);
    const oldSid = before?.sessionId;
    const { session, resumed } = registry.hello(conn, msg);
    // /resume under the same pid: buttons of the previous conversation are stale
    if (before && oldSid !== msg.sessionId) d.dropSessionState(before);
    d.forms.rebind(session); // forms restored after a router restart (after the drop: they belong to this chat)
    if (resumed && session.threadId !== null) {
      d.status.idle(session);
      d.forms.openFromWaiter(session);
      return welcome(conn, session);
    }
    try {
      const t = await topics.assign(session.claudePid, session.projectDir);
      registry.setTopic(session.claudePid, t.threadId, t.name);
      if (registry.isLive(session)) d.forms.openFromWaiter(session); // a hook waited for a dialog opened while the router was down
      // the chat may have ended while the topic was being made: no ghost dashboard entry
      if (registry.isLive(session)) d.status.idle(session); // the dashboard lists the chat from its first moment
      welcome(conn, session);
    } catch (e) {
      log("router.assign_failed", {
        pid: session.claudePid,
        ...errorFields(e),
      });
      refuse(conn, "topic unavailable, retrying");
    }
  }

  function onTool(conn: Conn, msg: Msg<"tool">) {
    const s = registry.byConn(conn);
    if (!s) {
      conn.send({
        type: "result",
        id: msg.id,
        ok: false,
        error: "hello first",
      });
      return;
    }
    registry.touch(s.claudePid);
    const stale = s.threadId; // before the await: a concurrent recreate must not be recreated again
    runTool(ctx, s, msg, { events: d.events })
      .then(async (r) => {
        if (!r.ok && GONE_PATTERNS.some((p) => p.test(r.error)))
          if (stale !== null && (await recreate(s, stale)))
            return {
              ...r,
              error:
                "the topic was deleted in Telegram: a new one was created, retry",
            };
        return r;
      })
      .then((r) => conn.send(r))
      .catch((e) => {
        const { error } = errorFields(e);
        conn.send({ type: "result", id: msg.id, ok: false, error });
      });
  }

  return {
    dispatch(conn, msg) {
      switch (msg.type) {
        case "hello":
          onHello(conn, msg).catch((e) =>
            log("router.hello_error", errorFields(e)),
          );
          return;
        case "bye":
          registry.bye(conn);
          return;
        case "tool":
          return onTool(conn, msg);
        case "mirror": {
          // Accepted risk: any same-uid process can post a mirror into any live topic (socket is 0600).
          const s = registry.byPid(msg.claudePid);
          if (!s || s.threadId === null)
            return log("router.mirror_drop", { pid: msg.claudePid });
          if (msg.kind === "prompt") d.forms.supersede(s); // answered in the terminal
          // A pending permission blocks the turn: no new prompt or final is produced until it is answered,
          // so either means it was answered in the terminal.
          // `status` and `progress` are not: PostToolUse fires for parallel tools while another permission is pending,
          // and progress carries text that precedes those tools.
          if (msg.kind === "prompt" || msg.kind === "final") {
            d.status.releasePerms(s);
            d.turnEnded(s); // not an immediate mark: a late final may belong to the previous turn
          }
          return mirror.handle(s, msg);
        }
        case "question": {
          // same trust as mirror: any same-uid process; the session comes from the registry, never from the message
          const s = registry.byPid(msg.claudePid);
          if (!s || s.threadId === null)
            return log("router.question_drop", { pid: msg.claudePid });
          return d.forms.openNative(s, msg.toolUseId, msg.questions);
        }
        case "question_wait": {
          // the session comes from the registry; no live session yet: the waiter is kept for the hello
          d.forms.waitAdd(conn, msg.claudePid, msg.questions);
          const s = registry.byPid(msg.claudePid);
          // a restored session (no connection yet) waits for its hello: that may drop the forms of the old conversation
          if (s && s.threadId !== null && registry.isLive(s))
            d.forms.openFromWaiter(s);
          return;
        }
        case "question_taken":
          return d.forms.waitTaken(conn);
        case "question_end": {
          // no live session needed: a restored form closes before its chat says hello
          if (!d.forms.hasNative(msg.claudePid, msg.toolUseId, msg.late))
            return log("router.question_end_drop", { pid: msg.claudePid });
          d.forms.closeNative(
            msg.toolUseId,
            msg.answers ? { answers: msg.answers } : { rejected: true },
            msg.claudePid,
            msg.late,
          );
          // a waiter still connected is another dialog's: it gets its own form (a chat not live yet: at its hello)
          const s = registry.byPid(msg.claudePid);
          if (msg.late && s && s.threadId !== null && registry.isLive(s))
            d.forms.openFromWaiter(s);
          return;
        }
        case "stats": {
          const s = registry.byPid(msg.claudePid);
          if (!s || s.threadId === null)
            return log("router.stats_drop", { pid: msg.claudePid });
          return d.stats.handle(s, msg);
        }
        case "permission_request": {
          // Session = the connection's; no hello, no topic: drop (the terminal dialog still works).
          const s = registry.byConn(conn);
          if (!s || s.threadId === null)
            return log("router.permission_drop", {});
          callbacks.permissionRequest(s, msg);
          return;
        }
        case "status": // CLI query: no hello, connection not registered
          log("router.status", { pid: msg.claudePid });
          conn.send({
            type: "status_result",
            topicName: registry.byPid(msg.claudePid)?.topicName ?? null,
          });
          return;
        case "admin_status": // CLI query: no hello, connection not registered
          conn.send({
            type: "admin_status_result",
            state: "running",
            startedAt: d.startedAt ?? 0,
            version: d.version ?? "unknown",
            sessions: registry.all().map((s) => ({
              topicName: s.topicName,
              project: basename(s.projectDir),
              claudePid: s.claudePid,
              startedAt: s.startedAt,
              lastActivity: s.lastActivity,
              live: registry.isLive(s),
            })),
            lastErrors: recentErrors(),
          });
          return;
        default: {
          const _: never = msg;
          return _;
        }
      }
    },
    closed: (conn) => {
      d.forms.waitClosed(conn);
      registry.disconnected(conn);
    },
  };
}

// Startup: chats whose topic is open come back from the saved state, topics of dead chats close, the dashboard shows the restored ones.
export async function restoreSessions(d: {
  registry: Registry;
  topics: Topics;
  state: RouterState;
  status: ReturnType<typeof createStatus>;
}): Promise<void> {
  const { registry, status } = d;
  registry.restore(
    d.state.topics
      .filter((t) => t.open && t.claudePid !== undefined)
      .map((t) => ({
        claudePid: t.claudePid as number,
        threadId: t.threadId,
        topicName: t.name,
        projectDir: t.root,
      })),
  );
  await d.topics.closeOrphans(new Set(registry.all().map((s) => s.claudePid)));
  for (const s of registry.all()) status.idle(s); // restored chats show on the dashboard
  status.refresh(); // also clears a stale dashboard when none is left
}

// D-201: any end but a clean `bye` (socket timeout, pid gone at router start) is «caduta»; with bye the status state tells finished from cut off; no state: «chiusa».
function endedHow(
  reason: EndReason,
  st: ReturnType<ReturnType<typeof createStatus>["stateOf"]>,
): "finita" | "interrotta" | "caduta" | "chiusa" {
  if (reason !== "bye") return "caduta";
  if (st === "idle") return "finita";
  return st === undefined ? "chiusa" : "interrotta"; // working, waiting or stuck
}

// The registry; when a chat ends everything keyed by it is released (a /resume keeps the session object, so not everything).
export function createSessionRegistry(d: {
  graceMs?: number;
  isAlive?: (pid: number) => boolean;
  digest: Digest;
  ownership: Ownership;
  status: ReturnType<typeof createStatus>;
  topics: Topics;
  /** Releases everything keyed by the chat; `chatEnded` (the real end, not a same-pid session switch) also ends its cost record and returns the total (D-196). */
  dropSessionState: (s: Session, chatEnded?: boolean) => number;
  state: RouterState;
  save: () => void;
  now?: () => number;
}): Registry {
  return new Registry({
    graceMs: d.graceMs,
    isAlive: d.isAlive,
    onEnd: (s, reason) => {
      const how = endedHow(reason, d.status.stateOf(s.claudePid));
      d.digest.ended(s);
      d.ownership.drop(s); // not on /resume: the same session object lives on
      d.status.drop(s); // likewise: /mute and the icon survive a /resume
      const costUsd = d.dropSessionState(s, true);
      if (s.threadId !== null && s.topicName !== null) {
        const endedAt = (d.now ?? Date.now)();
        appendEnded(
          d.state,
          {
            threadId: s.threadId,
            name: s.topicName,
            label: d.topics.labelOf(s.threadId),
            startedAt: s.startedAt,
            endedAt,
            how,
            costUsd,
          },
          endedAt,
        );
        try {
          d.save();
        } catch (e) {
          log("router.ended_save_error", errorFields(e));
        }
      }
      d.topics.release(s.claudePid).catch((e) =>
        log("router.release_error", {
          pid: s.claudePid,
          ...errorFields(e),
        }),
      );
    },
  });
}

// The registry is made after the modules that read it, and stop() runs outside the try: modules get this late view.
export const lateRegistry = (get: () => Registry | undefined) => ({
  byThread: (n: number) => get()?.byThread(n),
  byPid: (pid: number) => get()?.byPid(pid),
  all: () => get()?.all() ?? [],
  isLive: (s: Session) => get()?.isLive(s) ?? false,
  isRegistered: (s: Session) => get()?.isRegistered(s) ?? false,
  touch: (pid: number) => get()?.touch(pid),
  setTopic: (pid: number, threadId: number, name: string) =>
    get()?.setTopic(pid, threadId, name),
  liveChats: () =>
    (get()?.all() ?? []).filter(
      (x): x is Session & { topicName: string } =>
        x.topicName !== null && (get()?.isLive(x) ?? false),
    ),
});
