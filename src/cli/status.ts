// `telegram-router status --line`: one-line state of this chat, for the start line (context.sh).
// Exit 0 + one line, or exit 1 + no output (not a tgrouter chat). Never throws.

import { argvHasMarker, readStat, TGROUTER_MARKER } from "../shared/proc.ts";
import {
  createLineDecoder,
  encode,
  parseRouterMessage,
} from "../shared/protocol.ts";
import { cut } from "../shared/text.ts";

const MARKER = TGROUTER_MARKER;
const ANSWER_MS = 1000;
const RETRY_MS = 250;
const DEADLINE_MS = 2500; // one overall bound, answers and retries included

/** Nearest ancestor of `from` whose cmdline contains the tgrouter marker. */
export function findClaudePid(from: number, procRoot = "/proc"): number | null {
  let pid = from;
  for (let i = 0; i < 64 && pid > 1; i++) {
    if (argvHasMarker(pid, MARKER, procRoot)) return pid;
    const st = readStat(pid, procRoot);
    if (!st) return null;
    pid = st.ppid;
  }
  return null;
}

/** Asks the router; `undefined` = no usable answer in time, null = answered without a topic. */
function ask(
  socket: string,
  claudePid: number,
  timeoutMs: number,
): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    let sock: Bun.Socket | undefined;
    let done = false;
    const finish = (v: string | null | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock?.end();
      resolve(v);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    const decode = createLineDecoder(() => {});
    const query = encode({ type: "status", v: 1, claudePid });
    Bun.connect({
      unix: socket,
      socket: {
        open: (s) => {
          sock = s;
          s.write(query);
        },
        data: (_s, chunk) => {
          for (const raw of decode(chunk)) {
            const m = parseRouterMessage(raw);
            if (m?.type === "status_result") finish(m.topicName);
          }
        },
        error: () => finish(undefined),
        connectError: () => finish(undefined),
        close: () => finish(undefined),
      },
    }).catch(() => finish(undefined));
  });
}

export async function runStatus(o: {
  socket: string;
  out: (line: string) => void;
  /** Where to start the ancestor walk (tests). */
  from?: number;
  procRoot?: string;
}): Promise<number> {
  try {
    const pid = findClaudePid(o.from ?? process.ppid, o.procRoot);
    if (pid === null) return 1;
    const end = Date.now() + DEADLINE_MS;
    let answered = false;
    for (let left = DEADLINE_MS; left > 0; left = end - Date.now()) {
      const name = await ask(o.socket, pid, Math.min(ANSWER_MS, left));
      if (name === undefined) {
        if (answered) break;
        o.out("📡 Telegram: non collegato (servizio giù)");
        return 0;
      }
      answered = true;
      if (name !== null) {
        // one line whatever the topic name holds
        const clean = cut(name.replace(/\p{Cc}/gu, ""), 128);
        o.out(`📡 Telegram: attivo · argomento ${clean}`);
        return 0;
      }
      await new Promise((r) =>
        setTimeout(r, Math.min(RETRY_MS, Math.max(0, end - Date.now()))),
      );
    }
    o.out("📡 Telegram: attivo (argomento in creazione)");
    return 0;
  } catch {
    return 1;
  }
}
