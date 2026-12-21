import pkg from "../../package.json" with { type: "json" };
import type { createCallbacks } from "./callbacks.ts";
import type { Conn } from "./conn.ts";
import type { RouterCtx } from "./context.ts";
import type { Digest } from "./digest.ts";
import type { Events } from "./events.ts";
import type { createForms } from "./forms.ts";
import type { RouterOptions } from "./options.ts";
import type { Ownership } from "./ownership.ts";
import { createPermwatch } from "./permwatch.ts";
import type { Registry, Session } from "./registry.ts";
import {
  createSessionRegistry,
  createSessions,
  restoreSessions,
} from "./sessions.ts";
import type { RouterState } from "./state.ts";
import type { createStatus } from "./status.ts";
import type { createStuck } from "./stuck.ts";
import type { TerminalDeps } from "./terminal.ts";
import type { createTopicSend } from "./topic-send.ts";
import type { Topics } from "./topics.ts";

// The session lifecycle: the registry, the pane permission watcher and the hello/hook handlers. Each is created with
// its stop pushed.
export async function wireSession(d: {
  ctx: RouterCtx;
  state: RouterState;
  save: () => void;
  stops: Array<() => void>;
  digest: Digest;
  ownership: Ownership;
  status: ReturnType<typeof createStatus>;
  topics: Topics;
  events: Events;
  topicSend: ReturnType<typeof createTopicSend>;
  forms: ReturnType<typeof createForms>;
  cbs: ReturnType<typeof createCallbacks>;
  stuck: ReturnType<typeof createStuck>;
  /** The chat-area services whose per-session state a session end releases. */
  chat: {
    mir: { drop: (s: Session) => void };
    ring: { drop: (s: Session) => void };
    stats: { drop: (s: Session) => void };
    costs: { endChat: (pid: number) => number };
    caps: { drop: (s: Session) => void };
    control: { drop: (s: Session) => void };
  };
  mirror: Parameters<typeof createSessions>[0]["mirror"];
  stats: Parameters<typeof createSessions>[0]["stats"];
  terminal: TerminalDeps;
  refuse: (conn: Conn, reason: string) => void;
  startedAt: number | undefined;
  /** Late-bound permwatch.drop: dropSessionState runs before permwatch exists. */
  dropPermwatch: (s: Session) => void;
  /** Called with the registry as soon as it exists (router.ts's late `registry`). */
  onRegistry: (r: Registry) => void;
  /** Called with the permwatch before it starts (router.ts's late `dropPermwatch`/`paneShows`). */
  onPermwatch: (p: ReturnType<typeof createPermwatch>) => void;
  opts: Pick<RouterOptions, "graceMs" | "isAlive" | "permwatch">;
}) {
  const { chat, stops } = d;
  // What a session leaves behind when its conversation ends (or is replaced by /resume).
  const dropSessionState = (s: Session, chatEnded = false) => {
    chat.mir.drop(s);
    chat.ring.drop(s);
    chat.stats.drop(s);
    const cost = chatEnded ? chat.costs.endChat(s.claudePid) : 0; // a /resume or /clear keeps the chat's total (D-196)
    chat.caps.drop(s);
    chat.control.drop(s);
    d.cbs.drop(s);
    d.dropPermwatch(s);
    d.forms.drop(s);
    d.stuck.drop(s);
    return cost;
  };
  const reg = createSessionRegistry({
    graceMs: d.opts.graceMs,
    isAlive: d.opts.isAlive,
    digest: d.digest,
    ownership: d.ownership,
    status: d.status,
    topics: d.topics,
    dropSessionState,
    state: d.state,
    save: d.save,
  });
  d.onRegistry(reg);
  stops.push(() => reg.stop());
  await restoreSessions({
    registry: reg,
    topics: d.topics,
    state: d.state,
    status: d.status,
  });
  const permwatch = createPermwatch({
    registry: reg,
    pendingFor: d.cbs.pendingFor,
    onAnswered: d.cbs.markAnsweredInTerminal,
    onCancelled: d.cbs.markCancelledInTerminal,
    terminal: d.terminal,
    ...d.opts.permwatch,
  });
  d.onPermwatch(permwatch);
  permwatch.start();
  stops.push(() => permwatch.stop());
  const sessions = createSessions({
    ctx: d.ctx,
    registry: reg,
    topics: d.topics,
    refuse: d.refuse,
    mirror: d.mirror,
    stats: d.stats,
    status: d.status,
    callbacks: d.cbs,
    turnEnded: permwatch.turnEnded,
    forms: d.forms,
    events: d.events,
    topicSend: d.topicSend,
    dropSessionState,
    startedAt: d.startedAt,
    version: pkg.version,
  });
  return { reg, permwatch, sessions };
}
