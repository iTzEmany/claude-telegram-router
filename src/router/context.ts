import type { Api } from "grammy";
import type { TopicChains } from "./deliver.ts";
import type { Downloader } from "./inbox.ts";
import type { Outbox } from "./outbox.ts";
import type { Ownership } from "./ownership.ts";
import type { PacedQueue } from "./queue.ts";

export type RouterCtx = {
  api: Api; // bot.api (with auto-retry)
  queue: PacedQueue; // every group write goes through it
  groupChatId: number; // negative supergroup id from router.json
  stateDir: string;
  ownership: Ownership;
  downloader: Downloader;
  chains: TopicChains; // per-topic delivery order
  outbox: Outbox; // durable chat-topic output (journaled under <state>/outbox)
};
