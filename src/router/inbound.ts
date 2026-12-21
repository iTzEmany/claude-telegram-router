/**
 * Inbound Telegram handling for the router.
 * Adapted from the official Telegram channel plugin for Claude Code
 * (claude-plugins-official/telegram 0.0.7, server.ts), Apache-2.0.
 * Changes: allowlist + group gate first, routing by forum thread through the
 * registry, one handler for all message kinds, photos via the shared
 * downloader, unknown groups are left, no pairing, no permission relay.
 */

import type {
  ChatMemberUpdated,
  Message,
  MessageReactionUpdated,
} from "grammy/types";
import { DOWNLOAD_MAX_BYTES } from "../shared/protocol.ts";
import { cut, escapeHtml } from "../shared/text.ts";
import { type Command, classify, createCommands } from "./commands.ts";
import { DEFAULT_TRANSCRIBE_CMD } from "./config.ts";
import type { RouterCtx } from "./context.ts";
import { deliverText } from "./deliver.ts";
import { type Ring, SILENT } from "./events.ts";
import type { createForms } from "./forms.ts";
import { inboundMeta, isOwnerInGroup } from "./gate.ts";
import { errorFields, log } from "./log.ts";
import { card, ICON, notice } from "./look.ts";
import type { Registry, Session } from "./registry.ts";
import type { createScreen } from "./screen.ts";
import type { TerminalDeps } from "./terminal.ts";
import { ECHO_MAX, TRANSCRIBE_TIMEOUT_MS, transcribe } from "./voice.ts";

const helpRow = (cmd: string, what: string) =>
  `▸ <code>${escapeHtml(cmd)}</code>  ${escapeHtml(what)}`;
const helpGroup = (title: string, rows: [string, string][]) =>
  `▌ <b>${escapeHtml(title)}</b>\n${rows.map(([c, w]) => helpRow(c, w)).join("\n")}`;
/** F-27: HTML (send with parse_mode HTML), one command per line under bold headings. */
export const HELP_TEXT = [
  card(
    ICON.help,
    "Comandi",
    "Questo gruppo ha un topic per ogni chat Claude Code aperta con ctg: scrivi nel topic di una chat per parlarle.",
  ),
  helpGroup("Chat", [
    ["/sessions", "chat attive e finite oggi"],
    ["/nome <nome>", "nome della chat, solo nel topic; senza nome lo toglie"],
    ["/annulla", "ritira le domande aperte"],
    ["/domande", "rimanda le domande del terminale"],
    ["/mute", "silenzia le risposte"],
    ["/riepilogo", "cosa è successo"],
  ]),
  helpGroup("Silenzio", [
    ["/silenzio <30m|8h|fino 7:30|off>", "silenzio globale"],
  ]),
  helpGroup("Schermo e file", [
    ["/terminale", "schermo di una chat"],
    ["/schermo", "screenshot del PC"],
    ["/pc", "stato del PC"],
    ["/file <percorso>", "invia un file"],
    ["/diff", "modifiche non committate"],
    ["/export", "trascrizione in .md"],
  ]),
  helpGroup("Spese e sistema", [
    ["/costi", "spesa"],
    ["/inbox", "file ricevuti: spazio e svuota, nel General"],
    ["/risorse", "dispositivi in uso"],
    ["/riavvia", "riavvia il router, nel General"],
    ["/modello", "modello"],
    ["/effort <livello>", "effort"],
    ["/compatta", "compattazione"],
  ]),
  helpGroup("Solo nei topic", [
    ["/stop", "ferma il turno"],
    ["/pilot, /kickoff, /refactor, /ideas", "routine autonome"],
  ]),
].join("\n\n");
/** F-24: notices carry a subject. Both are HTML. */
export const INACTIVE_TEXT = notice(
  ICON.warn,
  "Chat non attiva",
  "messaggio non consegnato",
);

type Attachment = {
  kind: string;
  file_id: string;
  size?: number;
  mime?: string;
  name?: string;
};

// Uploader-controlled names land inside the <channel> block: strip delimiters.
const safeName = (s: string | undefined) => s?.replace(/[<>[\]\r\n;]/g, "_");

function describe(m: Message): { text: string; att?: Attachment } | null {
  if (m.text !== undefined) return { text: m.text };
  const cap = m.caption;
  if (m.photo) return { text: cap ?? "(photo)" };
  if (m.document) {
    const d = m.document;
    const name = safeName(d.file_name);
    return {
      text: cap ?? `(document: ${name ?? "file"})`,
      att: {
        kind: "document",
        file_id: d.file_id,
        size: d.file_size,
        mime: d.mime_type,
        name,
      },
    };
  }
  if (m.voice)
    return {
      text: cap ?? "(voice message)",
      att: {
        kind: "voice",
        file_id: m.voice.file_id,
        size: m.voice.file_size,
        mime: m.voice.mime_type,
      },
    };
  if (m.audio) {
    const a = m.audio;
    const name = safeName(a.file_name);
    return {
      text: cap ?? `(audio: ${safeName(a.title) ?? name ?? "audio"})`,
      att: {
        kind: "audio",
        file_id: a.file_id,
        size: a.file_size,
        mime: a.mime_type,
        name,
      },
    };
  }
  if (m.video)
    return {
      text: cap ?? "(video)",
      att: {
        kind: "video",
        file_id: m.video.file_id,
        size: m.video.file_size,
        mime: m.video.mime_type,
        name: safeName(m.video.file_name),
      },
    };
  if (m.video_note)
    return {
      text: "(video note)",
      att: {
        kind: "video_note",
        file_id: m.video_note.file_id,
        size: m.video_note.file_size,
      },
    };
  if (m.sticker) {
    const emoji = m.sticker.emoji ? ` ${m.sticker.emoji}` : "";
    return {
      text: `(sticker${emoji})`,
      att: {
        kind: "sticker",
        file_id: m.sticker.file_id,
        size: m.sticker.file_size,
      },
    };
  }
  return null; // service message or unsupported kind
}

// Control characters except \n and \t: a transcription is untrusted text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const TEXT_MAX = 8000;
const OFF_CHAIN = new Set<string>([
  "stop",
  "help",
  "sessions",
  "terminal",
  "screen",
  "pc",
  "file",
  "diff",
  "export",
  "resources",
  "quiet",
  "digest",
  "costs",
  "restart",
  "inbox",
]);
const NOTICE_EVERY_MS = 60_000;
const VOICE_MAX_BYTES = DOWNLOAD_MAX_BYTES;
const TOO_BIG_ECHO = "file troppo grande per il bot (limite 20 MB)";

export function createInbound(
  ctx: RouterCtx & {
    allowFrom: Set<string>;
    registry: Registry;
    forms?: Pick<
      ReturnType<typeof createForms>,
      "captureText" | "withdrawOpen" | "domande"
    >;
    botId: number;
    botUsername?: string;
    allowRawInput?: boolean;
    screen?: ReturnType<typeof createScreen>; // /terminale
    pc?: { render(): Promise<{ html: string }> }; // /pc
    files?: { send(t: { session?: Session }, arg: string): Promise<void> }; // /file
    diff?: Parameters<typeof createCommands>[1]["diff"]; // /diff
    exportChat?: Parameters<typeof createCommands>[1]["exportChat"]; // /export
    desktop?: { screenshot(thread: number | undefined): Promise<void> }; // /schermo
    terminal: TerminalDeps; // built in router.ts; tests inject fake tmux
    now?: () => number;
    spillDir?: string; // long / multi-line slash commands (D-279)
    transcribeCmd?: string; // router.ts passes it from config (`~` already expanded there)
    transcribeTimeoutMs?: number;
    mute?: (s: Session) => boolean;
    ring: Pick<Ring, "phoneMessage" | "phoneTyping">; // a phone message ends the presence window (R-92); a typed line opens phone-typing (R-91)
    reactions?: {
      lookup(
        mid: number,
      ): { threadId: number; claudePid: number; text: string } | undefined;
      isPermissionMessage(mid: number): boolean;
    };
    presence?: {
      received(msgId: number, s: Session): void;
      stop?(s: Session): void;
      isActive?(s: Session): boolean;
    }; // 👀 after a successful delivery; /stop ends typing
    control?: Parameters<typeof createCommands>[1]["control"];
    quiet?: Parameters<typeof createCommands>[1]["quiet"];
    digest: Parameters<typeof createCommands>[1]["digest"];
    costs?: Parameters<typeof createCommands>[1]["costs"];
    ended?: Parameters<typeof createCommands>[1]["ended"];
    label?: Parameters<typeof createCommands>[1]["label"];
    labelOf?: Parameters<typeof createCommands>[1]["labelOf"];
    restart?: Parameters<typeof createCommands>[1]["restart"];
    inbox?: Parameters<typeof createCommands>[1]["inbox"];
    resources?: Parameters<typeof createCommands>[1]["resources"]; // /risorse
  },
): {
  onMessage(m: Message): Promise<void>;
  /** R-61 button taps of the owner (already gated): «continua» as an owner text, or /stop. No form capture, no message id, no reaction. */
  quick(s: Session, action: "c" | "s", from: Message["from"]): void;
  onMyChatMember(u: ChatMemberUpdated): Promise<void>;
  /** R-62: 👍 → «sì», 👎 → «no» (+ quote line) in the topic of the reacted mirrored message; never a permission verdict, no form capture. */
  onReaction(r: MessageReactionUpdated): void;
} {
  const now = ctx.now ?? Date.now;
  const allowRawInput = ctx.allowRawInput ?? true;
  const transcribeCmd = ctx.transcribeCmd ?? DEFAULT_TRANSCRIBE_CMD;
  const commands = createCommands(ctx, {
    registry: ctx.registry,
    terminal: ctx.terminal,
    helpText: HELP_TEXT,
    mute: ctx.mute,
    ring: ctx.ring,
    forms: ctx.forms,
    screen: ctx.screen,
    pc: ctx.pc,
    files: ctx.files,
    diff: ctx.diff,
    exportChat: ctx.exportChat,
    desktop: ctx.desktop,
    presence: ctx.presence?.stop
      ? { stop: ctx.presence.stop, isActive: ctx.presence.isActive }
      : undefined,
    control: ctx.control,
    quiet: ctx.quiet,
    digest: ctx.digest,
    costs: ctx.costs,
    ended: ctx.ended,
    label: ctx.label,
    labelOf: ctx.labelOf,
    restart: ctx.restart,
    inbox: ctx.inbox,
    resources: ctx.resources,
    now: ctx.now,
    spillDir: ctx.spillDir,
  });
  const leave = async (chatId: number, why: string) => {
    try {
      await ctx.api.leaveChat(chatId); // not through the group queue: it is another chat
      log("inbound.left_chat", { chat: chatId, why });
    } catch (e) {
      log("inbound.leave_error", { chat: chatId, ...errorFields(e) });
    }
  };

  // `say` and commands.reply(…, true) take HTML (HELP_TEXT, INACTIVE_TEXT); the outbox plain fallback is the visible text.
  const unHtml = (h: string) =>
    h
      .replace(/<[^>]*>/g, "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  // Notices share the paced queue with replies: a flood of them must not starve replies.
  const lastNotice = new Map<string, number>();
  const say = async (text: string, threadId?: number) => {
    const key = threadId === undefined ? "help" : `inactive:${threadId}`;
    const t = now();
    const prev = lastNotice.get(key);
    if (prev !== undefined && t - prev < NOTICE_EVERY_MS) {
      log("inbound.notice_dropped", { key });
      return;
    }
    lastNotice.set(key, t);
    // In a topic: a durable notice (outbox). pid 0 = no live chat owns it, so a vanished topic drops it, never recreated.
    if (threadId !== undefined)
      return void ctx.outbox.put({
        pid: 0,
        thread: threadId,
        kind: "notice",
        op: { m: "send", text: unHtml(text), html: text },
        silent: true,
      });
    try {
      await ctx.queue.push(() =>
        ctx.api.sendMessage(ctx.groupChatId, text, {
          ...SILENT,
          parse_mode: "HTML",
        }),
      );
    } catch (e) {
      log("inbound.reply_error", errorFields(e));
    }
  };

  // An explicit command always gets its answer: no 60 s notice limit.
  async function command(
    c: Exclude<Command, { kind: "channel" }>,
    msgId: number,
    thread: number,
    from?: Message["from"],
  ): Promise<void> {
    const s = ctx.registry.byThread(thread);
    if (!s?.conn) return void commands.reply(INACTIVE_TEXT, thread, true);
    return commands.topic(c, s, msgId, thread, from);
  }

  async function deliver(
    m: Message,
    d: { text: string; att?: Attachment },
    thread: number,
    c: Command | null,
  ): Promise<void> {
    const s = ctx.registry.byThread(thread);
    if (c && c.kind !== "channel")
      return command(c, m.message_id, thread, m.from);
    if (!s?.conn) return void say(INACTIVE_TEXT, thread);
    const pid = s.claudePid;
    // Plain text answering a pending «Altro» of an `ask` form is that answer, not a message to the chat.
    if (
      m.text !== undefined &&
      m.from &&
      (!c || c.kind === "channel") &&
      ctx.forms?.captureText(s, m.text, {
        chat: m.chat.id,
        mid: m.message_id,
        from: m.from,
      })
    )
      return;

    let imagePath: string | undefined;
    if (m.photo) {
      const best = m.photo[m.photo.length - 1];
      if (best) {
        try {
          imagePath = await ctx.downloader.download(best.file_id);
        } catch (e) {
          log("inbound.photo_error", { pid, ...errorFields(e) });
        }
      }
    }
    let content = d.text;
    let echo: string | undefined;
    // Known size over the getFile limit: no download, a note instead of the attachment fields (voice/audio keep their own path).
    const big =
      d.att &&
      d.att.kind !== "voice" &&
      d.att.kind !== "audio" &&
      (d.att.size ?? 0) > DOWNLOAD_MAX_BYTES
        ? d.att
        : undefined;
    if (big) {
      content = `${m.caption ? `${m.caption}\n` : ""}(file ${cut((big.name ?? big.kind).replace(CONTROL, "").replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ""), 100)} troppo grande, non scaricato)`;
      echo = TOO_BIG_ECHO;
    }
    if (d.att && (d.att.kind === "voice" || d.att.kind === "audio")) {
      const cap = m.caption ? `${m.caption}\n` : "";
      try {
        if ((d.att.size ?? 0) > VOICE_MAX_BYTES)
          throw new Error("troppo grande (oltre 20 MB)");
        const path = await ctx.downloader.download(d.att.file_id);
        const t = await transcribe(
          transcribeCmd,
          path,
          ctx.transcribeTimeoutMs ?? TRANSCRIBE_TIMEOUT_MS,
        );
        const clean = t && cut(t.replace(CONTROL, ""), TEXT_MAX);
        content = clean
          ? `${cap}${clean}\n(audio: ${path})`
          : `${cap}(audio non trascritto: ${path})`;
        echo = clean
          ? `🎙 ${cut(clean, ECHO_MAX)}`
          : `trascrizione non riuscita: file salvato in ${path}`;
      } catch (e) {
        log("inbound.voice_error", { pid, ...errorFields(e) });
        const why =
          e instanceof Error && e.message.startsWith("troppo")
            ? e.message
            : "errore di scaricamento";
        content = `${cap}(audio non scaricato)`;
        echo = `vocale non scaricato: ${why}`;
      }
    }
    // The session may have disconnected or ended (bye) while the photo downloaded.
    if (ctx.registry.byThread(thread) !== s || !ctx.registry.isLive(s))
      return void say(INACTIVE_TEXT, thread);
    if (m.photo?.length)
      ctx.ownership.addFile(s, m.photo[m.photo.length - 1]?.file_id as string);
    const a = big ? undefined : d.att;
    if (a) ctx.ownership.addFile(s, a.file_id);
    ctx.ownership.addMessage(s, m.message_id);
    const sent = deliverText(
      s,
      content,
      {
        ...inboundMeta(m.chat.id, m.message_id, m.from, m.date),
        ...(imagePath ? { image_path: imagePath } : {}),
        ...(a
          ? {
              attachment_kind: a.kind,
              attachment_file_id: a.file_id,
              ...(a.size != null ? { attachment_size: String(a.size) } : {}),
              ...(a.mime ? { attachment_mime: a.mime } : {}),
              ...(a.name ? { attachment_name: a.name } : {}),
            }
          : {}),
      },
      (x) => ctx.registry.touch(x.claudePid),
    );
    if (sent) {
      ctx.ring.phoneMessage(s);
      ctx.presence?.received(m.message_id, s);
    }
    // After delivery and not awaited: the chat never waits behind mirror traffic.
    if (sent && echo)
      void ctx.queue
        .push(() =>
          ctx.api.sendMessage(ctx.groupChatId, echo, {
            message_thread_id: thread,
            reply_parameters: { message_id: m.message_id },
            ...SILENT,
          }),
        )
        .catch((e) => log("inbound.reply_error", errorFields(e)));
  }

  return {
    quick(s, action, from) {
      const thread = s.threadId;
      if (thread === null) return;
      if (action === "s")
        return void commands
          .stop(s, thread)
          .catch((e) => log("inbound.deliver_error", errorFields(e)));
      ctx.chains.enqueue(thread, () => {
        if (!ctx.registry.isLive(s)) return;
        const meta = inboundMeta(ctx.groupChatId, 0, from, now() / 1000);
        deliverText(
          s,
          "continua",
          {
            chat_id: meta.chat_id,
            user: meta.user,
            user_id: meta.user_id,
            ts: meta.ts,
          },
          (x) => ctx.registry.touch(x.claudePid),
        );
      });
    },
    async onMessage(m) {
      const fromId = String(m.from?.id);
      if (!isOwnerInGroup(m.chat.id, m.from?.id, ctx)) {
        log("inbound.dropped", {
          reason: ctx.allowFrom.has(fromId) ? "foreign_chat" : "not_allowed",
          chat: m.chat.id,
          msg: m.message_id,
        });
        if (
          !ctx.allowFrom.has(fromId) &&
          m.chat.id !== ctx.groupChatId &&
          (m.chat.type === "group" || m.chat.type === "supergroup")
        )
          await leave(m.chat.id, "foreign_group");
        return;
      }
      const d = m.from?.is_bot ? null : describe(m);
      if (!d) {
        log("inbound.dropped", { reason: "ignored", msg: m.message_id });
        return;
      }

      const thread = m.is_topic_message ? m.message_thread_id : undefined;
      // Classified once, before anything is chained.
      const c =
        m.text === undefined
          ? null
          : classify(m.text, {
              allowRawInput,
              botUsername: ctx.botUsername,
              forwarded: m.forward_origin !== undefined,
            });
      // Notices are fire-and-forget: a paced queue must not stall other topics.
      if (thread === undefined) {
        if (c)
          void commands.general(c).then((ok) => {
            if (!ok) void say(HELP_TEXT);
          });
        else void say(HELP_TEXT);
        return;
      }

      // /stop, /help, /sessions and the PC words run now, off the chain: a slow download or typing step must not delay them.
      if (c && c.kind !== "channel" && OFF_CHAIN.has(c.kind))
        return void command(c, m.message_id, thread).catch((e) =>
          log("inbound.deliver_error", errorFields(e)),
        );
      ctx.chains.enqueue(thread, () => deliver(m, d, thread, c));
    },

    onReaction(r) {
      if (!isOwnerInGroup(r.chat.id, r.user?.id, ctx)) return;
      log("inbound.reaction_seen", { n: 1 });
      const has = (e: string) =>
        r.new_reaction.some((x) => x.type === "emoji" && x.emoji === e);
      const was = (e: string) =>
        r.old_reaction.some((x) => x.type === "emoji" && x.emoji === e);
      const up = has("👍");
      // exactly one thumb now, and it was not there before: adding ❤ to a 👍 must not re-deliver
      if (up === has("👎") || (up ? was("👍") : was("👎"))) return;
      const t = ctx.reactions?.lookup(r.message_id);
      if (!t || ctx.reactions?.isPermissionMessage(r.message_id)) return;
      const s = ctx.registry.byThread(t.threadId);
      // a topic reused by a newer session must not receive a reaction on an old message
      if (!s?.conn || s.claudePid !== t.claudePid || !r.user) return;
      // Compact format: the word, then «> quote» on a second line (single-line quote).
      const content = `${up ? "sì" : "no"}\n> ${t.text.replace(/\s+/g, " ")}`;
      log("inbound.reaction", { n: 1 });
      ctx.chains.enqueue(t.threadId, () => {
        if (!ctx.registry.isLive(s)) return;
        const meta = inboundMeta(ctx.groupChatId, 0, r.user, r.date);
        deliverText(
          s,
          content,
          {
            chat_id: meta.chat_id,
            user: meta.user,
            user_id: meta.user_id,
            ts: meta.ts,
          },
          (x) => ctx.registry.touch(x.claudePid),
        );
      });
    },

    async onMyChatMember(u) {
      if (u.chat.id === ctx.groupChatId) return;
      const st = u.new_chat_member.status;
      if (
        u.new_chat_member.user.id === ctx.botId &&
        (st === "member" || st === "administrator")
      )
        await leave(u.chat.id, "added_elsewhere");
    },
  };
}
