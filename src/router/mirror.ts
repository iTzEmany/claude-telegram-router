import type { PluginMessage } from "../shared/protocol.ts";
import { cut, visibleLength } from "../shared/text.ts";
import type { RouterCtx } from "./context.ts";
import { firstLine } from "./digest.ts";
import type { Events, Ring } from "./events.ts";
import {
  copyRows,
  finalRows,
  HTML_LIMIT,
  MAX_MESSAGES,
  type Part,
  PLAIN_LIMIT,
  toMessages,
} from "./mirror-format.ts";
import type { Extra, Op, OutKind } from "./outbox.ts";
import type { Presence } from "./presence.ts";
import type { Session } from "./registry.ts";

type MirrorMsg = Extract<PluginMessage, { type: "mirror" }>;
export const SEEN_MAX = 200;
export function createMirror(
  ctx: Pick<RouterCtx, "outbox">,
  opts: {
    onFinal: (s: Session) => void; // control's queued /model, /effort, /compact is typed after it
    events: Events; // R-101 feed
    ring: Pick<Ring, "terminalPrompt">; // a terminal prompt ends the phone-typing window
    presence?: Pick<Presence, "start" | "stop">; // typing indicator: a terminal prompt starts a turn, the final ends it
    status?: {
      working(s: Session): void;
      idle(s: Session): void;
      isMuted(s: Pick<Session, "claudePid">): boolean;
    };
  },
): {
  handle(s: Session, msg: MirrorMsg): void;
  peekDiff(mid: number): Session | undefined; // the session of an edited final carrying «📄 diff» (survives the row's retirement, not the chat)
  /** R-62: topic and first 200 characters of a recent mirrored message (memory only). */
  lookup(
    mid: number,
  ): { threadId: number; claudePid: number; text: string } | undefined;
  drop(s: Session): void;
} {
  const ring = opts.ring;
  const { events } = opts;
  const diffs = new Map<number, Session>(); // mid of an edited final -> its session, last SEEN_MAX
  const seen = new Map<
    number,
    { threadId: number; claudePid: number; text: string }
  >(); // last SEEN_MAX mirrored messages, never logged
  const remember = (
    mid: number,
    s: Session,
    threadId: number,
    plain: string,
  ) => {
    seen.set(mid, {
      threadId,
      claudePid: s.claudePid,
      text: plain.slice(0, 200),
    });
    if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as number);
  };
  // Every write is journaled now, in decision order; the thread is read from the session, never from the message.
  const put = (s: Session, kind: OutKind, op: Op, silent = true) =>
    s.threadId === null
      ? undefined
      : ctx.outbox.put({
          pid: s.claudePid,
          thread: s.threadId,
          kind,
          op,
          silent,
        });
  // html first (a parse error retries as plain, in the outbox); plain is cut to the limit.
  const textOp = (p: Part, extra: Extra = {}) => ({
    text: cut(p.plain, PLAIN_LIMIT),
    // html over the limit cannot be cut safely: plain, cut
    ...(p.html !== "" && visibleLength(p.html) <= HTML_LIMIT
      ? { html: p.html }
      : {}),
    extra: { link_preview_options: { is_disabled: true }, ...extra },
  });

  // `extra` (the buttons) is dropped on a 400; `keep` (the quote) stays.
  const sendPart = (
    s: Session,
    p: Part,
    silent: boolean,
    kind: OutKind,
    extra: Extra = {},
    keep: Extra = {},
  ) => {
    const threadId = s.threadId as number;
    const r = put(
      s,
      kind,
      {
        m: "send",
        ...textOp(p, { ...keep, ...extra }),
        ...(extra.reply_markup ? { markupOptional: true } : {}),
      },
      silent,
    );
    r?.done.then((x) => {
      // the outbox moves a gone topic's items to the chat's new one (onGone): the session's thread is where it landed
      if (x.ok && x.mid !== undefined)
        remember(x.mid, s, s.threadId ?? threadId, p.plain);
    });
    return r;
  };

  const sendText = (s: Session, kind: OutKind, text: string) =>
    put(s, kind, { m: "send", text });

  const sendDoc = (
    s: Session,
    kind: OutKind,
    text: string,
    silent: boolean,
    keep: Extra = {},
  ) =>
    put(
      s,
      kind,
      {
        m: "doc",
        name: "risposta.md",
        content: text,
        extra: { ...keep, caption: `${cut(text, 300)}…` },
      },
      silent,
    );

  const peekDiff = (mid: number) => diffs.get(mid);

  return {
    peekDiff,
    lookup: (mid) => seen.get(mid),
    handle(s, msg) {
      // plain mirror: nothing about tool status or subagents reaches the topic
      if (
        msg.kind === "status" ||
        msg.kind === "agent_start" ||
        msg.kind === "agent_stop"
      )
        return;
      if (msg.kind === "progress") opts.status?.working(s);
      if (msg.kind === "prompt") {
        ring.terminalPrompt(s);
        opts.status?.working(s);
        opts.presence?.start(s);
      }
      if (msg.kind === "final") {
        opts.status?.idle(s);
        opts.presence?.stop(s, true);
        opts.onFinal(s);
      }
      if (msg.text !== "") handleMsg(s, msg);
    },
    drop(s) {
      opts.presence?.stop(s);
      for (const [mid, x] of diffs) if (x === s) diffs.delete(mid);
    },
  };

  function handleMsg(s: Session, msg: MirrorMsg) {
    if (msg.kind === "prompt") {
      const t = msg.text.length > 3500 ? `${cut(msg.text, 3500)}…` : msg.text;
      return sendText(s, "prompt", `🖥 tu: ${t}`);
    }
    if (msg.kind === "peer") {
      if (!msg.name || !msg.dir) return;
      const t = msg.text.length > 3500 ? `${cut(msg.text, 3500)}…` : msg.text;
      const tag = msg.dir === "out" ? "📤 a" : "📨 da";
      return sendText(s, "peer", `${tag} ${msg.name}: ${t}`);
    }
    const final = msg.kind === "final";
    // R-67: the first part (or the document) quotes the owner's message that started the turn
    const reply = msg.replyTo
      ? {
          reply_parameters: {
            message_id: msg.replyTo,
            allow_sending_without_reply: true,
          },
        }
      : {};
    // a final counts in the digest (peer-started ones too) and decides its ring
    const rings =
      final &&
      events.emit(msg.peerTurn === true ? "peer_final" : "final", s, {
        line: firstLine(msg.text),
      }).rings;
    // no hook chunks: the raw text as plain, or a document when too long
    const messages = toMessages(msg.parts);
    const tooBig =
      msg.text.length > PLAIN_LIMIT &&
      (msg.parts.length === 0 ||
        messages.length > MAX_MESSAGES ||
        messages.some(
          (m) =>
            m.plain.length > PLAIN_LIMIT ||
            (m.html !== "" && visibleLength(m.html) > HTML_LIMIT),
        ));
    if (tooBig) {
      return sendDoc(
        s,
        final ? "final" : "progress",
        msg.text,
        !(final && rings),
        reply,
      );
    }
    const parts = msg.parts.length
      ? msg.parts
      : [{ html: "", plain: cut(msg.text, PLAIN_LIMIT) }];
    if (!final) {
      if (parts.every((x) => x.plain.trim() === "")) return; // never a bare blank
    }
    const out = msg.parts.length ? messages : parts;
    for (const [i, part] of out.entries()) {
      const last = final && i === out.length - 1;
      const copy = last ? copyRows(msg.text) : [];
      const r = sendPart(
        s,
        part,
        !(final && rings && last),
        final ? "final" : "progress",
        last
          ? copy.length || msg.edited
            ? {
                reply_markup: {
                  inline_keyboard: finalRows(copy, msg.edited),
                },
              }
            : {}
          : {},
        i === 0 ? reply : {},
      );
      if (!last || !r) continue;
      r.done.then((x) => {
        if (!(x.ok && x.mid !== undefined)) return;
        const id = x.mid;
        if (msg.edited) {
          diffs.set(id, s);
          if (diffs.size > SEEN_MAX)
            diffs.delete(diffs.keys().next().value as number);
        }
        events.finalSent(s, firstLine(msg.text), id);
      });
    }
  }
}
