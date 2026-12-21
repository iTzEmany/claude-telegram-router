// Classifies a text message from a chat topic (Phase 3): a command typed into the chat's terminal, /stop,
// a raw `> ` line, or plain text for the channel. Message text is never logged.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { User } from "grammy/types";
import { cut, escapeHtml } from "../shared/text.ts";
import { buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import {
  type createControl,
  EFFORT_LEVELS,
  type EffortLevel,
  MULTILINE_TEXT,
  refusalText,
} from "./control.ts";
import { type Digest, type Ring, SILENT } from "./events.ts";
import type { createForms } from "./forms.ts";
import { INBOX_TOPIC_TEXT } from "./inbox-cmd.ts";
import { codeFields, errorFields, log } from "./log.ts";
import { card, head, ICON, notice } from "./look.ts";
import { pcKeyboard } from "./pc.ts";
import {
  applyQuiet,
  QUIET_ASK_TEXT,
  QUIET_BUTTONS,
  type Quiet,
  quietOnText,
} from "./quiet.ts";
import type { Registry, Session } from "./registry.ts";
import { RESTART_TOPIC_TEXT } from "./restart.ts";
import type { EndedChat } from "./state.ts";
import { usd } from "./stats.ts";
import {
  captureScreen,
  MAX_CHARS,
  paneState,
  sendEscape,
  type TerminalDeps,
  type TypeResult,
  typeLine,
} from "./terminal.ts";
import { TopicGoneError } from "./topics.ts";

type From = User | undefined;
export type Command =
  | { kind: "stop" }
  | { kind: "help" }
  | { kind: "sessions" }
  | { kind: "mute" }
  | { kind: "quiet"; arg: string }
  | { kind: "digest" }
  | { kind: "terminal" }
  | { kind: "screen" }
  | { kind: "pc" }
  | { kind: "model" }
  | { kind: "effort"; level?: EffortLevel }
  | { kind: "compact" }
  | { kind: "file"; arg: string }
  | { kind: "diff" }
  | { kind: "export" }
  | { kind: "label"; arg: string }
  | { kind: "costs" }
  | { kind: "restart" }
  | { kind: "inbox" }
  | { kind: "resources" }
  | { kind: "cancel"; reason?: string }
  | { kind: "questions" }
  | { kind: "type"; text: string; raw?: true } // raw: a `> ` line, typed verbatim, never spilled
  | { kind: "reject_multiline" }
  | { kind: "raw_disabled" }
  | { kind: "channel" };

// HTML notices (F-24): each starts with an icon and a bold title
export const TOPIC_ONLY_TEXT = head(
  ICON.info,
  "Solo in un topic",
  "usalo nel topic della chat",
);
export const NOTHING_RUNNING_TEXT = head(ICON.info, "Niente in corso");
/** A dialog or the status line's «esc to interrupt» (a turn running past presence's memory). */
const paneRunning = (screen: string): boolean => {
  const p = paneState(screen);
  return p.dialog || p.running;
};
export const STOPPED_TEXT = head("⏹", "Fermato");
export const ALREADY_SENT_TEXT = head(ICON.info, "Già inviato");

export const RAW_DISABLED_TEXT = notice(
  ICON.info,
  "Input diretto",
  "disattivato",
);
export const UNAVAILABLE_TEXT = head(ICON.info, "Non disponibile"); // HTML (F-24)
/** HTML failure notice with the command as subject (F-24). */
const failed = (subject: string) => notice(ICON.warn, subject, "non riuscito");
const NO_CHATS_TEXT = "nessuna chat oggi";

export const COMMAND_MENU = [
  { command: "pilot", description: "Avvia o controlla /pilot nella chat" },
  { command: "kickoff", description: "Avvia /kickoff nella chat" },
  { command: "refactor", description: "Avvia /refactor nella chat" },
  { command: "ideas", description: "Avvia /ideas nella chat" },
  { command: "stop", description: "Interrompe Claude (Esc)" },
  { command: "annulla", description: "Ritira il modulo di domande aperto" },
  // +1 command (26): re-post the open terminal question at the bottom (R-136)
  {
    command: "domande",
    description: "Rimanda le domande aperte del terminale",
  },
  {
    command: "mute",
    description: "Silenzia o riattiva i suoni delle risposte",
  },
  {
    command: "silenzio",
    description: "Silenzio globale: 30m, 8h, fino 7:30, off",
  },
  { command: "riepilogo", description: "Riepilogo di cosa è successo" },
  {
    command: "sessions",
    description: "Elenca le chat attive e quelle finite oggi",
  },
  { command: "terminale", description: "Mostra lo schermo del terminale" },
  { command: "schermo", description: "Screenshot del PC" },
  { command: "pc", description: "Stato del PC: CPU, RAM, dischi, batteria" },
  { command: "modello", description: "Cambia modello (pulsanti)" },
  { command: "effort", description: "Cambia effort (pulsanti)" },
  { command: "compatta", description: "Compatta la conversazione" },
  { command: "file", description: "Invia un file o elenca una cartella" },
  { command: "diff", description: "Modifiche non committate della chat" },
  // +1 command (24): the chat's transcript as a file (R-44)
  { command: "export", description: "Trascrizione della chat in un file .md" },
  { command: "nome", description: "Dai un nome alla chat (nel topic)" },
  { command: "costi", description: "Spesa di oggi, ieri e 7 giorni" },
  // +1 command (22): the phone is the only way to restart a misbehaving router (R-111)
  { command: "riavvia", description: "Riavvia il router (con conferma)" },
  // +1 command (23): the inbox cap and emptying from the phone (R-114, R-115)
  { command: "inbox", description: "Spazio dei file ricevuti (e svuota)" },
  // +1 command (25): which chat holds the phone (R-57)
  { command: "risorse", description: "Dispositivi in uso e da quale chat" },
  { command: "help", description: "Mostra l'aiuto" },
];

/** Pure. `botUsername` is ours: `/cmd@OurBot` loses the suffix on the first word, other bots' are kept. */
export function classify(
  raw: string,
  o: { allowRawInput: boolean; botUsername?: string; forwarded?: boolean },
): Command {
  // A forwarded message is someone else's text: never a command.
  if (o.forwarded) return { kind: "channel" };
  const text = raw.trimStart();
  const multi = /[\r\n]/.test(text);
  if (text.startsWith("> ")) {
    if (!o.allowRawInput) return { kind: "raw_disabled" };
    return multi
      ? { kind: "reject_multiline" }
      : { kind: "type", text: text.slice(2), raw: true };
  }
  if (!text.startsWith("/")) return { kind: "channel" };
  if (multi) {
    // Only a non-reserved slash command may span lines (it is spilled to a file, see `spill`).
    const first = text.replace(/[\r\n][\s\S]*/, "");
    const r = classify(first, o);
    if (r.kind === "channel") return r;
    return r.kind === "type"
      ? { kind: "type", text: r.text + text.slice(first.length) }
      : { kind: "reject_multiline" };
  }
  const u = o.botUsername?.toLowerCase();
  const at = text.match(/^(\S*?)@(\S+)/);
  // `/cmd@OtherBot` is meant for another bot.
  if (at && at[2]?.toLowerCase() !== u) return { kind: "channel" };
  const typed = at ? text.replace(/^\S*?@\S+/, at[1] as string) : text;
  // Reserved commands match the first word: `/help me` is still help.
  switch (typed.split(/\s/, 1)[0]?.toLowerCase()) {
    case "/stop":
      return { kind: "stop" };
    case "/help":
      return { kind: "help" };
    case "/sessions":
      return { kind: "sessions" };
    case "/mute":
      return { kind: "mute" };
    case "/silenzio":
      return { kind: "quiet", arg: typed.replace(/^\S+\s*/, "").trim() };
    case "/riepilogo":
      return { kind: "digest" };
    case "/terminale":
      return { kind: "terminal" };
    case "/schermo":
      return { kind: "screen" };
    case "/pc":
      return { kind: "pc" };
    case "/modello":
      return { kind: "model" };
    case "/compatta":
      return { kind: "compact" };
    case "/effort": {
      // a valid level acts at once like today's typed line; any other argument shows the buttons
      const a = typed.split(/\s+/).slice(1);
      const level = EFFORT_LEVELS.find((l) => l === a[0]?.toLowerCase());
      return a.length === 1 && level
        ? { kind: "effort", level }
        : { kind: "effort" };
    }
    case "/diff":
      return { kind: "diff" };
    case "/export":
      return { kind: "export" }; // argument ignored; never typed (Claude Code has its own /export dialog)
    case "/inbox":
      return { kind: "inbox" };
    case "/risorse":
      return { kind: "resources" }; // argument ignored
    case "/riavvia":
      return { kind: "restart" };
    case "/costi":
      return { kind: "costs" };
    case "/nome":
      return { kind: "label", arg: typed.replace(/^\S+\s*/, "").trim() };
    case "/file":
      return { kind: "file", arg: typed.replace(/^\S+\s*/, "").trim() };
    case "/domande":
      return { kind: "questions" };
    case "/annulla":
      return {
        kind: "cancel",
        reason: typed.split(/\s+/).slice(1).join(" ") || undefined,
      };
  }
  return { kind: "type", text: typed };
}

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const LABEL_MAX = 32;
// Control, format (bidi, zero-width, BOM) and line/paragraph separators: none may reach a topic title.
const LABEL_BAD = /(?!\u200D)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u; // U+200D stays: emoji sequences (D-202)
const LABEL_INVALID_TEXT = `nome non valido: una riga, al massimo ${LABEL_MAX} caratteri, senza caratteri di controllo`;

export type CostsReport = {
  today: [string, number][];
  todayTotal: number;
  yesterday: number;
  week: number;
};
/** /costi (R-119): HTML (every name escaped), list-price estimate. */
export function costsText(
  r: CostsReport,
  caps: { chatUsd?: number; dayUsd?: number },
): string {
  const lines = [head(ICON.costs, "Costi di oggi")];
  // Telegram's limit is 4096: keep room for the rest and say when chats were left out
  let used = 600;
  let shown = 0;
  for (const [name, v] of r.today) {
    const l = `▸ ${escapeHtml(cut(name, 60))} · ${usd(v)}`;
    used += l.length + 1;
    if (used > 3900) break;
    lines.push(l);
    shown++;
  }
  if (shown < r.today.length) lines.push("…");
  lines.push(
    `<b>Totale</b> · <b>${usd(r.todayTotal)}</b>`,
    `Ieri · ${usd(r.yesterday)}`,
    `Ultimi 7 giorni · ${usd(r.week)}`,
  );
  if (caps.chatUsd !== undefined)
    lines.push(`Limite per chat · ${usd(caps.chatUsd)}`);
  if (caps.dayUsd !== undefined)
    lines.push(`Limite giornaliero · ${usd(caps.dayUsd)}`);
  lines.push("<i>stima a prezzo di listino</i>");
  return lines.join("\n");
}

/** /sessions (F-26): HTML; the chat name is the link text, the details follow on a second line. */
export function sessionsText(
  sessions: Session[],
  groupChatId: number,
  ended: EndedChat[] = [],
  labelOf: (threadId: number | null) => string | undefined = () => undefined,
): string {
  const internal = String(groupChatId).replace(/^-100/, "");
  const row = (threadId: number | null, name: string, detail: string) =>
    `▸ <a href="${escapeHtml(`https://t.me/c/${internal}/${threadId}`)}">${escapeHtml(name)}</a>\n   ${detail}`;
  const live = sessions.map((s) => {
    const proj = basename(s.projectDir);
    return row(
      s.threadId,
      labelOf(s.threadId) ?? proj,
      `<code>${escapeHtml(proj)}</code> · ${hhmm(s.startedAt)} · attiva · ultima attività ${hhmm(s.lastActivity)}`,
    );
  });
  const done = ended.map((e) =>
    row(
      e.threadId,
      e.label ?? e.name,
      `<code>${escapeHtml(e.name)}</code> · ${hhmm(e.startedAt)} · ${e.how} ${hhmm(e.endedAt)} · ${usd(e.costUsd)}`,
    ),
  );
  const title = head(ICON.sessions, "Sessioni di oggi");
  if (live.length + done.length === 0)
    return card(ICON.sessions, "Sessioni di oggi", NO_CHATS_TEXT);
  const lines = [
    title,
    ...(live.length ? ["", "▌ <b>Attive</b>", ...live] : []),
    ...(done.length ? ["", "▌ <b>Finite</b>", ...done] : []),
  ];
  // Telegram's limit is 4096 (as costsText); html length over-counts the hrefs, so it is safe
  let used = 0;
  const kept: string[] = [];
  for (const l of lines) {
    used += l.length + 1;
    if (used > 3900) return [...kept, "…"].join("\n");
    kept.push(l);
  }
  return kept.join("\n");
}

const needsSpill = (line: string) =>
  line.length > MAX_CHARS || /[\r\n]/.test(line);

/**
 * D-279: writes the arguments of a long or multi-line slash command to a new file; returns the one line to
 * type and the file, or null (no arguments, or the line would still be too long: typeLine refuses as before).
 */
function spill(
  dir: string,
  line: string,
  now: number,
): { line: string; path: string } | null {
  const cmd = line.split(/\s/, 1)[0] as string;
  const args = line.slice(cmd.length).trim();
  // random part: two chats in one millisecond must never share (or overwrite) a file
  const path = join(dir, `${now}-${randomBytes(6).toString("hex")}-cmd.md`);
  const typed = `${cmd} (richiesta completa nel file ${path}: leggilo prima di iniziare)`;
  if (!args || typed.length > MAX_CHARS) return null;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(path, args, { mode: 0o600, flag: "wx" }); // wx: never follow or reuse an existing path
  return { line: typed, path };
}

export function createCommands(
  ctx: RouterCtx,
  d: {
    registry: Registry;
    terminal: TerminalDeps;
    helpText: string;
    forms?: Pick<ReturnType<typeof createForms>, "withdrawOpen" | "domande">;
    mute?: (s: Session) => boolean; // /mute: toggles, true = now muted
    ring: Pick<Ring, "phoneTyping">; // a line typed from the phone is not the owner at the PC (R-91)
    screen?: {
      post(s: Session, threadId: number | undefined): Promise<void>;
      picker(): Promise<void>;
    }; // /terminale
    pc?: { render(): Promise<{ html: string }> }; // /pc
    files?: { send(t: { session?: Session }, arg: string): Promise<void> }; // /file
    diff?: { send(t: { session: Session }): Promise<void> }; // /diff
    exportChat?: { send(t: { session: Session }): Promise<void> }; // /export
    desktop?: { screenshot(thread: number | undefined): Promise<void> }; // /schermo
    presence?: { stop(s: Session): void; isActive?(s: Session): boolean }; // /stop ends the typing indicator (no Stop hook fires on Esc)
    control?: Pick<ReturnType<typeof createControl>, "post">; // /modello /effort /compatta (R-80–R-84)
    quiet?: Pick<Quiet, "set" | "off" | "isOn" | "until">; // /silenzio (R-95, R-96)
    digest: Pick<Digest, "render">; // /riepilogo (R-101)
    costs?: {
      report(): CostsReport;
      caps: { chatUsd?: number; dayUsd?: number };
    }; // /costi (R-119)
    label?: (s: Session, label: string | undefined) => Promise<void>; // /nome: rename the topic, store the label
    labelOf?: (threadId: number | null) => string | undefined; // the label shown in /sessions
    ended?: () => EndedChat[]; // today's ended chats, newest first (R-109)
    restart?: { ask(): Promise<void> }; // /riavvia (R-111)
    inbox?: { ask(): Promise<void> }; // /inbox (R-114)
    resources?: { text(): Promise<string> }; // /risorse (R-57)
    now?: () => number;
    spillDir?: string; // long or multi-line slash commands: the arguments go to a file here
  },
) {
  /** `html`: the text is already HTML (every dynamic part escaped); sent with parse_mode HTML. */
  const reply = async (text: string, thread?: number, html = false) => {
    try {
      await ctx.queue.push(
        () =>
          ctx.api.sendMessage(ctx.groupChatId, text, {
            ...SILENT,
            ...(html ? { parse_mode: "HTML" } : {}),
            ...(thread !== undefined ? { message_thread_id: thread } : {}),
          }),
        { priority: true },
      );
    } catch (e) {
      log("commands.reply_error", errorFields(e));
    }
  };
  const resourcesWords = async (thread?: number) => {
    if (!d.resources) return reply(UNAVAILABLE_TEXT, thread, true);
    let text: string;
    let html = false;
    try {
      text = await d.resources.text();
    } catch (e) {
      log("commands.resources_error", codeFields(e));
      text = failed("/risorse");
      html = true;
    }
    await reply(text, thread, html);
  };
  // /silenzio: an argument acts at once; none shows the state and the buttons.
  const quietWords = async (arg: string, thread?: number) => {
    const q = d.quiet;
    if (!q) return void reply(UNAVAILABLE_TEXT, thread, true);
    const now = (d.now ?? Date.now)();
    if (arg) {
      const text = await applyQuiet(q, arg, now);
      return text === undefined ? undefined : void reply(text, thread, true);
    }
    const u = q.until();
    try {
      await ctx.queue.push(
        () =>
          ctx.api.sendMessage(
            ctx.groupChatId,
            u !== undefined && u > now ? quietOnText(u) : QUIET_ASK_TEXT,
            {
              ...SILENT,
              parse_mode: "HTML",
              reply_markup: buttonKit(ctx).keyboard(QUIET_BUTTONS),
              ...(thread !== undefined ? { message_thread_id: thread } : {}),
            },
          ),
        { priority: true },
      );
    } catch (e) {
      log("commands.reply_error", errorFields(e));
    }
  };
  // /riepilogo: silent, one message per 4096 characters, moves the baselines it covers.
  const digestWords = async (session: Session | undefined, thread?: number) => {
    const dg = d.digest.render(session ? { session } : "all");
    // Not awaited by the update handler; baselines move only once every part landed.
    void (async () => {
      try {
        for (const p of dg.parts)
          await ctx.queue.push(
            () =>
              ctx.api.sendMessage(ctx.groupChatId, p, {
                ...SILENT,
                parse_mode: "HTML",
                link_preview_options: { is_disabled: true },
                ...(thread !== undefined ? { message_thread_id: thread } : {}),
              }),
            { priority: true },
          );
        dg.commit();
      } catch (e) {
        log("commands.reply_error", errorFields(e));
      }
    })();
  };
  const sessionsAnswer = () =>
    sessionsText(
      d.registry
        .all()
        .filter((s) => s.threadId !== null && d.registry.isLive(s)),
      ctx.groupChatId,
      d.ended?.(),
      d.labelOf,
    );
  const labelWords = async (arg: string, s: Session, thread: number) => {
    if (!d.label) return void reply(UNAVAILABLE_TEXT, thread, true);
    if (arg.length > LABEL_MAX || LABEL_BAD.test(arg))
      return void reply(LABEL_INVALID_TEXT, thread);
    try {
      await d.label(s, arg || undefined);
      void reply(arg ? `✏️ nome: ${arg}` : "nome rimosso", thread);
    } catch (e) {
      log("commands.label_error", codeFields(e));
      if (e instanceof TopicGoneError)
        void reply(
          notice(ICON.warn, "/nome", "topic non trovato, riprova"),
          thread,
          true,
        );
      else void reply(failed("/nome"), thread, true);
    }
  };
  const costsAnswer = () =>
    d.costs ? costsText(d.costs.report(), d.costs.caps) : UNAVAILABLE_TEXT;
  const react = async (msgId: number) => {
    try {
      await ctx.queue.push(
        () =>
          ctx.api.setMessageReaction(ctx.groupChatId, msgId, [
            { type: "emoji", emoji: "✍" },
          ]),
        { priority: true },
      );
    } catch (e) {
      log("commands.react_error", errorFields(e));
    }
  };
  // Fire and forget: a backlog in the paced queue must not hold the topic chain (a /stop right after).
  // msgId undefined (a button tap): no reaction, the message is the bot's own.
  const done = (
    r: TypeResult,
    s: Session,
    msgId: number | undefined,
    thread: number,
  ) => {
    if (r.ok) d.registry.touch(s.claudePid);
    if (!r.ok) void reply(refusalText(r), thread);
    else if (msgId !== undefined) void react(msgId);
  };

  const { keyboard } = buttonKit(ctx);
  const pcPost = async (thread: number | undefined) => {
    const v = await (d.pc as NonNullable<typeof d.pc>).render();
    await ctx.queue.push(() =>
      ctx.api.sendMessage(ctx.groupChatId, v.html, {
        ...SILENT,
        parse_mode: "HTML",
        reply_markup: pcKeyboard(keyboard),
        ...(thread !== undefined ? { message_thread_id: thread } : {}),
      }),
    );
  };
  /** /pc, /file, /schermo: never awaited by the update handler (a slow reader must not hold the next update). */
  const pcWords = (
    c: Extract<Command, { kind: "pc" | "file" | "screen" }>,
    session: Session | undefined,
    thread: number | undefined,
  ): void => {
    const dep =
      c.kind === "pc" ? d.pc : c.kind === "file" ? d.files : d.desktop;
    if (!dep) return void reply(UNAVAILABLE_TEXT, thread, true);
    const work =
      c.kind === "pc"
        ? pcPost(thread)
        : c.kind === "file"
          ? (d.files as NonNullable<typeof d.files>).send(
              session ? { session } : {},
              c.arg,
            )
          : (d.desktop as NonNullable<typeof d.desktop>).screenshot(thread);
    work.catch((e) => {
      log("commands.pc_error", codeFields(e));
      void reply(
        failed(`/${c.kind === "screen" ? "schermo" : c.kind}`),
        thread,
        true,
      );
    });
  };

  // R-90: Escape only when a turn is running or a dialog is visible; one answer per chat per 2 s.
  const lastStop = new WeakMap<Session, number>(); // when an Escape last went out
  const stopping = new WeakMap<Session, Promise<boolean>>(); // a stop in flight: true = it sent the Escape
  // true: an Escape went out (or was debounced) for this stop
  const doStop = async (s: Session, thread: number): Promise<boolean> => {
    let running = d.presence?.isActive?.(s) ?? false;
    d.presence?.stop(s); // ends the typing indicator and the mirror turn; also reconciles a stale «working» state
    if (!running) {
      const r = await captureScreen(s, d.terminal);
      if (!r.ok) return (void reply(refusalText(r), thread), false);
      running = paneRunning(r.text);
    }
    if (!running)
      return (void reply(NOTHING_RUNNING_TEXT, thread, true), false);
    const r = await sendEscape(s, d.terminal);
    if (!r.ok) return (void reply(refusalText(r), thread), false);
    lastStop.set(s, (d.now ?? Date.now)());
    if (!r.skipped) void reply(STOPPED_TEXT, thread, true);
    return true;
  };
  const stopChat = async (s: Session, thread: number): Promise<void> => {
    // «già inviato» only once an Escape really went out: a tap during the first stop waits for its outcome
    for (;;) {
      const inflight = stopping.get(s);
      if (inflight) {
        if (await inflight) return void reply(ALREADY_SENT_TEXT, thread, true);
        continue; // the first stop sent nothing: this tap tries on its own
      }
      if ((d.now ?? Date.now)() - (lastStop.get(s) ?? -Infinity) < 2000)
        return void reply(ALREADY_SENT_TEXT, thread, true);
      const p = doStop(s, thread);
      stopping.set(s, p);
      try {
        await p;
      } finally {
        stopping.delete(s);
      }
      return;
    }
  };

  return {
    reply,
    /** The «⏹ stop» buttons (R-61, R-71): the /stop path. */
    stop: stopChat,
    /** General topic: `/help` always answers. False when the text is not ours. */
    async general(c: Command): Promise<boolean> {
      if (c.kind === "help") {
        await reply(d.helpText, undefined, true);
        return true;
      }
      if (c.kind === "sessions") {
        await reply(sessionsAnswer(), undefined, true);
        return true;
      }
      if (c.kind === "quiet") {
        await quietWords(c.arg);
        return true;
      }
      if (c.kind === "digest") {
        await digestWords(undefined);
        return true;
      }
      if (c.kind === "costs") {
        await reply(costsAnswer(), undefined, true);
        return true;
      }
      if (c.kind === "inbox") {
        await (d.inbox
          ? d.inbox.ask()
          : reply(UNAVAILABLE_TEXT, undefined, true));
        return true;
      }
      if (c.kind === "resources") {
        await resourcesWords(undefined);
        return true;
      }
      if (c.kind === "restart") {
        await (d.restart
          ? d.restart.ask()
          : reply(UNAVAILABLE_TEXT, undefined, true));
        return true;
      }
      if (c.kind === "terminal") {
        await d.screen?.picker();
        return true;
      }
      if (c.kind === "screen" || c.kind === "pc" || c.kind === "file") {
        pcWords(c, undefined, undefined);
        return true;
      }
      if (
        c.kind === "label" ||
        c.kind === "model" ||
        c.kind === "effort" ||
        c.kind === "compact" ||
        c.kind === "diff" ||
        c.kind === "export"
      ) {
        await reply(TOPIC_ONLY_TEXT, undefined, true);
        return true;
      }
      return false;
    },
    /** A chat's topic, for a non-channel command (runs inside the topic chain). */
    async topic(
      c: Exclude<Command, { kind: "channel" }>,
      s: Session,
      msgId: number,
      thread: number,
      from?: From,
    ): Promise<void> {
      switch (c.kind) {
        case "cancel":
          if (!d.forms?.withdrawOpen(s, { mid: msgId, from }, c.reason))
            void reply("nessun modulo aperto", thread);
          return;
        case "questions": {
          const r = await d.forms?.domande(s);
          if (r === "multi")
            return void reply(
              notice(
                ICON.warn,
                "/domande",
                "più domande insieme: rispondi nel terminale",
              ),
              thread,
              true,
            );
          if (r === "busy")
            return void reply("invio in corso, riprova tra poco", thread);
          if (!r) void reply("nessuna domanda aperta", thread);
          return;
        }
        case "type": {
          let sp: { line: string; path: string } | null = null;
          if (d.spillDir && !c.raw && needsSpill(c.text)) {
            try {
              sp = spill(d.spillDir, c.text, (d.now ?? Date.now)());
            } catch (e) {
              log("commands.spill_error", codeFields(e));
              return void reply(failed("Messaggio"), thread, true);
            }
          }
          d.ring.phoneTyping(s, true); // before typing: the hook's prompt record can beat the result
          const r = await typeLine(s, sp?.line ?? c.text, d.terminal);
          if (!r.ok) d.ring.phoneTyping(s, false);
          // nothing reached the input box: the file would only be an orphan copy of the text
          if (sp && !r.ok && !r.leftInInput)
            try {
              unlinkSync(sp.path);
            } catch (e) {
              log("commands.spill_error", codeFields(e));
            }
          return done(r, s, msgId, thread);
        }
        case "stop":
          return stopChat(s, thread);
        case "model":
        case "effort":
        case "compact":
          return d.control
            ? d.control.post(c, s, thread)
            : void reply(UNAVAILABLE_TEXT, thread, true);
        case "mute":
          return void reply(
            d.mute?.(s) ? "🔕 silenziato" : "🔔 suoni attivi",
            thread,
          );
        case "quiet":
          return quietWords(c.arg, thread);
        case "digest":
          return digestWords(s, thread);
        case "label":
          return labelWords(c.arg, s, thread);
        case "costs":
          return void reply(costsAnswer(), thread, true);
        case "restart":
          return void reply(RESTART_TOPIC_TEXT, thread, true);
        case "inbox":
          return void reply(INBOX_TOPIC_TEXT, thread, true);
        case "resources":
          return void resourcesWords(thread);
        case "terminal":
          return void d.screen?.post(s, thread);
        case "screen":
        case "pc":
        case "file":
          return pcWords(c, s, thread);
        case "diff":
          return d.diff
            ? void d.diff.send({ session: s }).catch((e) => {
                log("commands.diff_error", codeFields(e));
                void reply(failed("/diff"), thread, true);
              })
            : void reply(UNAVAILABLE_TEXT, thread, true);
        case "export":
          return d.exportChat
            ? void d.exportChat.send({ session: s }).catch((e) => {
                log("commands.export_error", codeFields(e));
                void reply(failed("/export"), thread, true);
              })
            : void reply(UNAVAILABLE_TEXT, thread, true);
        case "help":
          return void reply(d.helpText, thread, true);
        case "sessions":
          return void reply(sessionsAnswer(), thread, true);
        case "reject_multiline":
          return void reply(MULTILINE_TEXT, thread);
        case "raw_disabled":
          return void reply(RAW_DISABLED_TEXT, thread, true);
        default: {
          const never: never = c;
          return never;
        }
      }
    },
  };
}
