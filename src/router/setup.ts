import { existsSync, readFileSync } from "node:fs";
import type { ApiClientOptions, Bot } from "grammy";
import type { Update } from "grammy/types";
import { writeFileAtomic } from "../shared/atomic.ts";
import { statePaths } from "../shared/paths.ts";
import { createBot } from "./bot.ts";
import { loadAccess, loadRouterConfig, loadToken } from "./config.ts";
import { redact } from "./log.ts";
import { routerAnswers } from "./socket.ts";

type UserFromGetMe = Bot["botInfo"];

const clean = (s: string) => s.replace(/\p{Cc}/gu, "");
const errMsg = (e: unknown) =>
  redact(e instanceof Error ? e.message : String(e)).slice(0, 300);

export async function runSetup(opts: {
  stateDir: string;
  socketPath: string;
  out: (line: string) => void;
  client?: ApiClientOptions;
  botInfo?: UserFromGetMe;
  waitMs?: number;
  routerRunning?: (socketPath: string) => Promise<boolean>;
  /** Asked before creating access.json (the sender becomes the owner). Default: no. */
  confirm?: () => Promise<boolean>;
  now?: () => number; // ms; messages dated before the start are ignored
}): Promise<number> {
  // Every line goes through redact: nothing printed can carry the token.
  const out = (l: string) => opts.out(redact(l));
  const paths = statePaths(opts.stateDir);
  const waitMs = opts.waitMs ?? 300_000;
  const startSec = Math.floor((opts.now ?? Date.now)() / 1000);

  if (
    await (opts.routerRunning ?? ((p) => routerAnswers(p, 500)))(
      opts.socketPath,
    )
  ) {
    out(
      "Il router è attivo: fermalo prima con `systemctl --user stop telegram-router`, poi rilancia il setup.",
    );
    return 1;
  }

  let token: string;
  try {
    token = loadToken(opts.stateDir);
  } catch (e) {
    out((e as Error).message);
    out(
      `Metti il token del bot in ${paths.env} (TELEGRAM_BOT_TOKEN=…) e \`chmod 600 ${paths.env}\`.`,
    );
    return 1;
  }
  const bot = createBot(token, { client: opts.client, botInfo: opts.botInfo });
  const st: { last?: number } = {};

  try {
    let me: UserFromGetMe;
    try {
      me = await bot.api.getMe();
    } catch (e) {
      const status = (e as { error_code?: number }).error_code;
      out(status === 401 ? "Token non valido." : `getMe fallito: ${errMsg(e)}`);
      return 1;
    }
    out(`Bot: @${me.username}`);

    // Existing files are validated before anything else: nothing is written when one is broken.
    const problems: string[] = [];
    let access: { allowFrom: string[] } | null = null;
    let existingRaw: boolean | undefined;
    try {
      access = loadAccess(opts.stateDir);
    } catch {
      problems.push(
        `access.json non valido in ${paths.access}: correggilo o cancellalo`,
      );
    }
    try {
      existingRaw = loadRouterConfig(opts.stateDir)?.allowRawInput;
    } catch {
      problems.push(
        `router.json non valido in ${paths.routerConfig}: correggilo o cancellalo`,
      );
    }
    if (problems.length > 0) return fixes(out, problems);

    const min = Math.max(1, Math.ceil(waitMs / 60_000));
    out(
      `Scrivi /setup nel gruppo (argomento Generale) entro ${min === 1 ? "1 minuto" : `${min} minuti`}…`,
    );
    const found = await waitForSetup(bot.api, me, {
      waitMs,
      startSec,
      access,
      out,
      st,
    });
    if (!found) {
      out("Nessun /setup ricevuto.");
      return 1;
    }
    const { chat, from } = found;

    const info = await bot.api.getChat(chat.id);
    const isForum = info.type === "supergroup" && info.is_forum === true;
    if (!isForum)
      problems.push(
        info.type === "supergroup"
          ? "Attiva gli Argomenti (Topics) nelle impostazioni del gruppo."
          : "Il gruppo deve diventare un supergruppo (Impostazioni > Tipo di gruppo) con gli Argomenti (Topics) attivi.",
      );
    const member = await bot.api.getChatMember(chat.id, me.id);
    if (member.status !== "administrator" || member.can_manage_topics !== true)
      problems.push(
        'Rendi il bot amministratore con il permesso "Gestisci argomenti".',
      );
    if (problems.length > 0) return fixes(out, problems);

    const title = clean(info.title ?? "");
    if (!access) {
      out(
        `Proprietario: ${clean(from.first_name)} (id ${from.id}) · Gruppo: ${title} (id ${chat.id})`,
      );
      out("Confermi? [s/N]");
      if (!(await (opts.confirm?.() ?? false))) {
        out("Annullato: nessun file scritto.");
        return 1;
      }
      writeFileAtomic(
        paths.access,
        `${JSON.stringify({ allowFrom: [String(from.id)] }, null, 2)}\n`,
      );
    }
    // Keep the user's other keys (fileRoots, cost caps, ...); the file was validated above.
    const kept = existsSync(paths.routerConfig)
      ? JSON.parse(readFileSync(paths.routerConfig, "utf8"))
      : {};
    writeFileAtomic(
      paths.routerConfig,
      `${JSON.stringify({ ...kept, groupChatId: chat.id, allowRawInput: existingRaw ?? true }, null, 2)}\n`,
    );
    out(`Gruppo: ${title} (id ${chat.id})`);
    out(
      "tutto pronto: avvia il router con `systemctl --user start telegram-router`",
    );
    return 0;
  } catch (e) {
    out(`Errore: ${errMsg(e)}`);
    return 1;
  } finally {
    // Consume the /setup so the router does not see it; a failure here changes nothing.
    if (st.last !== undefined)
      await bot.api
        .getUpdates({ offset: st.last + 1, timeout: 0 })
        .catch(() => {});
  }
}

function fixes(out: (l: string) => void, problems: string[]): number {
  out("Da sistemare:");
  for (const p of problems) out(`- ${p}`);
  return 1;
}

async function waitForSetup(
  api: ReturnType<typeof createBot>["api"],
  me: UserFromGetMe,
  o: {
    waitMs: number;
    startSec: number;
    access: { allowFrom: string[] } | null;
    out: (l: string) => void;
    st: { last?: number };
  },
) {
  const deadline = Date.now() + o.waitMs;
  const re = new RegExp(`^/setup(@${me.username})?$`, "i");
  let offset: number | undefined;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    let updates: Update[];
    try {
      updates = await api.getUpdates(
        {
          offset,
          timeout: Math.min(30, Math.ceil(left / 1000)),
          allowed_updates: ["message"],
        },
        AbortSignal.timeout(left) as never, // grammY ships its own AbortSignal type
      );
    } catch (e) {
      if (Date.now() >= deadline) return null; // aborted by the deadline
      throw e;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      const m = u.message;
      if (
        !m?.from ||
        (m.chat.type !== "group" && m.chat.type !== "supergroup") ||
        !re.test((m.text ?? "").trim())
      )
        continue;
      o.st.last = u.update_id;
      if (m.date < o.startSec) continue; // sent before this run
      if (m.from.is_bot || m.sender_chat) {
        o.out(
          '/setup inviato in forma anonima o come canale: disattiva "Resta anonimo" e riscrivi /setup.',
        );
        continue;
      }
      if (o.access && !o.access.allowFrom.includes(String(m.from.id))) {
        o.out(
          `Ignorato /setup da un utente non autorizzato (id ${m.from.id}).`,
        );
        continue;
      }
      return { chat: m.chat, from: m.from };
    }
  }
}
