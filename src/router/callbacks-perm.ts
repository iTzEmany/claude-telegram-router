import type { CallbackQuery, InlineKeyboardMarkup } from "grammy/types";
import type { PluginMessage } from "../shared/protocol.ts";
import { cut, escapeHtml } from "../shared/text.ts";
import { bound, type buttonKit, INACTIVE } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import type { Events } from "./events.ts";
import { errorFields, log } from "./log.ts";
import { plain } from "./look.ts";
import { createPermOpen } from "./perm-open.ts";
import type { PendingRequest } from "./permwatch.ts";
import type { Session } from "./registry.ts";

// Permission relay: request posts, the «tutti» row, late landing, re-send hold, verdicts (`p:<a|d|m|A|D>:<seq>`).
// Callback data carries router-made short ids, never Claude's request_id (collisions across chats, 64-byte limit).
type PermReq = Extract<PluginMessage, { type: "permission_request" }>;
type Perm = {
  session: Session;
  requestId: string;
  tool: string;
  description: string;
  preview: string;
  body: string; // HTML under the title line (what the message shows now, without the «in attesa» line)
  text: string; // title + body: the whole request message in HTML
  messageId: number;
  thread: number; // the topic it was posted in (the session may already be gone when it is closed)
  details: boolean; // «Dettagli» already expanded
  resent?: boolean; // posted from a re-send after a restart: never part of the «tutti» row
  shown: string; // view key of the last edit that landed (render coalescing)
};

const MAX_PERMS = 200;
const SEEN_MAX = 500; // request ids posted in this run (a re-send of one is dropped)
const HOLD_MAX = 100;
const HOLD_PER_PID = 10;
const HOLD_MS = 30 * 60_000;
const LATE_MS = 60_000; // a request whose post lands later than this may already be answered in the terminal
const MAX_ANSWERED = 500;
const TEXT_LIMIT = 4096;
const RENDER_MS = 400; // coalescing window of the «tutti» row edits
const STALE = "richiesta scaduta";
const NOT_CONNECTED = "chat non connessa: riprova tra poco";
// What the terminal dialog shows of a request: its description and the string values of its input (command, path...),
// whitespace-collapsed and cut, for permwatch to tell which request a visible dialog belongs to.
const flat = (x: string) => x.replace(/\s+/g, " ").trim().slice(0, 60);
function needlesOf(v: Pick<Perm, "description" | "preview">): string[] {
  const out = [flat(v.description)];
  try {
    const o = JSON.parse(v.preview) as Record<string, unknown>;
    for (const x of Object.values(o))
      if (typeof x === "string") out.push(flat(x));
  } catch {}
  return out.filter((x) => x.length >= 3);
}
const pretty = (s: string) => {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
};

const RESERVE = 450; // room left for the «in attesa» line under the body
const ELL = "…"; // every cut of an untrusted piece is visible: the owner never approves text it did not see
const titleOf = (icon: string, word: string, tool: string, extra = "") =>
  `${icon} <b>${word}</b>${extra} · <code>${escapeHtml(cut(tool, 100, ELL))}</code>`;
const IDENTIFYING = ["file_path", "path", "url", "pattern", "notebook_path"];
const firstLine = (x: string) => x.split("\n").find((l) => l.trim()) ?? "";
// What a request shows of its input (the rest is under «Dettagli»): the command, else the most identifying field,
// else the input's first line.
const commandOf = (preview: string) => {
  let o: unknown;
  try {
    o = JSON.parse(preview);
  } catch {
    return firstLine(preview).trim() ? firstLine(preview) : undefined;
  }
  if (o && typeof o === "object" && !Array.isArray(o)) {
    const r = o as Record<string, unknown>;
    if (typeof r.command === "string" && r.command.trim()) return r.command;
    for (const k of IDENTIFYING)
      if (typeof r[k] === "string" && (r[k] as string).trim())
        return r[k] as string;
    if (Object.keys(r).length === 0) return undefined;
  }
  return firstLine(JSON.stringify(o)) || undefined;
};
// Untrusted pieces are cut raw, then escaped: visible length (what Telegram counts) never exceeds the budget.
function bodyOf(
  description: string,
  input: string | undefined,
  tool: string,
  descMax: number,
) {
  const budget = TEXT_LIMIT - RESERVE - tool.length - 20;
  const desc = cut(description, Math.min(descMax, budget), ELL);
  let out = escapeHtml(desc);
  if (input !== undefined) {
    const room = Math.max(0, budget - desc.length - 1);
    const t = escapeHtml(cut(input, room, ELL));
    out += `${out ? "\n" : ""}${/\n/.test(input) ? `<pre>${t}</pre>` : `<code>${t}</code>`}`;
  }
  return out;
}
const textOf = (title: string, body: string) =>
  body ? `${title}\n${body}` : title;

// After a tap, a terminal answer or a closed chat: the verdict is the first line, then the request as it was.
const verdictOf = (
  behavior: "allow" | "deny",
  p: { tool: string; body: string },
  extra = "",
) =>
  textOf(
    titleOf(
      behavior === "allow" ? "✅" : "❌",
      behavior === "allow" ? "Consentito" : "Negato",
      p.tool,
      extra,
    ),
    p.body,
  );
const closedOf = (
  icon: string,
  word: string,
  p: { tool: string; body: string },
) => textOf(titleOf(icon, word, p.tool), p.body);

/** The part of the callbacks' dependencies the permission relay uses. */
export type PermDeps = {
  isLive: (s: Session) => boolean; // still the registry's session for its pid, with a connection
  isRegistered?: (s: Session) => boolean; // still the registry's session for its pid, connected or not (R-89 grace); default isLive
  touch: (s: Session) => void;
  /** One pane read; per set of needles: a permission dialog carrying one of them is up. */
  dialogShows?: (s: Session, sets: string[][]) => Promise<boolean[]>;
  status?: {
    hold(s: Session, key: string): void;
    release(s: Session, key: string): void;
  }; // R-58: a pending permission = waiting
  events: Events; // R-101: permission requests
  caps?: {
    perms?: number;
    answered?: number;
    renderMs?: number;
    holdMs?: number;
    lateMs?: number;
    now?: () => number;
  }; // tests only
};

/**
 * «The dialog on the pane is this request's», for each candidate needle set, in one pane read: the set is non-empty,
 * the dialog shows it, and shows none of `others` (the pending requests': the visible dialog may be theirs).
 * A missing reader, no needles at all or a rejecting read: nobody's.
 */
export async function dialogIsMine(
  show: PermDeps["dialogShows"],
  s: Session,
  candidates: string[][],
  others: string[][],
): Promise<boolean[]> {
  const none = candidates.map(() => false);
  if (!show || !candidates.some((c) => c.length > 0)) return none;
  const r = await show(s, [...candidates, ...others]).catch(() => []);
  if (r.slice(candidates.length).some(Boolean)) return none;
  return candidates.map((c, i) => r[i] === true && c.length > 0);
}

export function createPermRelay(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox"> & {
    stateDir?: string; // holds the list of open permission messages a restart expires; none = memory only
  },
  d: PermDeps,
  kit: Pick<
    ReturnType<typeof buttonKit>,
    "keyboard" | "answer" | "clearKeyboard"
  >,
) {
  const cap = {
    perms: d.caps?.perms ?? MAX_PERMS,
    answered: d.caps?.answered ?? MAX_ANSWERED,
  };
  const { events } = d;
  const { keyboard, answer, clearKeyboard } = kit;
  let seq = 0;
  const perms = new Map<number, Perm>();
  const answered = new Map<number, number>(); // seq -> message id of the used button
  const closed = new Map<number, number>(); // seq -> message id of a request left behind by a chat that ended
  const open = createPermOpen(
    ctx.stateDir ? `${ctx.stateDir}/perm-open.json` : undefined,
  );
  const checking = new Set<number>(); // message ids of late landings whose dialog is being read
  const inflight = new Set<string>(); // `pid:request_id` being posted
  const seen = new Set<string>(); // `pid:request_id` posted in this run, closed or not
  // Every Telegram write of a permission message goes through the outbox (kind `perm`): ahead of the topic's backlog.
  const put = (
    pid: number,
    thread: number,
    op: Parameters<typeof ctx.outbox.put>[0]["op"],
    silent = true,
  ) => ctx.outbox.put({ pid, thread, kind: "perm", op, silent });
  const editPerm = (
    v: Perm,
    html: string,
    reply_markup?: InlineKeyboardMarkup,
  ) =>
    put(v.session.claudePid, v.session.threadId ?? v.thread, {
      m: "edit",
      target: { mid: v.messageId },
      text: plain(html),
      html,
      ...(reply_markup ? { extra: { reply_markup } } : {}),
    }).done;
  // The message ends without buttons; it leaves the restart list once that edit settled.
  const closePerm = (v: Perm, html: string) => {
    open.set(v.messageId, html); // a restart before the edit lands writes this verdict, not «scaduta»
    open.flush(); // on disk before the edit is handed to the api
    void editPerm(v, html).then((r) => {
      if (r.ok || r.why !== "stopped") open.remove(v.messageId);
    });
    void recheckHeld(); // the dialog of a waiting request may be next
  };
  // Messages of an earlier run still show buttons that nothing answers: «scaduta», before any new request is posted.
  for (const e of open.earlier)
    void put(e.pid, e.thread, {
      m: "edit",
      target: { mid: e.mid },
      text: plain(e.html),
      html: e.html,
    }).done.then((r) => {
      if (r.ok || r.why !== "stopped") {
        open.remove(e.mid);
        open.flush(); // the next start must not repeat these edits
      }
    });
  const permButtons = (n: number, withDetails: boolean, all = 0) =>
    keyboard([
      [
        ["✅ Consenti", `p:a:${n}`, "success"],
        ["❌ Nega", `p:d:${n}`, "danger"],
      ],
      ...(withDetails ? [[["Dettagli", `p:m:${n}`] as [string, string]]] : []),
      ...(all >= 2
        ? [
            [
              [
                `✅ Consenti tutti (${all}) in questa chat`,
                `p:A:${n}`,
                "success",
              ],
              [`❌ Nega tutti (${all})`, `p:D:${n}`, "danger"],
            ] as [string, string, "danger" | "success"][],
          ]
        : []),
    ]);

  // Per-session pending requests in arrival order (Map insertion order = seq order).
  const pendingOf = (s: Session) =>
    [...perms].filter(([, v]) => v.session === s);
  // The «tutti» group: re-sent requests need their own tap (their dialog is not known to be the head's).
  const groupOf = (s: Session) => pendingOf(s).filter(([, v]) => !v.resent);
  const waitingLine = (tools: string[]) => {
    const c = new Map<string, number>();
    for (const t of tools) c.set(t, (c.get(t) ?? 0) + 1);
    return `in attesa: ${[...c].map(([t, k]) => (k > 1 ? `${t} ×${k}` : t)).join(", ")}`;
  };

  // R-85: one «tutti» row, always on the newest pending message; edits are coalesced per session.
  const timers = new Map<Session, ReturnType<typeof setTimeout>>();
  function schedule(s: Session, ms = d.caps?.renderMs ?? RENDER_MS) {
    if (timers.has(s)) return;
    const t = setTimeout(() => {
      timers.delete(s);
      renderRow(s);
    }, ms);
    t.unref();
    timers.set(s, t);
  }
  function renderRow(s: Session) {
    const group = groupOf(s);
    const newest = group.length >= 2 ? group.at(-1)?.[0] : undefined;
    const line = cut(waitingLine(group.map(([, v]) => v.tool)), 400);
    for (const [n, p] of pendingOf(s)) {
      const all = n === newest ? group.length : 0;
      const key = `${p.details}|${all ? `${all}|${n}|${line}` : ""}`;
      if (key === p.shown) continue;
      const text = all ? `${p.text}\n\n${escapeHtml(line)}` : p.text;
      void editPerm(p, text, permButtons(n, !p.details, all));
      p.shown = key; // the outbox keeps the edits in order, retries and paces them
    }
  }

  // A re-sent request is posted only while its own dialog is on the pane (needles prove it); otherwise it waits here
  // (bounded, 30 min, dropped with its chat) and is looked at again when a request of its chat closes and every few seconds.
  type Held = { s: Session; m: PermReq; at: number };
  const held = new Map<string, Held>();
  let holdTimer: ReturnType<typeof setInterval> | undefined;
  let rechecking = false;
  const now = () => d.caps?.now?.() ?? Date.now();
  function hold(key: string, s: Session, m: PermReq) {
    held.set(key, { s, m, at: now() });
    const mine = [...held].filter(([, e]) => e.s.claudePid === s.claudePid);
    for (const [k] of mine.slice(0, Math.max(0, mine.length - HOLD_PER_PID)))
      held.delete(k);
    while (held.size > HOLD_MAX)
      held.delete(held.keys().next().value as string);
    holdTimer ??= setInterval(() => void recheckHeld(), d.caps?.holdMs ?? 3000);
    holdTimer.unref();
  }
  async function recheckHeld() {
    if (rechecking) return;
    rechecking = true;
    try {
      const byPid = new Map<number, [string, Held][]>();
      for (const [key, e] of [...held]) {
        if (now() - e.at > HOLD_MS || !d.isLive(e.s) || e.s.threadId === null) {
          held.delete(key);
          continue;
        }
        const l = byPid.get(e.s.claudePid) ?? [];
        l.push([key, e]);
        byPid.set(e.s.claudePid, l);
      }
      // one pane read per chat; at most one request posted per chat (the next one waits for its own dialog)
      for (const list of byPid.values()) {
        const s = (list[0] as [string, Held])[1].s;
        const thread = s.threadId;
        if (thread === null) continue;
        const mine = await dialogIsMine(
          d.dialogShows,
          s,
          list.map(([, e]) =>
            needlesOf({
              description: e.m.description,
              preview: e.m.input_preview,
            }),
          ),
          pendingOf(s).map(([, v]) => needlesOf(v)),
        );
        const hit = list.find((_, i) => mine[i]);
        if (!hit) continue;
        const [key, e] = hit;
        held.delete(key);
        if (!d.isLive(s) || s.threadId !== thread) continue;
        inflight.add(key);
        try {
          await post(s, e.m, thread, key);
        } finally {
          inflight.delete(key);
        }
      }
    } finally {
      rechecking = false;
      if (held.size === 0) {
        clearInterval(holdTimer);
        holdTimer = undefined;
      }
    }
  }

  async function permissionRequest(s: Session, m: PermReq) {
    const thread = s.threadId;
    if (thread === null) return;
    // a request posted, held or being posted in this run is never posted again (a re-send after a reconnect)
    const key = `${s.claudePid}:${m.request_id}`;
    if (seen.has(key) || inflight.has(key) || held.has(key)) return;
    inflight.add(key);
    try {
      if (m.resent) {
        // never inline: its dialog may be another pending request's; recheckHeld posts one at a time
        hold(key, s, m);
        void recheckHeld();
        return;
      }
      await post(s, m, thread, key);
    } finally {
      inflight.delete(key);
    }
  }

  async function post(s: Session, m: PermReq, thread: number, key: string) {
    seen.add(key);
    const t0 = now();
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
    try {
      const n = ++seq;
      const { rings } = events.emit("permission", s);
      const body = bodyOf(
        m.description,
        commandOf(m.input_preview),
        m.tool_name,
        300,
      );
      const text = textOf(titleOf("🔐", "Permesso", m.tool_name), body);
      const r = await put(
        s.claudePid,
        thread,
        {
          m: "send",
          text: plain(text),
          html: text,
          extra: { reply_markup: permButtons(n, true) },
        },
        !rings,
      ).done;
      if (!r.ok || r.mid === undefined)
        return void log("router.permission_error", {
          pid: s.claudePid,
          why: r.ok ? "nomid" : r.why,
        });
      const mid = r.mid;
      const v: Perm = {
        session: s,
        requestId: m.request_id,
        tool: m.tool_name,
        description: m.description,
        preview: m.input_preview,
        body,
        text,
        messageId: mid,
        thread,
        details: false,
        ...(m.resent ? { resent: true } : {}),
        shown: "false|",
      };
      open.add({
        pid: s.claudePid,
        thread,
        mid,
        html: closedOf("⌛", "Scaduta", v),
      });
      // Late landing: the dialog may be answered already. Not registered until proven; a tap meanwhile is told to retry
      // (`checking`: it must not clear the keyboard). The post rang before landing (accepted).
      const age = now() - t0;
      if (age > (d.caps?.lateMs ?? LATE_MS) || age < 0) {
        const needles = needlesOf({
          description: m.description,
          preview: m.input_preview,
        });
        let kept = false;
        if (age <= HOLD_MS) {
          checking.add(mid);
          try {
            kept =
              (
                await dialogIsMine(
                  d.dialogShows,
                  s,
                  [needles],
                  pendingOf(s).map(([, x]) => needlesOf(x)),
                )
              )[0] === true;
          } finally {
            checking.delete(mid);
          }
        }
        log("router.permission_late", { pid: s.claudePid, ageMs: age, kept });
        if (!kept) return void closePerm(v, closedOf("⌛", "Scaduta", v));
      }
      if (!d.isLive(s)) {
        // ended while the prompt was in flight (or during the late pane read): nobody can answer it
        if (age > (d.caps?.lateMs ?? LATE_MS) || age < 0)
          return void closePerm(v, closedOf("🔒", "Chat chiusa", v));
        void put(s.claudePid, thread, {
          m: "markup",
          target: { mid },
          reply_markup: null,
        });
        open.remove(mid);
        return;
      }
      perms.set(n, v);
      bound(perms, cap.perms, (k, v) => d.status?.release(v.session, `p:${k}`));
      d.status?.hold(s, `p:${n}`);
      schedule(s);
    } catch (e) {
      log("router.permission_error", { pid: s.claudePid, ...errorFields(e) });
    }
  }

  async function onPermission(
    q: CallbackQuery,
    chat: number,
    mid: number,
    action: string,
    n: number,
  ) {
    if (checking.has(mid))
      return void (await answer(q.id, "verifica in corso, riprova"));
    if (answered.get(n) === mid)
      return void (await answer(q.id, "già risposto"));
    const p = perms.get(n);
    if (p && p.messageId !== mid) {
      // R-88: an old button whose seq a restarted run reused
      await answer(q.id, STALE);
      return void clearKeyboard(chat, mid);
    }
    if (!p || !(d.isRegistered ?? d.isLive)(p.session)) {
      // never issued by this run (e.g. after a router restart): expired, not just inactive
      // R-88: a seq this run does not hold (restart, evicted, future) is expired; «non attiva» only for a known one
      await answer(q.id, !p && !closed.has(n) ? STALE : INACTIVE);
      return void clearKeyboard(chat, mid);
    }
    if (action !== "m" && !d.isLive(p.session))
      return void (await answer(q.id, NOT_CONNECTED)); // R-89: the request stays pending
    if (action === "A" || action === "D") return onAll(q, p, n, action);
    if (action === "m") {
      p.details = true;
      p.body = bodyOf(p.description, pretty(p.preview), p.tool, 1000);
      p.text = textOf(titleOf("🔐", "Permesso", p.tool), p.body);
      await answer(q.id);
      p.shown = ""; // re-render through the same view logic
      return renderRow(p.session);
    }
    const behavior = action === "a" ? "allow" : "deny";
    const label = behavior === "allow" ? "✅ Consentito" : "❌ Negato";
    const verdict = verdictOf(behavior, p);
    // First answer wins: forget the entry before any await.
    perms.delete(n);
    d.status?.release(p.session, `p:${n}`);
    answered.set(n, mid);
    bound(answered, cap.answered);
    p.session.conn?.send({
      type: "permission",
      request_id: p.requestId,
      behavior,
    });
    d.touch(p.session);
    await answer(q.id, label);
    closePerm(p, verdict);
    schedule(p.session);
  }

  // R-85: answers exactly the session's requests pending now, up to the tapped one (never later arrivals).
  async function onAll(
    q: CallbackQuery,
    p: Perm,
    n: number,
    action: "A" | "D",
  ) {
    const behavior = action === "A" ? "allow" : "deny";
    const label = `${behavior === "allow" ? "✅ Consentito" : "❌ Negato"} (tutti)`;
    const snap = p.resent
      ? [[n, p] as const]
      : groupOf(p.session).filter(([k]) => k <= n);
    for (const [k, v] of snap) {
      perms.delete(k);
      d.status?.release(v.session, `p:${k}`);
      answered.set(k, v.messageId);
      v.session.conn?.send({
        type: "permission",
        request_id: v.requestId,
        behavior,
      });
    }
    bound(answered, cap.answered);
    d.touch(p.session);
    await answer(q.id, label);
    for (const [, v] of snap) closePerm(v, verdictOf(behavior, v, " (tutti)"));
    schedule(p.session);
  }

  /** The request was answered in the terminal: close its message and move the «tutti» row. */
  function markAnsweredInTerminal(
    s: Session,
    n: number,
    word = "Risposto nel terminale",
  ): void {
    const v = perms.get(n);
    if (!v || v.session !== s) return;
    perms.delete(n);
    d.status?.release(s, `p:${n}`);
    answered.set(n, v.messageId);
    bound(answered, cap.answered);
    closePerm(v, closedOf("⌨️", word, v));
    schedule(s);
  }

  return {
    permissionRequest,
    /** Looks again at re-sent requests waiting for their dialog (also on a timer and when a request closes). */
    recheckHeld,
    onPermission,
    /** R-62: a reaction never acts on a permission request. */
    isPermissionMessage(mid: number): boolean {
      for (const v of perms.values()) if (v.messageId === mid) return true;
      return false;
    },
    /** Router stop: no more rechecks or renders, held re-sends forgotten. */
    stop() {
      clearInterval(holdTimer);
      holdTimer = undefined;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      held.clear();
      open.flush(); // removals not yet written must not make a restart re-send closing edits
    },
    /** R-87: a chat that ends leaves its pending messages reading «chat chiusa», without buttons. */
    drop(s: Session) {
      clearTimeout(timers.get(s));
      timers.delete(s);
      for (const [k, e] of held)
        if (e.s.claudePid === s.claudePid) held.delete(k);
      for (const [k, v] of perms)
        if (v.session === s) {
          perms.delete(k);
          closed.set(k, v.messageId);
          bound(closed, cap.answered);
          d.status?.release(s, `p:${k}`);
          closePerm(v, closedOf("🔒", "Chat chiusa", v));
        }
    },
    markAnsweredInTerminal,
    /** A «No» in the terminal cancels the session's other parallel calls: no live-looking buttons stay. */
    markCancelledInTerminal(s: Session, seqs: number[]): void {
      for (const n of seqs)
        markAnsweredInTerminal(s, n, "Annullata nel terminale");
    },
    /** Permission requests waiting now, all chats (the /riavvia confirmation states it). */
    pendingCount: (): number => perms.size,
    pendingFor(s: Session): PendingRequest[] {
      return pendingOf(s).map(([seq, v]) => ({
        seq,
        tool: v.tool,
        messageId: v.messageId,
        needles: needlesOf(v),
      }));
    },
  };
}
