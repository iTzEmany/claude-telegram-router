import { GrammyError } from "grammy";
import { TopicGoneError } from "./topics.ts";

// Telegram error descriptions; a leaf module so the outbox, topic and status code share them without an import cycle.

/** Telegram 400 descriptions meaning the forum topic no longer exists. */
export const GONE_PATTERNS = [
  /message thread not found/i,
  /TOPIC_ID_INVALID/,
  /TOPIC_DELETED/,
];
export const isGone = (e: unknown): boolean =>
  e instanceof TopicGoneError ||
  (e instanceof GrammyError &&
    GONE_PATTERNS.some((p) => p.test(e.description)));

export const PARSE_ERR =
  /can't parse entities|can't find end|unsupported start tag/i;
export const NOT_MODIFIED = /message is not modified/i;
export const EDIT_GONE =
  /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i;
export const TOPIC_NOT_MODIFIED = /TOPIC_NOT_MODIFIED/;
