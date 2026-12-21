/** Cut to at most `max` UTF-16 units, suffix included, never splitting a surrogate pair. */
export function cut(s: string, max: number, suffix = ""): string {
  if (s.length <= max) return s;
  let end = Math.max(0, max - suffix.length);
  const c = s.charCodeAt(end - 1);
  if (end > 0 && c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end) + suffix;
}

/** Escape for Telegram `parse_mode: "HTML"` (only `&`, `<`, `>` are special). */
export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const ENT: Record<string, string> = { lt: "<", gt: ">", quot: '"', amp: "&" };
/** Telegram counts a message after entity parsing: strip the tags, unescape the entities. */
export const visibleLength = (html: string) =>
  html
    .replace(/<[^>]*>/g, "")
    .replace(/&(lt|gt|quot|amp);/g, (_, e) => ENT[e] ?? "").length;
