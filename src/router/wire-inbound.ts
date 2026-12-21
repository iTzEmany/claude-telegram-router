import type { Bot } from "grammy";
import type { createCallbacks } from "./callbacks.ts";
import type { RouterCtx } from "./context.ts";
import type { createCosts } from "./costs.ts";
import type { createForms } from "./forms.ts";
import { createInbound } from "./inbound.ts";
import { createInboxCmd } from "./inbox-cmd.ts";
import type { createMirror } from "./mirror.ts";
import type { RouterOptions } from "./options.ts";
import type { Registry } from "./registry.ts";
import { announceRestart, createRestart } from "./restart.ts";
import { pruneEnded, type RouterState } from "./state.ts";
import type { createStatus } from "./status.ts";
import type { Topics } from "./topics.ts";
import { wireBot } from "./wire-bot.ts";

type In = Parameters<typeof createInbound>[0];

// The phone-input side: /restart, /inbox, the inbound update handler and the bot's routes to them; announces a restart.
export function wireInbound(d: {
  ctx: RouterCtx;
  bot: Bot;
  state: RouterState;
  save: () => void;
  allowFrom: Set<string>;
  registry: Registry;
  topics: Topics;
  status: ReturnType<typeof createStatus>;
  forms: ReturnType<typeof createForms>;
  cbs: ReturnType<typeof createCallbacks>;
  inboxDir: string;
  config: {
    inboxMaxMB?: number;
    allowRawInput?: boolean;
    transcribeCmd?: string;
  };
  caps: NonNullable<In["costs"]>["caps"];
  mir: ReturnType<typeof createMirror>;
  costs: ReturnType<typeof createCosts>;
  control: Parameters<typeof wireBot>[1]["control"];
  presence: NonNullable<In["presence"]>;
  /** Services handed to the inbound handler as they are. */
  svc: Pick<
    In,
    | "ring"
    | "quiet"
    | "digest"
    | "screen"
    | "pc"
    | "files"
    | "diff"
    | "exportChat"
    | "resources"
    | "desktop"
    | "terminal"
  >;
  opts: Pick<RouterOptions, "restartRun">;
}) {
  const { ctx, allowFrom, state, save, cbs, status, topics } = d;
  const restart = createRestart(ctx, {
    allowFrom,
    state,
    save,
    pendingCount: cbs.pendingCount,
    run: d.opts.restartRun,
  });
  const inboxCmd = createInboxCmd(ctx, {
    allowFrom,
    dir: d.inboxDir,
    maxMB: d.config.inboxMaxMB,
  });
  const inbound = createInbound({
    ...ctx,
    ...d.svc,
    control: d.control,
    allowFrom,
    registry: d.registry,
    forms: d.forms,
    reactions: {
      lookup: (mid) => d.mir.lookup(mid),
      isPermissionMessage: (mid) => cbs.isPermissionMessage(mid),
    },
    botId: d.bot.botInfo.id,
    botUsername: d.bot.botInfo.username,
    allowRawInput: d.config.allowRawInput,
    mute: (s) => status.toggleMute(s),
    costs: { report: () => d.costs.report(), caps: d.caps },
    ended: () => pruneEnded(state),
    restart,
    inbox: inboxCmd,
    label: (s, l) => topics.setLabel(s.claudePid, l),
    labelOf: (id) => topics.labelOf(id),
    transcribeCmd: d.config.transcribeCmd,
    presence: d.presence,
    spillDir: d.inboxDir,
  });
  wireBot(d.bot, {
    groupChatId: ctx.groupChatId,
    inbound,
    control: d.control,
    cbs,
    restart,
    inbox: inboxCmd,
  });
  announceRestart(ctx, state, save);
  return inbound;
}
