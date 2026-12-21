import { escapeHtml } from "../shared/text.ts";

/** The one fixed emoji per message type («Etichette» look, D-290). */
export const ICON = {
  ok: "✅",
  error: "❌",
  warn: "⚠️",
  limit: "🛑",
  help: "📖",
  sessions: "🗂",
  costs: "💰",
  pc: "🖥",
  stats: "📊",
  diff: "📄",
  screen: "🖼",
  quiet: "🔕",
  restart: "🔄",
  inbox: "📥",
  info: "ℹ️",
} as const;

/** `📖 <b>Title</b> · sub`: title and sub are plain text, escaped here. */
export function head(icon: string, title: string, sub?: string): string {
  return `${icon} <b>${escapeHtml(title)}</b>${sub ? ` · ${escapeHtml(sub)}` : ""}`;
}

/** head + body; `body` is HTML the caller already escaped. */
export function card(
  icon: string,
  title: string,
  body?: string,
  sub?: string,
): string {
  return head(icon, title, sub) + (body ? `\n${body}` : "");
}

/** A failure or notice with a subject: `⚠️ <b>/risorse</b>: non riuscito`. */
export function notice(icon: string, subject: string, text: string): string {
  return `${icon} <b>${escapeHtml(subject)}</b>: ${escapeHtml(text)}`;
}

/** The visible text of a message built here (tags dropped, entities decoded): the outbox's plain fallback. */
export const plain = (html: string): string =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** Local `HH:MM` of a timestamp (the time in a message title). */
export const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
