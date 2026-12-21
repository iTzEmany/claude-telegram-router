import type { RouterCtx } from "./context.ts";
import type { Digest } from "./digest.ts";
import { createEvents, notify as ringFlag } from "./events.ts";
import type { RouterOptions } from "./options.ts";
import { createQuiet } from "./quiet.ts";
import { createRing } from "./ring.ts";
import type { RouterState } from "./state.ts";
import { createStatus } from "./status.ts";

// What decides whether and how a message rings, and the status board: quiet hours, ring, events and status, each pushing its stop.
export function wireNotify(d: {
  ctx: RouterCtx;
  state: RouterState;
  save: () => void;
  stops: Array<() => void>;
  digest: Digest;
  presenceMinutes: number | undefined;
  opts: Pick<RouterOptions, "status">;
}) {
  const { ctx, state, save, stops } = d;
  const quiet = createQuiet({
    state,
    save,
    digest: d.digest,
    onChange: () => status.refresh(), // runs only after quiet.start() below, when status exists
    post: async (html, rings) => {
      await ctx.queue.push(() =>
        ctx.api.sendMessage(ctx.groupChatId, html, {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...ringFlag(rings),
        }),
      );
    },
  });
  const ring = createRing({
    presenceMinutes: d.presenceMinutes,
    isMuted: (s) => status.isMuted(s), // called only once a chat event fires, status exists by then
    quietUntil: () => quiet.until(),
  });
  const events = createEvents({ digest: d.digest, ring, quiet });
  const status = createStatus(ctx, {
    state,
    save,
    events,
    quietUntil: () => state.quietUntil,
    ...d.opts.status,
  });
  void status.init();
  stops.push(() => status.stop());
  quiet.start(); // a saved end time re-arms; one already past ends quiet at once (R-99)
  stops.push(() => quiet.stop());
  return { quiet, ring, events, status };
}
