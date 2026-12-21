// Stuck chats (R-71, R-72): a terminal dialog marker that stays for 10 minutes without the chat waiting on the owner
// through Telegram. One ringing alert per episode; episodes live in memory. Captures are never logged.

import { escapeHtml } from "../shared/text.ts";
import { buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import type { Events } from "./events.ts";
import { errorFields, log } from "./log.ts";
import type { Target } from "./outbox.ts";
import type { Registry, Session } from "./registry.ts";
import { render } from "./screen.ts";
import {
  captureScreen,
  findDialog,
  paneState,
  type TerminalDeps,
} from "./terminal.ts";

// alert: the posted alert ({ref} while queued in the outbox, {mid} once it landed)
type Episode = { since?: number; alert?: Target };

export function createStuck(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox">,
  d: {
    registry: Pick<Registry, "all" | "isLive">;
    terminal: TerminalDeps;
    status: {
      waiting(s: Session): boolean;
      stuck(s: Session, since: number | undefined): void;
    };
    events: Events; // R-101 feed
    now?: () => number;
    everyMs?: number;
    afterMs?: number;
  },
) {
  const now = d.now ?? Date.now;
  const { events } = d;
  const afterMs = d.afterMs ?? 10 * 60_000;
  const { keyboard } = buttonKit(ctx);
  // Retire an alert's buttons: an outbox edit queued behind the alert, so it also works while the alert is pending.
  const retire = (s: Session, thread: number, target: Target) =>
    void ctx.outbox.put({
      pid: s.claudePid,
      thread,
      kind: "notice",
      op: { m: "edit", target, text: "✅ sbloccata" }, // no reply_markup: the keyboard goes
      silent: true,
    });
  const episodes = new Map<number, Episode>();
  let running = false;

  // Durable notice (outbox): put now, the episode records it at once; a send that fails lets the next tick alert again.
  function alert(s: Session, ep: Episode, text: string, thread: number) {
    const { rings } = events.emit("stuck", s);
    const line = findDialog(text).split("\n")[0]?.slice(0, 100) ?? "";
    const head = `⚠️ chat bloccata: ${line}\n`;
    const v = render(text, head.length); // header + capture stay within one message
    const body = `⚠️ chat bloccata: ${escapeHtml(line)}\n${v.html}`;
    const { seq, done } = ctx.outbox.put({
      pid: s.claudePid,
      thread,
      kind: "notice",
      op: {
        m: "send",
        text: body,
        extra: {
          parse_mode: "HTML",
          reply_markup: keyboard([
            [
              ["⏹ stop", `t:s:${thread}:${s.claudePid}`],
              ["🔄 schermo", `t:n:${thread}:${s.claudePid}`],
            ],
          ]),
        },
      },
      silent: !rings,
    });
    ep.alert = { ref: seq };
    log("stuck.alert", { pid: s.claudePid });
    if (v.full)
      ctx.outbox.put({
        pid: s.claudePid,
        thread,
        kind: "notice",
        op: { m: "doc", name: "terminale.txt", content: v.full },
        silent: true,
      });
    void done.then((r) => {
      const mine = ep.alert && "ref" in ep.alert && ep.alert.ref === seq;
      if (!mine) return;
      if (r.ok && r.mid !== undefined) ep.alert = { mid: r.mid };
      else ep.alert = undefined;
    });
  }

  async function check(s: Session) {
    const ep = episodes.get(s.claudePid) ?? {};
    episodes.set(s.claudePid, ep);
    if (d.status.waiting(s)) {
      // the owner is being asked through Telegram: not stuck. An open alert and its «since» stay as they are.
      if (ep.alert === undefined) ep.since = undefined;
      return;
    }
    const r = await captureScreen(s, d.terminal);
    // unreadable pane: no change either way; ended or replaced while the capture ran: nothing to record
    if (
      !r.ok ||
      episodes.get(s.claudePid) !== ep ||
      !d.registry.isLive(s) ||
      s.threadId === null
    )
      return;
    // a dialog has a marker and no input box (a marker word in the output sits above a live box)
    const pane = paneState(r.text);
    if (pane.dialog && !pane.inputBox) {
      ep.since ??= now();
      if (ep.alert === undefined && now() - ep.since >= afterMs)
        alert(s, ep, r.text, s.threadId);
    } else {
      ep.since = undefined;
      if (ep.alert !== undefined) {
        retire(s, s.threadId, ep.alert);
        ep.alert = undefined;
        log("stuck.cleared", { pid: s.claudePid });
      }
    }
    d.status.stuck(s, ep.alert === undefined ? undefined : ep.since);
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      for (const s of d.registry.all()) {
        // no identity: captureScreen would refuse (and log) every tick
        if (
          !s.tmuxPane ||
          !s.identity ||
          s.threadId === null ||
          !d.registry.isLive(s)
        )
          continue;
        await check(s).catch((e) => log("stuck_error", errorFields(e)));
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), d.everyMs ?? 60_000);
  timer.unref?.();

  return {
    tick,
    drop(s: Session) {
      const target = episodes.get(s.claudePid)?.alert;
      episodes.delete(s.claudePid);
      // the chat ended with an alert open: retire its buttons (the topic still exists)
      if (target !== undefined && s.threadId !== null)
        retire(s, s.threadId, target);
    },
    stop() {
      clearInterval(timer);
    },
  };
}
