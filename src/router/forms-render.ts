import { cut, escapeHtml, visibleLength } from "../shared/text.ts";
import type { buttonKit } from "./buttons.ts";
import type { Form, Q } from "./forms-native.ts";

type Keyboard = ReturnType<typeof buttonKit>["keyboard"];
const INLINE_MAX = 30; // option text goes inside the button when every option of the question is this short
const TG_TEXT_MAX = 4096; // Telegram: characters of a message after entity parsing
export const letter = (i: number) => String.fromCharCode(97 + i);

// Rendering of one question message: text and buttons. Every user-supplied string is escaped here, never built into HTML raw.
export function open_(f: Form) {
  return f.qs.flatMap((q, i) => (q.answer === undefined ? [i] : []));
}

// Every user-supplied string is escaped here, never built into HTML raw. One message per question.
function inline(q: Q) {
  return q.def.options.every((o) => o.length <= INLINE_MAX);
}

// The answer is cut to what fits one Telegram message with its header and question.
function answered(tag: string, ask: string, shown: string) {
  const head = `✅ ${tag} · risposta\n${ask}\n▸ `;
  const room = Math.max(20, TG_TEXT_MAX - visibleLength(head));
  return `${head}${escapeHtml(cut(shown, room, "…"))}`;
}

// The last open question carries «Ritira tutto».
export function lastOpen(f: Form) {
  return open_(f).at(-1) ?? -1;
}

export function renderQ(f: Form, qi: number, why?: string) {
  const q = f.qs[qi] as Q;
  const tag = `<b>Domanda ${qi + 1}/${f.qs.length}</b>`;
  const nat = f.toolUseId !== undefined;
  const ask = escapeHtml(nat ? cut(q.def.question, 1000, "…") : q.def.question);
  if (q.answer !== undefined) {
    const shown = q.shown ?? "";
    return q.gone
      ? `✖ ${tag} · ${escapeHtml(shown.replace(/^✖ /, ""))}\n${ask}`
      : answered(tag, ask, shown) +
          (f.sent ? "\n<i>→ inviato al terminale</i>" : "");
  }
  const lines = [
    `${why === undefined ? "❓" : "✖"} ${tag}${q.def.header ? ` · ${escapeHtml(nat ? cut(q.def.header, 100, "…") : q.def.header)}` : ""}${q.def.multiSelect ? " · una o più risposte" : ""}`,
    ask,
  ];
  // the options are listed when the buttons are letters, or when descriptions go under them (native dialogs)
  if (!inline(q) || q.def.descriptions?.some((x) => x))
    lines.push(
      ...q.def.options.flatMap((o, j) => {
        const desc = q.def.descriptions?.[j];
        return [
          `${letter(j)}) ${escapeHtml(nat ? cut(o, 120, "…") : o)}`,
          ...(desc ? [`   <i>${escapeHtml(cut(desc, 200, "…"))}</i>`] : []),
        ];
      }),
    );
  if (q.hint) lines.push("<i>ritocca ✏️ per rispondere</i>");
  if (why !== undefined) lines.push(`→ ${escapeHtml(why)}`);
  return lines.join("\n");
}

export function markupQ(keyboard: Keyboard, f: Form, qi: number) {
  const q = f.qs[qi] as Q;
  const rows: [string, string, ("danger" | "success")?][][] = [];
  const cb = (i: number) => `f:${f.id}:${qi}:${i}`;
  if (inline(q))
    for (const [i, o] of q.def.options.entries())
      rows.push([
        [
          `${q.def.multiSelect ? (q.chosen.has(i) ? "☑ " : "☐ ") : ""}${letter(i)}) ${o}${!q.def.multiSelect && q.chosen.has(i) ? " ✓" : ""}`,
          cb(i),
        ],
      ]);
  else {
    const cells = q.def.options.map((_, i): [string, string] => [
      `${letter(i)}${q.chosen.has(i) ? " ✓" : ""}`,
      cb(i),
    ]);
    rows.push(cells); // at most 8 letters: one row
  }
  rows.push([
    ["✏️ Altro", `f:${f.id}:${qi}:x`],
    ["✖ Ritira", `f:${f.id}:${qi}:d`],
  ]);
  if (q.def.multiSelect)
    rows.push([["✅ Conferma", `f:${f.id}:${qi}:c`, "success"]]);
  if (qi === lastOpen(f))
    rows.push([["✖ Ritira tutto", `f:${f.id}:w`, "danger"]]);
  return keyboard(rows);
}
