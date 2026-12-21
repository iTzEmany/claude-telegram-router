import { join } from "node:path";
import type { RouterCtx } from "./context.ts";
import { createDesktop } from "./desktop.ts";
import { createDiff } from "./diff.ts";
import { type Events, notify as ringFlag } from "./events.ts";
import { createExport } from "./export.ts";
import { createFiles } from "./files.ts";
import { codeFields, log } from "./log.ts";
import type { RouterOptions } from "./options.ts";
import { createPc } from "./pc.ts";
import type { Session } from "./registry.ts";
import { createResources } from "./resources.ts";
import { createSleep } from "./sleep.ts";

// The PC-side services (/pc and its alerts, the pre-suspend watcher, /file, /schermo): created together, each pushing its stop.
export function wirePc(d: {
  ctx: RouterCtx;
  events: Events;
  stops: Array<() => void>;
  fileRoots: string[] | undefined;
  /** Live chats that have a topic (late-bound: the registry exists after this runs). */
  chats: () => Array<Session & { topicName: string }>;
  /** The session of a claude pid (late-bound like `chats`), for /risorse. */
  byPid: (pid: number) => Session | undefined;
  opts: Pick<
    RouterOptions,
    "pc" | "sleepWatch" | "desktop" | "exportChat" | "resources"
  >; // tests: fake clocks and helpers; sleepWatch is on only in main.ts
}) {
  const { ctx, events, stops } = d;
  const helperPath = join(import.meta.dir, "..", "..", "helpers", "desktop.py");
  const notify = async (html: string, o?: { priority?: boolean }) => {
    const { rings } = events.emit("pc_alert");
    await ctx.queue.push(
      () =>
        ctx.api.sendMessage(ctx.groupChatId, html, {
          parse_mode: "HTML",
          ...ringFlag(rings),
        }),
      o,
    );
  };
  const sleepWatch = d.opts.sleepWatch
    ? createSleep({ helperPath, notify, chats: d.chats })
    : undefined;
  const pc = createPc({
    ...d.opts.pc,
    notify,
    sleepActive: () => sleepWatch?.active() ?? false,
  });
  void pc.start().catch((e) => log("router_pc_error", codeFields(e)));
  stops.push(() => pc.stop());
  sleepWatch?.start();
  stops.push(() => sleepWatch?.stop());
  const files = createFiles({ ...ctx, fileRoots: d.fileRoots });
  const diff = createDiff(ctx);
  const exportChat = createExport({ ...ctx, ...d.opts.exportChat });
  const desktop = createDesktop({ ...ctx, helperPath, ...d.opts.desktop });
  const resources = createResources({
    groupChatId: ctx.groupChatId,
    byPid: d.byPid,
    ...d.opts.resources,
  });
  return { pc, files, diff, exportChat, desktop, resources };
}
