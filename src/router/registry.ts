import { argvHasMarker, readStat, TGROUTER_MARKER } from "../shared/proc.ts";
import type { Hello } from "../shared/protocol.ts";
import type { Conn } from "./conn.ts";
import { errCode, errorFields, log } from "./log.ts";

/** A Claude Code session id: the only shape `/export` turns into a transcript file name. */
export const SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Session = {
  claudePid: number;
  sessionId?: string;
  statusSessionId?: string; // the status line's latest session_id (strict UUID): follows /clear and resume
  projectDir: string;
  tmuxSocket?: string;
  tmuxPane?: string;
  /** Process identity recorded at hello; null/absent = typing refused (K-02). */
  identity?: { starttime: number } | null;
  conn: Conn | null; // null while disconnected (grace period) or restored after a router restart
  threadId: number | null;
  topicName: string | null;
  startedAt: number;
  lastActivity: number;
};
export type EndReason = "bye" | "timeout" | "dead";

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) !== "ESRCH";
  }
}

/** Sessions by claudePid. Thread ids are only ever set by router logic (setTopic), never from plugin input. */
export class Registry {
  private sessions = new Map<number, Session>();
  private pidByConn = new Map<Conn, number>();
  private timers = new Map<number, unknown>();
  private graceMs: number;
  private onEnd: (s: Session, reason: EndReason) => void;
  private now: () => number;
  private isAlive: (pid: number) => boolean;
  private procRoot: string;
  private uid: number | undefined;
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (t: unknown) => void;

  constructor(opts: {
    graceMs?: number;
    onEnd: (s: Session, reason: EndReason) => void;
    now?: () => number;
    isAlive?: (pid: number) => boolean;
    procRoot?: string;
    uid?: number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (t: unknown) => void;
  }) {
    this.graceMs = opts.graceMs ?? 60_000;
    this.onEnd = opts.onEnd;
    this.now = opts.now ?? Date.now;
    this.isAlive = opts.isAlive ?? defaultIsAlive;
    this.procRoot = opts.procRoot ?? "/proc";
    this.uid = opts.uid ?? process.getuid?.();
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      opts.clearTimer ??
      ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  hello(conn: Conn, h: Hello): { session: Session; resumed: boolean } {
    const bound = this.pidByConn.get(conn);
    if (bound !== undefined && bound !== h.claudePid) {
      conn.close();
      throw new Error("connection already bound to another claudePid");
    }
    const t = this.now();
    let s = this.sessions.get(h.claudePid);
    const resumed = s !== undefined;
    if (s) {
      this.cancelTimer(s.claudePid);
      if (s.conn && s.conn !== conn) {
        this.pidByConn.delete(s.conn);
        s.conn.close();
      }
      s.sessionId = h.sessionId;
      s.projectDir = h.projectDir;
      s.tmuxSocket = h.tmuxSocket;
      s.tmuxPane = h.tmuxPane;
      s.identity = this.identityOf(h.claudePid);
      s.conn = conn;
      s.lastActivity = t;
    } else {
      s = {
        claudePid: h.claudePid,
        sessionId: h.sessionId,
        projectDir: h.projectDir,
        tmuxSocket: h.tmuxSocket,
        tmuxPane: h.tmuxPane,
        identity: this.identityOf(h.claudePid),
        conn,
        threadId: null,
        topicName: null,
        startedAt: t,
        lastActivity: t,
      };
      this.sessions.set(s.claudePid, s);
    }
    this.pidByConn.set(conn, s.claudePid);
    return { session: s, resumed };
  }

  /** starttime of a process that is ours (same uid) and carries the tgrouter marker, else null. */
  private identityOf(pid: number): { starttime: number } | null {
    const st = readStat(pid, this.procRoot);
    if (!st || st.uid === undefined || st.uid !== this.uid) return null;
    if (!argvHasMarker(pid, TGROUTER_MARKER, this.procRoot)) return null;
    return Number.isInteger(st.starttime) ? { starttime: st.starttime } : null;
  }

  /** Still the registry's session for its pid, with a connection. */
  isLive(s: Session): boolean {
    return this.sessions.get(s.claudePid) === s && s.conn !== null;
  }

  /** Still the registry's session for its pid, connected or in the reconnect grace. */
  isRegistered(s: Session): boolean {
    return this.sessions.get(s.claudePid) === s;
  }

  byConn(conn: Conn): Session | undefined {
    const pid = this.pidByConn.get(conn);
    return pid === undefined ? undefined : this.sessions.get(pid);
  }

  byPid(claudePid: number): Session | undefined {
    return this.sessions.get(claudePid);
  }

  byThread(threadId: number): Session | undefined {
    for (const s of this.sessions.values())
      if (s.threadId === threadId) return s;
    return undefined;
  }

  setTopic(claudePid: number, threadId: number, topicName: string): void {
    const s = this.sessions.get(claudePid);
    if (!s) throw new Error(`unknown session ${claudePid}`);
    const holder = this.byThread(threadId);
    if (holder && holder !== s)
      throw new Error(`thread ${threadId} already in use`);
    s.threadId = threadId;
    s.topicName = topicName;
  }

  touch(claudePid: number): void {
    const s = this.sessions.get(claudePid);
    if (s) s.lastActivity = this.now();
  }

  bye(conn: Conn): void {
    const s = this.byConn(conn);
    if (s) this.end(s, "bye");
  }

  disconnected(conn: Conn): void {
    const s = this.byConn(conn);
    if (!s || s.conn !== conn) return;
    this.pidByConn.delete(conn);
    s.conn = null;
    this.startGrace(s);
  }

  restore(
    entries: {
      claudePid: number;
      threadId: number;
      topicName: string;
      projectDir: string;
    }[],
  ): void {
    for (const e of entries) {
      if (this.sessions.has(e.claudePid) || this.byThread(e.threadId)) continue;
      const t = this.now();
      const s: Session = {
        claudePid: e.claudePid,
        projectDir: e.projectDir,
        conn: null,
        threadId: e.threadId,
        topicName: e.topicName,
        startedAt: t,
        lastActivity: t,
      };
      if (!this.isAlive(e.claudePid)) {
        this.notifyEnd(s, "dead");
        continue;
      }
      this.sessions.set(s.claudePid, s);
      this.startGrace(s);
    }
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  stop(): void {
    for (const t of this.timers.values()) this.clearTimer(t);
    this.timers.clear();
  }

  private startGrace(s: Session): void {
    this.cancelTimer(s.claudePid);
    this.timers.set(
      s.claudePid,
      this.setTimer(() => {
        this.timers.delete(s.claudePid);
        if (this.sessions.get(s.claudePid) === s) this.end(s, "timeout");
      }, this.graceMs),
    );
  }

  private cancelTimer(pid: number): void {
    const t = this.timers.get(pid);
    if (t === undefined) return;
    this.clearTimer(t);
    this.timers.delete(pid);
  }

  // The session leaves the map before onEnd, so onEnd fires once per session.
  private end(s: Session, reason: EndReason): void {
    if (this.sessions.get(s.claudePid) !== s) return;
    this.sessions.delete(s.claudePid);
    this.cancelTimer(s.claudePid);
    if (s.conn) this.pidByConn.delete(s.conn);
    this.notifyEnd(s, reason);
  }

  private notifyEnd(s: Session, reason: EndReason): void {
    try {
      this.onEnd(s, reason);
    } catch (e) {
      log("registry.on_end_error", {
        pid: s.claudePid,
        reason,
        ...errorFields(e),
      });
    }
  }
}
