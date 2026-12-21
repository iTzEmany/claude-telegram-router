import { autoRetry } from "@grammyjs/auto-retry";
import { Api, type ApiClientOptions, Bot } from "grammy";

type ClientOpts = { client?: ApiClientOptions };
// 60 s bounds a hung call; above the 30 s long-poll of getUpdates
const client = (o: ClientOpts) => ({ timeoutSeconds: 60, ...o.client });

// The only place a Bot is built: 429s (retry_after) and 5xx are retried here (except typing), so callers just await.
export function createBot(
  token: string,
  opts: ClientOpts & { botInfo?: Bot["botInfo"] } = {},
): Bot {
  const bot = new Bot(token, { client: client(opts), botInfo: opts.botInfo });
  useTransformers(bot.api, false);
  return bot;
}

// The outbox's own Api (same token and client): a 5xx rejects at once, so one topic's back-off (outbox) never holds
// the shared paced queue the way autoRetry's ~90 s of 5xx retries would; 429s are still retried here.
export function createOutboxApi(token: string, opts: ClientOpts = {}): Api {
  const api = new Api(token, client(opts));
  useTransformers(api, true);
  return api;
}

function useTransformers(api: Api, rethrowInternalServerErrors: boolean) {
  const retry = autoRetry({
    maxRetryAttempts: 5,
    maxDelaySeconds: 120,
    // network errors reject (the default retries them forever with growing waits)
    rethrowHttpErrors: true,
    rethrowInternalServerErrors,
  });
  // Typing skips auto-retry: its 429 must reach presence, which pauses every topic's typing.
  api.config.use((prev, method, payload, signal) =>
    method === "sendChatAction"
      ? prev(method, payload, signal)
      : retry(prev, method, payload, signal),
  );
  // Link previews off (R-66) on every text send/edit; an explicit value wins.
  api.config.use((prev, method, payload, signal) =>
    (method === "sendMessage" || method === "editMessageText") &&
    (payload as { link_preview_options?: unknown }).link_preview_options ===
      undefined
      ? prev(
          method,
          { ...payload, link_preview_options: { is_disabled: true } },
          signal,
        )
      : prev(method, payload, signal),
  );
}
