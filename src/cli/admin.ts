// `telegram-router status` (full form) and `telegram-router logs`. The CLI never sees the token.

import { runCapture } from "../shared/proc.ts";
import {
  createLineDecoder,
  encode,
  parseRouterMessage,
} from "../shared/protocol.ts";

const ANSWER_MS = 2000;
type AdminResult = Extract<
  NonNullable<ReturnType<typeof parseRouterMessage>>,
  { type: "admin_status_result" }
>;

/** The router's answer, or null when it is down or silent. */
function query(socket: string): Promise<AdminResult | null> {
  return new Promise((resolve) => {
    let sock: Bun.Socket | undefined;
    let done = false;
    const finish = (v: AdminResult | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock?.end();
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), ANSWER_MS);
    const decode = createLineDecoder(() => {});
    Bun.connect({
      unix: socket,
      socket: {
        open: (s) => {
          sock = s;
          s.write(encode({ type: "admin_status", v: 1 }));
        },
        data: (_s, chunk) => {
          for (const raw of decode(chunk)) {
            const m = parseRouterMessage(raw);
            if (m?.type === "admin_status_result") finish(m);
          }
        },
        error: () => finish(null),
        connectError: () => finish(null),
        close: () => finish(null),
      },
    }).catch(() => finish(null));
  });
}

const when = (ms: number) => new Date(ms).toLocaleString("it-IT");

export async function runAdminStatus(o: {
  socket: string;
  out: (line: string) => void;
}): Promise<number> {
  const r = await query(o.socket);
  if (!r) {
    o.out("Servizio giù (il router non risponde).");
    o.out("Controlla con: systemctl --user status telegram-router");
    return 1;
  }
  if (r.state !== "running") {
    o.out(
      r.state === "unconfigured"
        ? "servizio attivo ma non configurato: esegui telegram-router setup"
        : "servizio in avvio",
    );
    return 1;
  }
  o.out(
    `Servizio attivo · versione ${r.version} · avviato ${when(r.startedAt)}`,
  );
  o.out(`Chat collegate: ${r.sessions.length}`);
  for (const s of r.sessions)
    o.out(
      `  - ${s.topicName ?? "(argomento in creazione)"} · progetto ${s.project} · pid ${s.claudePid} · ${s.live ? "attiva" : "non connessa"} · avviata ${when(s.startedAt)} · ultima attività ${when(s.lastActivity)}`,
    );
  o.out(
    r.lastErrors.length
      ? `Ultimi errori (${r.lastErrors.length}):`
      : "Nessun errore recente.",
  );
  for (const e of r.lastErrors) o.out(`  - ${when(e.ts)} ${e.event}`);
  return 0;
}

/** The router logs to stderr only (journald under systemd): no file to read, print the command. */
export function runLogs(o: {
  n?: number;
  out: (line: string) => void;
  err?: (line: string) => void;
}): number {
  if (
    o.n !== undefined &&
    !(Number.isInteger(o.n) && o.n > 0 && o.n <= 10000)
  ) {
    (o.err ?? o.out)(
      "Usage: telegram-router logs [-n N]  (N an integer from 1 to 10000)",
    );
    return 2;
  }
  const n = o.n ?? 50;
  o.out("Il router scrive i log su stderr (journald). Esegui:");
  o.out(`journalctl --user -u telegram-router -n ${n} --no-pager`);
  return 0;
}

/** Restart the service (blocking), then print the status line; exit with systemctl's code. */
export async function runRestart(o: {
  out: (line: string) => void;
  err: (line: string) => void;
  status: (out: (line: string) => void) => Promise<number>;
  run?: typeof runCapture;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<number> {
  const r = await (o.run ?? runCapture)(
    ["systemctl", "--user", "restart", "telegram-router"],
    o.timeoutMs ?? 30_000,
    "ignore",
  );
  if (r.code === -1) {
    o.err("restart: timed out after 30 s");
    return 1;
  }
  // status --line prints only inside a ctg chat: say the outcome in a plain terminal too
  o.out(r.code === 0 ? "riavviato" : `restart: systemctl exit ${r.code}`);
  // the socket may not listen yet right after a restart: retry «non collegato» every 500 ms, up to 3 s; print the last line only
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  let lines: string[] = [];
  for (let i = 0; i < 6; i++) {
    lines = [];
    await o.status((l) => lines.push(l));
    if (
      r.code !== 0 ||
      !lines.some((l) => l.includes("non collegato")) ||
      i === 5
    )
      break;
    await sleep(500);
  }
  for (const l of lines) o.out(l);
  return r.code;
}
