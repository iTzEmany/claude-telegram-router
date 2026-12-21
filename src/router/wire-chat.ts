import type { RouterCtx } from "./context.ts";
import { createControl } from "./control.ts";
import { createCostCaps } from "./cost-caps.ts";
import { createCosts } from "./costs.ts";
import type { Events } from "./events.ts";
import { createMirror } from "./mirror.ts";
import type { RouterOptions } from "./options.ts";
import { createPresence } from "./presence.ts";
import type { Registry, Session } from "./registry.ts";
import type { createRing } from "./ring.ts";
import type { RouterState } from "./state.ts";
import { createStats } from "./stats.ts";
import type { createStatus } from "./status.ts";
import type { SendInTopic } from "./topic-send.ts";

// The services that follow a chat's turn: typing presence, stats line, phone control, mirror. Each pushes its stop.
export function wireChat(d: {
  ctx: RouterCtx;
  state: RouterState;
  save: () => void;
  stops: Array<() => void>;
  events: Events;
  status: ReturnType<typeof createStatus>;
  ring: ReturnType<typeof createRing>;
  sendInTopic: SendInTopic;
  posted: (threadId: number) => void;
  registry: Parameters<typeof createControl>[1]["registry"] &
    Pick<Registry, "all">;
  terminal: Parameters<typeof createControl>[1]["terminal"];
  allowFrom: Set<string>;
  caps: { chatUsd?: number; dayUsd?: number };
  opts: Pick<RouterOptions, "presence" | "statsEditMs">;
}) {
  const { ctx, stops, status, events } = d;
  const presence = createPresence(ctx, { ...d.opts.presence });
  stops.push(() => presence.stopAll());
  // The typing indicator stops past 5 busy chats or after a 429: the status module's turn state is the source.
  const running = (s: Session) => presence.isActive(s) || status.running(s);
  const costs = createCosts({ path: `${ctx.stateDir}/costs.json` });
  stops.push(() => costs.stop());
  const chatName = (s: Session) =>
    s.topicName ?? s.projectDir.split("/").filter(Boolean).pop() ?? "chat";
  const caps = createCostCaps(ctx, {
    costs,
    caps: d.caps,
    events,
    working: () =>
      d.registry
        .all()
        .filter(
          (s) => s.threadId !== null && d.registry.isLive(s) && running(s),
        )
        .map((s) => ({ s, name: chatName(s) })),
  });
  const stats = createStats(ctx, {
    onCost: (s, c, sid) => {
      const r = costs.onStats(chatName(s), s.claudePid, c, sid);
      if (r && r.delta > 0) {
        events.cost(s, r.delta);
        caps.onDelta(s, r);
      }
    },
    state: d.state,
    save: d.save,
    sendInTopic: d.sendInTopic,
    editMs: d.opts.statsEditMs,
    events,
    posted: d.posted,
  });
  stops.push(() => stats.stop());
  const control = createControl(ctx, {
    registry: d.registry,
    terminal: d.terminal,
    allowFrom: d.allowFrom,
    isActive: running,
    model: (s) => stats.model(s),
  });
  stops.push(() => control.stop());
  const mir = createMirror(ctx, {
    presence,
    status,
    events,
    ring: d.ring,
    onFinal: (s) => control.turnEnded(s),
  });
  return { presence, running, stats, control, mir, costs, caps };
}
