import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { openRegular } from "../shared/open-regular.ts";
import { cut } from "../shared/text.ts";
import { codeFields, errCode, log } from "./log.ts";
import type { Session } from "./registry.ts";

// /risorse (R-57, D-206): the phones held through ~/.claude/scripts/device.sh and the chat holding each.
// device.sh `take` writes `<pid> <session> [pkg]` to `<lockDir>/<serial>.holder`.
const NAME = /^[A-Za-z0-9._:-]{1,64}\.holder$/;
const PKG = /^[A-Za-z0-9_.]{1,200}$/; // shown, so nothing else may reach Telegram (control, bidi)
const PID_MAX = 4_194_304; // Linux pid_max limit
const MAX_BYTES = 4096;
const TEXT_MAX = 4000;
export const NONE_TEXT = "nessuna risorsa in uso";

// The name comes from the chat's topic: control, bidi and line-separator characters (U+200D stays: emoji sequences, D-202) could fake lines in the plain-text reply.
const clean = (x: string) =>
  x.replace(/(?!\u200D)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
// As device.sh's `kill -0`: any failure, EPERM included, means not held (registry's defaultIsAlive counts EPERM as alive).
const killAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const span = (ms: number) => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/** The holder's pid and package, or undefined when the file is not a plain small regular file with a valid line. */
async function readHolder(
  path: string,
): Promise<{ pid: number; pkg?: string; mtimeMs: number } | undefined> {
  let fh: Awaited<ReturnType<typeof openRegular>>;
  try {
    fh = await openRegular(path, { maxBytes: MAX_BYTES });
  } catch {
    return undefined;
  }
  try {
    const { mtimeMs } = await fh.stat();
    const buf = Buffer.alloc(MAX_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead > MAX_BYTES) return undefined;
    // Like device.sh's `read -r pid sess pkg`: first line, IFS whitespace; the session (f[1]) is never shown.
    const line = buf.subarray(0, bytesRead).toString("utf8").split("\n")[0];
    const f = (line ?? "").trim().split(/[ \t]+/);
    const pid = /^\d{1,7}$/.test(f[0] ?? "") ? Number(f[0]) : 0;
    if (pid < 2 || pid > PID_MAX || !f[1]) return undefined;
    const pkg = f[2] && PKG.test(f[2]) ? f[2] : undefined;
    return { pid, pkg, mtimeMs };
  } finally {
    await fh.close();
  }
}

export function createResources(d: {
  groupChatId: number;
  byPid: (pid: number) => Session | undefined;
  lockDir?: string;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  ttlMs?: number; // device.sh's default lock TTL
}): { text(): Promise<string> } {
  const lockDir =
    d.lockDir ?? join(process.env.XDG_RUNTIME_DIR || "/tmp", "claude-devices");
  const isAlive = d.isAlive ?? killAlive;
  const now = d.now ?? Date.now;
  const ttlMs = d.ttlMs ?? 7_200_000;
  const internal = String(d.groupChatId).replace(/^-100/, "");
  const chat = (s: Session | undefined) => {
    if (!s) return "chat sconosciuta";
    const name = clean(s.topicName || basename(s.projectDir) || "chat");
    return s.threadId === null
      ? name
      : `${name} (https://t.me/c/${internal}/${s.threadId})`;
  };
  return {
    async text() {
      let names: string[];
      try {
        names = await readdir(lockDir);
      } catch (e) {
        if (errCode(e) !== "ENOENT") throw e; // unreadable dir: the caller says «non riuscito», never «free»
        return NONE_TEXT;
      }
      const t = now();
      const lines: string[] = [];
      for (const n of names.filter((x) => NAME.test(x)).sort()) {
        let h: Awaited<ReturnType<typeof readHolder>>;
        try {
          h = await readHolder(join(lockDir, n));
        } catch (e) {
          log("resources_error", codeFields(e));
          continue;
        }
        if (!h || !isAlive(h.pid)) continue;
        const serial = n.slice(0, -".holder".length);
        lines.push(
          `📱 ${serial} · ${chat(d.byPid(h.pid))} · da ${hhmm(h.mtimeMs)} (${span(t - h.mtimeMs)})${h.pkg ? ` · ${h.pkg}` : ""}${t - h.mtimeMs > ttlMs ? " · scaduto" : ""}`,
        );
      }
      return lines.length
        ? cut(["🔒 Risorse in uso", ...lines].join("\n"), TEXT_MAX, "…")
        : NONE_TEXT;
    },
  };
}
