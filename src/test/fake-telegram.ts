// Offline fake of the Telegram Bot API, plugged in as grammY's HTTP `fetch` (client option), so it sits below
// every transformer (autoRetry included). Use: new Bot(tg.token, { client: tg.clientOptions, botInfo: tg.botInfo }).
import type { ApiClientOptions, Bot } from "grammy";
import type { Update } from "grammy/types";

export type TgError = {
  error_code: number;
  description: string;
  parameters?: { retry_after?: number };
};

type Payload = Record<string, unknown>;
type Photo = {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
};
type Document = {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
};

export interface FakeTelegram {
  readonly token: string;
  readonly botId: number;
  readonly clientOptions: ApiClientOptions;
  readonly botInfo: NonNullable<
    ConstructorParameters<typeof Bot>[1]
  >["botInfo"];
  calls: { method: string; payload: Payload }[];
  callsOf(method: string): Payload[];
  pushUpdate(u: Omit<Update, "update_id">): Update;
  message(opts: {
    chatId: number;
    fromId: number;
    threadId?: number;
    text?: string;
    caption?: string;
    photo?: Photo[];
    document?: Document;
    username?: string;
    chatType?: "supergroup" | "private" | "group";
    date?: number;
    firstName?: string;
    isBot?: boolean;
    senderChat?: { id: number; type: string; title: string };
  }): Update;
  /** A button tap; `messageId` is the bot message that carries the keyboard. */
  callback(opts: {
    chatId: number;
    fromId: number;
    messageId: number;
    data: string;
    /** A tap on an inline-mode message: no `message` in the update. */
    noMessage?: boolean;
  }): Update;
  /** Payloads of every getUpdates call (they are not in `calls`). */
  polls: Payload[];
  failNext(method: string, err: TgError, times?: number): void;
  /** Every call of `method` answers `ms` later (0 clears); the call is recorded at once. */
  setDelay(method: string, ms: number): void;
  addFile(fileId: string, filePath: string, bytes: Uint8Array): void;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  topics: Map<number, { name: string; open: boolean }>;
  /** Overrides fields of the getChat / getChatMember results (e.g. is_forum:false, status:"member"). */
  setChat(patch: Payload): void;
  setBotMember(patch: Payload): void;
  stop(): void;
}

const NO_THREAD: TgError = {
  error_code: 400,
  description: "Bad Request: message thread not found",
};

export function createFakeTelegram(
  opts: { botId?: number; chatId?: number } = {},
): FakeTelegram {
  const botId = opts.botId ?? 123456789;
  const token = `${botId}:${"A".repeat(35)}`;
  const calls: FakeTelegram["calls"] = [];
  const topics: FakeTelegram["topics"] = new Map();
  const files = new Map<string, { filePath: string; bytes: Uint8Array }>();
  const delays = new Map<string, number>();
  const failures = new Map<string, { err: TgError; times: number }>();
  const queue: Update[] = [];
  const polls: Payload[] = [];
  let chatPatch: Payload = {};
  let memberPatch: Payload = {};
  let updateId = 0;
  let messageId = 0;
  const deleted = new Set<number>(); // ids removed with deleteMessage (a second delete: not found)
  let threadId = 1;
  const waiters = new Set<(byStop: boolean) => void>();
  const wake = (byStop = false) => {
    for (const w of [...waiters]) w(byStop);
  };

  const botUser = {
    id: botId,
    is_bot: true,
    first_name: "Fake",
    username: "fake_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };

  function pushUpdate(u: Omit<Update, "update_id">): Update {
    const update = { ...u, update_id: ++updateId } as Update;
    queue.push(update);
    wake();
    return update;
  }

  async function getUpdates(
    payload: Payload,
    signal?: AbortSignal,
  ): Promise<Update[]> {
    const offset = Number(payload.offset) || 0;
    // Telegram confirms (drops) everything below offset.
    while (queue.length > 0 && queue[0] && queue[0].update_id < offset)
      queue.shift();
    const limit = Number(payload.limit) || 100;
    // shortcut: without timeout the call returns at once, like Telegram; with it we wait for push/abort/stop() (no timer).
    const wait = Number(payload.timeout) > 0;
    let stopped = false;
    while (queue.length === 0 && wait && !stopped) {
      stopped = await new Promise<boolean>((resolve, reject) => {
        const done = (byStop: boolean) => {
          waiters.delete(done);
          signal?.removeEventListener("abort", onAbort);
          resolve(byStop);
        };
        const onAbort = () => {
          waiters.delete(done);
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        if (signal?.aborted) return onAbort();
        waiters.add(done);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return queue.slice(0, limit);
  }

  function sentMessage(payload: Payload): Payload {
    const chatId = Number(payload.chat_id);
    const tid =
      payload.message_thread_id === undefined
        ? undefined
        : Number(payload.message_thread_id);
    return {
      message_id: ++messageId,
      date: Math.floor(Date.now() / 1000),
      chat: {
        id: chatId,
        type: "supergroup",
        title: "Fake group",
        is_forum: true,
      },
      from: botUser,
      ...(typeof tid === "number"
        ? { message_thread_id: tid, is_topic_message: true }
        : {}),
      ...(typeof payload.text === "string" ? { text: payload.text } : {}),
      ...(typeof payload.caption === "string"
        ? { caption: payload.caption }
        : {}),
    };
  }

  // Returns the result, or a TgError (thrown by the caller as ok:false).
  function handle(method: string, payload: Payload): unknown {
    const threadErr = () => {
      const t = payload.message_thread_id;
      return t !== undefined && !topics.has(Number(t)) ? NO_THREAD : null;
    };
    switch (method) {
      case "getMe":
        return botUser;
      case "sendMessage":
      case "sendDocument":
      case "sendPhoto":
        return threadErr() ?? sentMessage(payload);
      case "deleteMessage": {
        const id = Number(payload.message_id);
        if (deleted.has(id))
          return {
            error_code: 400,
            description: "Bad Request: message to delete not found",
          } satisfies TgError;
        deleted.add(id);
        return true;
      }
      case "editMessageText":
        return {
          ...sentMessage(payload),
          message_id: Number(payload.message_id),
          edit_date: Math.floor(Date.now() / 1000),
        };
      case "pinChatMessage":
      case "answerCallbackQuery":
      case "editMessageReplyMarkup":
      case "setMessageReaction":
      case "sendChatAction":
      case "leaveChat":
      case "deleteWebhook":
      case "setMyCommands":
        return true;
      case "createForumTopic": {
        const id = ++threadId;
        topics.set(id, { name: String(payload.name), open: true });
        return {
          message_thread_id: id,
          name: payload.name,
          icon_color: 7322096,
        };
      }
      case "closeForumTopic":
      case "reopenForumTopic": {
        const t = topics.get(Number(payload.message_thread_id));
        if (!t) return NO_THREAD;
        t.open = method === "reopenForumTopic";
        return true;
      }
      case "editForumTopic": {
        const t = topics.get(Number(payload.message_thread_id));
        if (!t) return NO_THREAD;
        if (typeof payload.name === "string") t.name = payload.name;
        return true;
      }
      case "getFile": {
        const f = files.get(String(payload.file_id));
        if (!f)
          return {
            error_code: 400,
            description: "Bad Request: invalid file_id",
          } satisfies TgError;
        return {
          file_id: payload.file_id,
          file_unique_id: `u-${payload.file_id}`,
          file_size: f.bytes.length,
          file_path: f.filePath,
        };
      }
      case "getChat":
        return {
          id: Number(payload.chat_id ?? opts.chatId),
          type: "supergroup",
          title: "Fake group",
          is_forum: true,
          ...chatPatch,
        };
      case "getChatMember":
        if (Number(payload.user_id) !== botId)
          return {
            error_code: 400,
            description: "Bad Request: user not found",
          } satisfies TgError;
        return {
          status: "administrator",
          user: botUser,
          can_be_edited: false,
          can_manage_topics: true,
          ...memberPatch,
        };
      default:
        return { error_code: 404, description: "Not Found" } satisfies TgError;
    }
  }

  async function api(
    method: string,
    p: Payload,
    signal?: AbortSignal | null,
  ): Promise<unknown> {
    if (method === "getUpdates") polls.push(p);
    else calls.push({ method, payload: p });
    const delay = delays.get(method);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const f = failures.get(method);
    if (f) {
      if (--f.times <= 0) failures.delete(method);
      return { ok: false, ...f.err };
    }
    if (method === "getUpdates")
      return { ok: true, result: await getUpdates(p, signal ?? undefined) };
    const r = handle(method, p);
    if (r && typeof r === "object" && "error_code" in r && "description" in r)
      return { ok: false, ...(r as TgError) };
    return { ok: true, result: r };
  }

  async function parseBody(init?: RequestInit): Promise<Payload> {
    const body = init?.body;
    if (typeof body === "string") return JSON.parse(body);
    if (!body) return {};
    const form = await new Response(body, {
      headers: init?.headers,
    }).formData();
    const out: Payload = {};
    for (const [k, v] of form.entries())
      out[k] = typeof v === "string" ? v : (v as File).name;
    return out;
  }

  const fakeFetch: FakeTelegram["fetch"] = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const filePrefix = `https://api.telegram.org/file/bot${token}/`;
    if (url.startsWith(filePrefix)) {
      const path = url.slice(filePrefix.length);
      for (const f of files.values())
        if (f.filePath === path) return new Response(f.bytes as BodyInit);
      return new Response("Not Found", { status: 404 });
    }
    const apiPrefix = `https://api.telegram.org/bot${token}/`;
    if (!url.startsWith(apiPrefix))
      return new Response("Not Found", { status: 404 });
    const result = await api(
      url.slice(apiPrefix.length),
      await parseBody(init),
      init?.signal,
    );
    return Response.json(result);
  };

  return {
    token,
    botId,
    calls,
    polls,
    topics,
    callsOf: (method) =>
      calls.filter((c) => c.method === method).map((c) => c.payload),
    clientOptions: { fetch: fakeFetch as never },
    botInfo: botUser as never,
    pushUpdate,
    message(m) {
      const chatType = m.chatType ?? "supergroup";
      return pushUpdate({
        message: {
          message_id: ++messageId,
          date: m.date ?? Math.floor(Date.now() / 1000),
          chat: {
            id: m.chatId,
            type: chatType,
            ...(chatType === "supergroup" ? { is_forum: true } : {}),
          },
          from: {
            id: m.fromId,
            is_bot: false,
            first_name: m.firstName ?? "User",
            ...(m.isBot ? { is_bot: true } : {}),
            ...(m.username ? { username: m.username } : {}),
          },
          ...(m.senderChat ? { sender_chat: m.senderChat } : {}),
          ...(m.threadId !== undefined
            ? { message_thread_id: m.threadId, is_topic_message: true }
            : {}),
          ...(m.text !== undefined ? { text: m.text } : {}),
          ...(m.caption !== undefined ? { caption: m.caption } : {}),
          ...(m.photo ? { photo: m.photo } : {}),
          ...(m.document ? { document: m.document } : {}),
        },
      } as never);
    },
    callback(c) {
      return pushUpdate({
        callback_query: {
          id: `cb${++updateId}`,
          chat_instance: "ci",
          from: { id: c.fromId, is_bot: false, first_name: "User" },
          ...(c.noMessage
            ? {}
            : {
                message: {
                  message_id: c.messageId,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: c.chatId, type: "supergroup", is_forum: true },
                },
              }),
          data: c.data,
        },
      } as never);
    },
    setDelay(method, ms) {
      delays.set(method, ms);
    },
    failNext(method, err, times = 1) {
      failures.set(method, { err, times });
    },
    addFile(fileId, filePath, bytes) {
      files.set(fileId, { filePath, bytes });
    },
    setChat(patch) {
      chatPatch = patch;
    },
    setBotMember(patch) {
      memberPatch = patch;
    },
    fetch: fakeFetch,
    // Releases only the long-polls already waiting; later ones wait for a push or their abort signal.
    stop() {
      wake(true);
    },
  };
}
