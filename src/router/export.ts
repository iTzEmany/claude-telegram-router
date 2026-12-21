import type { Dirent } from "node:fs";
import { type FileHandle, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { InputFile } from "grammy";
import { openRegular } from "../shared/open-regular.ts";
import { UPLOAD_MAX_BYTES } from "../shared/protocol.ts";
import { cut } from "../shared/text.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { codeFields, log } from "./log.ts";
import { ICON, notice } from "./look.ts";
import { SESSION_UUID, type Session } from "./registry.ts";

export const UNAVAILABLE_TEXT = "trascrizione non disponibile";
export const EMPTY_TEXT = "trascrizione vuota";
export const BUSY_TEXT = "già in corso";
const TRUNCATED = "\n\n… troncata (limite 50 MB)\n";

type Entry = Record<string, unknown>;
const blocks = (e: Entry): Entry[] => {
  const m = e.message as Entry | undefined;
  const c = m && typeof m === "object" ? m.content : undefined;
  return Array.isArray(c)
    ? c.filter((b): b is Entry => !!b && typeof b === "object")
    : [];
};
// Text the harness writes as a user entry, not typed by the owner: the mirror's HARNESS_PROMPT (hooks/telegram-mirror.py)
// minus `<channel`, plus typed `!cmd` (`<bash-input>`: commands often hold secrets), command output and the interrupt notice.
const NOT_TYPED =
  /^\s*(?:<(?:agent-message|task-notification|system-reminder|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr|local-command-caveat|bash-input)[\s>]|Another Claude session sent a message:|\[Request interrupted by user)/;
// A typed `/x args` is stored as <command-name>/-message/-args wrappers: exported as `/x args`.
const COMMAND = /^\s*<command-(?:name|message|args)>/;
/** Text of the first `<tag>…</tag>` (indexOf, not a lazy regex: unclosed tags in a hostile prompt would be quadratic). */
const tagText = (t: string, tag: string) => {
  const i = t.indexOf(`<${tag}>`);
  const j = i < 0 ? -1 : t.indexOf(`</${tag}>`, i);
  return j < 0 ? undefined : t.slice(i + tag.length + 2, j).trim();
};
// The phone prompt's wrapper carries chat and user ids: every tag goes, the text stays.
const CHANNEL_ATTRS = String.raw`(?:\s+[\w-]+="[^"]*")*`; // quoted values may hold `>`
const CHANNEL_TAG = new RegExp(`<channel${CHANNEL_ATTRS}\\s*>|</channel>`, "g");
// The router's own status notices (connected) arrive as channel rows: not the owner's words.
const NOTICE = new RegExp(`<channel${CHANNEL_ATTRS}\\s+router_notice=`);
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** A real prompt's text (hooks/transcript.py `is_prompt`, stricter), commands as `/name args`, `<channel>` tags removed; null otherwise. */
export function promptText(e: Entry): string | null {
  const o = e.origin as Entry | undefined;
  const kind = o && typeof o === "object" ? o.kind : undefined;
  // meta rows only from the phone; other rows only human (task-notification, peer, plugin... are injected)
  if (e.isMeta ? kind !== "channel" : kind !== undefined && kind !== "human")
    return null;
  const m = e.message as Entry | undefined;
  const c = m && typeof m === "object" ? m.content : undefined;
  const texts =
    typeof c === "string"
      ? [c]
      : blocks(e) // tool_result-only entries give none
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text as string);
  const s = texts
    .map((t) => {
      if (NOT_TYPED.test(t) || NOTICE.test(t)) return "";
      if (!COMMAND.test(t)) return t.replace(CHANNEL_TAG, "").trim();
      const name = tagText(t, "command-name"); // wrappers without a name are plumbing
      return name ? `${name} ${tagText(t, "command-args") ?? ""}`.trim() : "";
    })
    .filter(Boolean)
    .join("\n\n");
  return s || null;
}

/** Claude's text blocks and one `🔧 <name>` line per tool call; thinking dropped. */
function assistantText(e: Entry): string {
  const m = e.message as Entry | undefined;
  if (e.isApiErrorMessage || m?.model === "<synthetic>") return "";
  const out: string[] = [];
  for (const b of blocks(e)) {
    if (b.type === "text" && typeof b.text === "string" && b.text.trim())
      out.push(b.text.trim());
    else if (b.type === "tool_use" && typeof b.name === "string")
      out.push(`🔧 ${cut(b.name.replace(CONTROL, " "), 100)}`);
  }
  return out.join("\n\n");
}

const pad = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** `<root>/<dir>/<sid>.jsonl` opened without following links, or null. */
async function openTranscript(
  root: string,
  sid: string,
): Promise<FileHandle | null> {
  if (!SESSION_UUID.test(sid)) return null; // before any fs call: the id becomes a file name
  let dirs: Dirent[];
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const de of dirs) {
    if (!de.isDirectory()) continue;
    const p = join(root, de.name, `${sid}.jsonl`);
    try {
      return await openRegular(p, { maxBytes: Number.MAX_SAFE_INTEGER });
    } catch {} // any refusal: next candidate
  }
  return null;
}

/** Lines split on 0x0A only (readLines() also splits on U+2028/U+2029), each decoded as UTF-8; never the whole file. */
async function* lines(fh: FileHandle): AsyncGenerator<string> {
  const buf = Buffer.alloc(1 << 16);
  let pending: Buffer[] = [];
  for (;;) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, null);
    if (!bytesRead) break;
    let chunk = buf.subarray(0, bytesRead);
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10)) {
      pending.push(chunk.subarray(0, i));
      yield Buffer.concat(pending).toString("utf8"); // copies before buf is reused
      pending = [];
      chunk = chunk.subarray(i + 1);
    }
    if (chunk.length) pending.push(Buffer.from(chunk)); // copy: buf is reused by the next read
  }
  if (pending.length) yield Buffer.concat(pending).toString("utf8");
}

/**
 * The filtered Markdown of a transcript: `sections` = number of `##` headings. Over `maxBytes` the output keeps the whole
 * messages that fit with the truncation line (shortcut: a single message bigger than the cap is dropped, not cut).
 */
export async function renderTranscript(
  fh: FileHandle,
  header: string,
  maxBytes: number,
): Promise<{ md: string; sections: number }> {
  const parts = [header];
  let size = Buffer.byteLength(header);
  const room = maxBytes - Buffer.byteLength(TRUNCATED);
  let keep = { parts: 1, sections: 0 }; // last state that still leaves room for the truncation line
  let last: "u" | "a" | null = null;
  let sections = 0;
  let over = false;
  for await (const line of lines(fh)) {
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const x = e as Entry;
    if (x.isSidechain || x.isCompactSummary) continue;
    let t: string | null = null;
    let heading = "";
    if (x.type === "user") {
      t = promptText(x);
      if (!t) continue; // tool results keep Claude's section open
      heading = "\n## 👤 Tu\n";
      last = "u";
    } else if (x.type === "assistant") {
      t = assistantText(x);
      if (!t) continue;
      if (last !== "a") heading = "\n## 🤖 Claude\n";
      last = "a";
    } else continue;
    const chunk = `${heading}\n${t}\n`; // heading and text together: never a bare heading
    parts.push(chunk);
    size += Buffer.byteLength(chunk);
    if (heading) sections++;
    if (size <= room) keep = { parts: parts.length, sections };
    if (size > maxBytes) {
      over = true;
      break;
    }
  }
  if (over) {
    parts.length = keep.parts;
    sections = keep.sections;
    parts.push(TRUNCATED);
  }
  return { md: sections ? parts.join("") : "", sections };
}

/** `/export` in a topic: the chat's transcript, filtered (D-205, R-44), as a `.md` document. */
export function createExport(
  d: Pick<RouterCtx, "api" | "queue" | "groupChatId"> & {
    projectsRoot?: string;
    maxBytes?: number;
    now?: () => number;
  },
) {
  const root = d.projectsRoot ?? join(homedir(), ".claude", "projects");
  const maxBytes = d.maxBytes ?? UPLOAD_MAX_BYTES;
  const now = d.now ?? Date.now;
  const busy = new Set<number>(); // claudePid with an /export running
  async function send(t: { session: Session }): Promise<void> {
    const s = t.session;
    const thread = s.threadId ?? undefined;
    const silent = () => ({
      ...SILENT,
      ...(thread !== undefined ? { message_thread_id: thread } : {}),
    });
    const say = (text: string, icon: string = ICON.info) =>
      d.queue.push(() =>
        d.api.sendMessage(d.groupChatId, notice(icon, "/export", text), {
          ...silent(),
          parse_mode: "HTML",
        }),
      );
    if (busy.has(s.claudePid)) return void (await say(BUSY_TEXT));
    busy.add(s.claudePid);
    let fh: FileHandle | null = null;
    try {
      fh = await openTranscript(root, s.statusSessionId ?? s.sessionId ?? "");
      if (!fh) return void (await say(UNAVAILABLE_TEXT));
      const date = new Date(now());
      const name = s.topicName ?? (basename(s.projectDir) || "chat");
      const r = await renderTranscript(
        fh,
        `# ${name} — ${day(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}\n`,
        maxBytes,
      );
      await fh.close().catch(() => {});
      fh = null;
      if (!r.sections) return void (await say(EMPTY_TEXT));
      const safe = (x: string | null) =>
        [...(x ?? "").replace(/[^\p{L}\p{N}._-]/gu, "_")].slice(0, 60).join("");
      const file = `${safe(s.topicName) || safe(basename(s.projectDir)) || "chat"}-${day(date)}.md`;
      await d.queue.push(() =>
        d.api.sendDocument(
          d.groupChatId,
          new InputFile(Buffer.from(r.md), file),
          { caption: cut(`${r.sections} messaggi`, 1024), ...silent() },
        ),
      );
    } catch (e) {
      log("export_error", codeFields(e));
      await say("invio non riuscito", ICON.warn).catch(() => {});
    } finally {
      await fh?.close().catch(() => {});
      busy.delete(s.claudePid);
    }
  }
  return { send };
}
