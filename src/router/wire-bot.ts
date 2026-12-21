import type { Bot } from "grammy";
import type { createCallbacks } from "./callbacks.ts";
import { COMMAND_MENU } from "./commands.ts";
import type { createControl } from "./control.ts";
import type { createInbound } from "./inbound.ts";
import type { createInboxCmd } from "./inbox-cmd.ts";
import { errorFields, log } from "./log.ts";
import type { createRestart } from "./restart.ts";

// The command menu and the update handlers: the bot only hands each update to the module that owns it.
export function wireBot(
  bot: Bot,
  d: {
    groupChatId: number;
    inbound: ReturnType<typeof createInbound>;
    control: ReturnType<typeof createControl>;
    cbs: ReturnType<typeof createCallbacks>;
    restart: ReturnType<typeof createRestart>;
    inbox: ReturnType<typeof createInboxCmd>;
  },
): void {
  const { inbound, control, cbs } = d;
  // The command menu is a convenience: a failure is logged, never fatal.
  void bot.api
    .setMyCommands(COMMAND_MENU, {
      scope: { type: "chat", chat_id: d.groupChatId },
    })
    .catch((e) => log("router.commands_menu_error", errorFields(e)));
  bot.on("message", (c) => inbound.onMessage(c.message));
  bot.on("callback_query:data", (c) =>
    c.callbackQuery.data.startsWith("c:")
      ? control.onCallback(c.callbackQuery)
      : c.callbackQuery.data.startsWith("rs:")
        ? d.restart.onCallback(c.callbackQuery)
        : c.callbackQuery.data.startsWith("ix:")
          ? d.inbox.onCallback(c.callbackQuery)
          : cbs.onCallback(c.callbackQuery),
  );
  bot.on("message_reaction", (c) => inbound.onReaction(c.messageReaction));
  bot.on("my_chat_member", (c) => inbound.onMyChatMember(c.myChatMember));
  // A handler error must not stop polling (grammY's default would).
  bot.catch((err) => log("router.handler_error", errorFields(err.error)));
}
