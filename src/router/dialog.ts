// Strict parser of Claude Code's AskUserQuestion dialog (Phase 35.1, layout of Claude Code 2.1.347).
// Pure: no I/O, no logging. Anything that does not match the observed layout returns null.

export type DialogRow = {
  n: number | null; // the row's digit; null for `Next`
  label: string;
  description?: string;
  kind: "option" | "other" | "next" | "submit" | "cancel";
  placeholder?: true; // the free-text row still shows its placeholder (not yet typed into)
  checked?: boolean; // multi-select only
  chosen?: boolean; // single-select: the option picked earlier (trailing ` ✔`, stripped from the label)
};
export type DialogTab = { header: string; done: boolean };
export type Dialog =
  | {
      screen: "question";
      tabs: DialogTab[];
      active: number;
      question: string;
      multi: boolean;
      rows: DialogRow[];
      cursor: number;
      editing: boolean;
      footer: string;
    }
  | {
      screen: "review";
      tabs: DialogTab[];
      answers: { header: string; answer: string }[];
      rows: DialogRow[];
      cursor: number;
      footer: string;
    };

const NAV = "↑/↓ to navigate · ";
const SW = "←/→ to switch · ";
const END = " · esc to cancel";
const FOOTERS = new Set(
  [
    `${NAV}enter to select`,
    `${NAV}${SW}enter to select`,
    `${NAV}${SW}space to toggle`,
    `${NAV}space to toggle`, // one-question multi-select
    `${NAV}← to go back · enter to select`, // review with unanswered questions
    `${NAV}enter to confirm`,
    "enter to submit · ctrl+g to edit in VS Code",
    "enter to confirm · ctrl+g to edit in VS Code",
    `${NAV}enter to submit · ctrl+g to edit in VS Code`,
    `${NAV}enter to confirm · ctrl+g to edit in VS Code`,
  ].map((f) => f + END),
);

const ROW = /^ {2}(❯ | {2})(\d+)\. (.*)$/;
const NEXT = /^ {2}(❯ | {2}) {3}(Next|Submit)$/;
const CONT = /^ {7,}(\S.*)$/;
const ANSWER = /^ {2}([^:]+):\s+(\S.*)$/;

function parseTabs(line: string): DialogTab[] | null {
  const single = /^ {2}Ask · (\S.*)$/.exec(line);
  if (single) return [{ header: single[1] as string, done: false }];
  const multi = /^ {2}Ask {2}(\S.*)$/.exec(line);
  if (!multi) return null;
  const tabs: DialogTab[] = [];
  for (const t of (multi[1] as string).split(/ {3,}/)) {
    const m = /^(\S.*?)( ✔)?$/.exec(t);
    if (!m) return null;
    tabs.push({ header: m[1] as string, done: m[2] !== undefined });
  }
  return tabs.length >= 2 && tabs[tabs.length - 1]?.header === "Submit"
    ? tabs
    : null;
}

export function parseDialog(pane: string): Dialog | null {
  // `capture-pane -J` keeps trailing spaces
  const lines = pane.split("\n").map((l) => l.trimEnd());
  // trailing blanks and the prompt box's top rule (maybe `──── name ─`), in any order: CC 2.1.352 pads a shorter question with blanks above the rule
  while (
    lines.length > 0 &&
    /^(?:─{3,}(?: [^─]+ ─+)?)?$/.test(lines[lines.length - 1] as string)
  )
    lines.pop();
  let top = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^ {2}Ask( · | {2})\S/.test(lines[i] as string)) {
      top = i;
      break;
    }
  }
  // the dialog sits under a full-width rule; a pane cut above it is not parsed
  if (top < 1 || !/^─+$/.test(lines[top - 1] as string)) return null;
  const tabs = parseTabs(lines[top] as string);
  if (!tabs) return null;
  const footerLine = lines[lines.length - 1] as string;
  const footer = /^ {2}(\S.*)$/.exec(footerLine)?.[1];
  if (!footer || !FOOTERS.has(footer) || lines.length - 1 < top + 3)
    return null;
  if (
    (lines[top + 1] as string) !== "" ||
    (lines[lines.length - 2] as string) !== ""
  )
    return null;
  const body = lines.slice(top + 2, lines.length - 2);

  const pre: string[] = [];
  const rows: DialogRow[] = [];
  let cursor = -1;
  let multi: boolean | null = null;
  let sawBlank = false;
  for (let i = 0; i < body.length; i++) {
    const line = body[i] as string;
    if (line === "") {
      if (rows.length === 0 && pre.length > 0)
        sawBlank = true; // review: blank between answers and rows
      else return null;
      continue;
    }
    const row = ROW.exec(line);
    const last = i === body.length - 1;
    if (row || (last && rows.length > 0 && NEXT.test(line))) {
      const slot = row ? (row[1] as string) : (NEXT.exec(line)?.[1] as string);
      if (slot === "❯ ") {
        if (cursor >= 0) return null;
        cursor = rows.length;
      }
      if (!row) {
        const label = NEXT.exec(line)?.[2] as string;
        rows.push({
          n: null,
          label,
          kind: label === "Next" ? "next" : "submit",
        });
        continue;
      }
      let label = row[3] as string;
      const n = Number(row[2]);
      if (n !== rows.length + 1) return null;
      const box = /^\[([ ✔])\] (.*)$/.exec(label);
      if (box) label = box[2] as string;
      const chosen = !box && label.endsWith(" ✔");
      if (chosen) label = label.slice(0, -2);
      if (multi !== null && multi !== !!box) return null;
      multi = !!box;
      rows.push({
        n,
        label,
        kind: "option",
        ...(box ? { checked: box[1] === "✔" } : {}),
        ...(chosen ? { chosen: true } : {}),
      });
      continue;
    }
    const cont = CONT.exec(line);
    if (cont && rows.length > 0) {
      // shortcut: a wrapped label cannot be told from a description in plain text; both land in description
      const r = rows[rows.length - 1] as DialogRow;
      if (r.n === null) return null;
      r.description = r.description
        ? `${r.description} ${cont[1]}`
        : (cont[1] as string);
      continue;
    }
    if (rows.length > 0 || sawBlank) return null;
    pre.push(line);
  }
  if (cursor < 0 || rows.length === 0) return null;

  const labels = rows.map((r) => r.label).join("|");
  if (labels === "Submit answers|Cancel" && multi === false) {
    // review: answer lines (with indented continuations), then the two rows
    const answers: { header: string; answer: string }[] = [];
    for (const l of pre) {
      const a = ANSWER.exec(l);
      if (a)
        answers.push({
          header: (a[1] as string).trim(),
          answer: a[2] as string,
        });
      else if (/^ {4,}\S/.test(l) && answers.length > 0) {
        (answers[answers.length - 1] as { answer: string }).answer +=
          ` ${l.trim()}`;
      } else return null;
    }
    if (answers.length === 0 || !sawBlank || rows.some((r) => r.description))
      return null;
    (rows[0] as DialogRow).kind = "submit";
    (rows[1] as DialogRow).kind = "cancel";
    return { screen: "review", tabs, answers, rows, cursor, footer };
  }

  if (sawBlank || pre.length === 0 || pre.some((l) => !/^ {2}\S/.test(l)))
    return null;
  const isMulti = multi === true;
  const end = rows[rows.length - 1];
  const lastNext = end?.n === null;
  if (isMulti !== lastNext) return null; // multi-select always ends with Next or Submit, single never has it
  // `Submit` ends a one-question dialog, `Next` leads to the other tabs
  if (lastNext && (end?.kind === "next") !== tabs.length > 1) return null;
  const numbered = rows.filter((r) => r.n !== null);
  if (numbered.length < 2) return null;
  const other = numbered[numbered.length - 1] as DialogRow;
  other.kind = "other";
  if (other.label === "Type something else" && !other.description)
    other.placeholder = true;
  // the active tab is not in plain text (it is only colored): first undone tab, or the first one while
  // a multi-select is on screen; the press layer compares the question text with the form anyway
  const firstUndone = tabs.findIndex((t) => !t.done);
  const active = tabs.length === 1 || isMulti ? 0 : Math.max(0, firstUndone);
  return {
    screen: "question",
    tabs,
    active,
    // some draws prefix the question lines with a `│ ` gutter
    question: pre.map((l) => l.trim().replace(/^│ /, "")).join(" "),
    multi: isMulti,
    rows,
    cursor,
    editing: footer.includes("ctrl+g to edit"),
    footer,
  };
}
