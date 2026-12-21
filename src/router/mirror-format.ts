import type { InlineKeyboardButton } from "grammy/types";
import { visibleLength } from "../shared/text.ts";

// Pure helpers of the mirror: packing finals into messages (R-65) and copy/quick buttons (R-61, R-64).
export type Part = { html: string; plain: string };

export const HTML_LIMIT = 4096;
export const PLAIN_LIMIT = 4000;
const EXPAND_CHARS = 800; // R-65: a message with more visible characters is collapsed
export const MAX_MESSAGES = 3; // R-65: a final needing more goes out as a document
const MAX_COPY = 3;
const COPY_LEN = 256; // Telegram's copy_text limit

// R-65: pack the hook's chunks (split on line boundaries, HTML closed per chunk) into messages of at most
// 4096 visible characters; then collapse long blocks one by one (D-287). Plain chunks stay as they are.
export function toMessages(parts: Part[]): Part[] {
  if (parts.some((p) => p.html === "")) return parts;
  const out: Part[] = [];
  for (const p of parts) {
    const cur = out[out.length - 1];
    if (
      cur &&
      visibleLength(cur.html) + 1 + visibleLength(p.html) <= HTML_LIMIT &&
      cur.plain.length + 1 + p.plain.length <= PLAIN_LIMIT
    )
      out[out.length - 1] = {
        html: `${cur.html}\n${p.html}`,
        plain: `${cur.plain}\n${p.plain}`,
      };
    else out.push(p);
  }
  return out.map((p) => ({ ...p, html: collapseBlocks(p.html) }));
}

// D-287: only a long prose paragraph (or a long plain quote) becomes `<blockquote expandable>`; headings, lists,
// table blocks and short text stay visible. A <pre> is never collapsed: the Bot API says "blockquote and
// expandable_blockquote entities can't be nested" and "bold, italic, underline, strikethrough, and spoiler
// entities can contain and can be part of any other entities, except pre and code. ... All other entities can't
// contain each other" (core.telegram.org/bots/api#formatting-options), so pre inside a blockquote is not allowed.
const ATOM = /(<pre[\s>][\s\S]*?<\/pre>|<blockquote>[\s\S]*?<\/blockquote>)/;
const LIST_OR_INDENT = /^(\s|[•◦‣☐☑]|\d+[.)]\s)/;
const expandable = (html: string) =>
  visibleLength(html) > EXPAND_CHARS
    ? `<blockquote expandable>${html.replace(/^<blockquote>([\s\S]*)<\/blockquote>$/, "$1")}</blockquote>`
    : html;

function collapseProse(block: string): string {
  const lead = /^\n*/.exec(block)?.[0] ?? ""; // a part boundary leaves a leading newline
  const lines = block.slice(lead.length).split("\n");
  let i = 0;
  while (i < lines.length - 1 && /^[▌▸]/.test(lines[i] ?? "")) i++; // heading lines stay visible
  const rest = lines.slice(i).join("\n");
  if (rest === "" || LIST_OR_INDENT.test(rest) || /^[▌▸]/.test(rest))
    return block;
  return lead + [...lines.slice(0, i), expandable(rest)].join("\n");
}

export function collapseBlocks(html: string): string {
  return html
    .split(ATOM)
    .map((seg, i) => {
      if (i % 2 === 1)
        return seg.startsWith("<blockquote>") && !seg.includes("<pre")
          ? expandable(seg)
          : seg;
      return seg
        .split(/(\n\n+)/)
        .map((b, j) => (j % 2 === 1 || b.trim() === "" ? b : collapseProse(b)))
        .join("");
    })
    .join("");
}

// R-64: a command is one line starting with a common command word or ./ ; keep this list small.
const COMMAND =
  /^(\.\/\S|(git|gh|bun|bunx|npm|npx|pnpm|yarn|node|deno|python3?|pip3?|cargo|go|make|docker|systemctl|sudo|curl|tmux|ctg|claude)\s+\S)/;
const PLAIN_COPY = [
  /https?:\/\/[^\s<>"'`)\]]+/g, // links
  /(?<![\w:/.`=?]|(?:GET|POST|PUT|PATCH|DELETE)\s)\/[\w.-]+(?:\/[\w.-]+)+/g, // absolute paths, 2+ segments
];
const FENCED = /```[^\n]*\n([\s\S]*?)```/g;
const INLINE = /`([^`\n]+)`/g;
const CODE_PATH = /^\/[\w.-]+(?:\/[\w.-]+)+$/; // an absolute path in a code span

// Up to 3 distinct copyable strings from the final's text: prose links and paths first, then code, each in order of appearance.
function copyCandidates(text: string): string[] {
  const prose: [number, string][] = [];
  const bare = text.replace(FENCED, " ").replace(INLINE, " ");
  for (const re of PLAIN_COPY)
    for (const m of bare.matchAll(re))
      prose.push([m.index ?? 0, m[0].replace(/[.,;:!?*_]+$/, "")]);
  const code: [number, string][] = [];
  for (const re of [FENCED, INLINE])
    for (const m of text.matchAll(re)) {
      const t = (m[1] ?? "").trim();
      if (!t.includes("\n") && (COMMAND.test(t) || CODE_PATH.test(t)))
        code.push([m.index ?? 0, t]);
    }
  const out: string[] = [];
  for (const [, t] of [
    ...prose.sort((x, y) => x[0] - y[0]),
    ...code.sort((x, y) => x[0] - y[0]),
  ])
    if (t !== "" && t.length <= COPY_LEN && !out.includes(t)) out.push(t);
  return out.slice(0, MAX_COPY);
}

const COPY_LABEL = (t: string) =>
  /^https?:\/\//.test(t) ? "link" : t.startsWith("/") ? "percorso" : "comando";
export const copyRows = (text: string): InlineKeyboardButton[][] =>
  copyCandidates(text).map((t) => [
    { text: `📋 Copia: ${COPY_LABEL(t)}`, copy_text: { text: t } },
  ]);
// D-286: finals carry no «continua» / «⏹ stop» row any more (k:c / k:s handlers stay for old messages);
// «📄 diff» (k:d) closes the keyboard of a final whose turn edited files.
export const diffButton: InlineKeyboardButton = {
  text: "📄 diff",
  callback_data: "k:d",
};
export const finalRows = (
  copy: InlineKeyboardButton[][],
  edited?: boolean,
): InlineKeyboardButton[][] => [...copy, ...(edited ? [[diffButton]] : [])];
