import { statePaths } from "../shared/paths.ts";
import { createAskWait } from "./ask-wait.ts";
import { createBot } from "./bot.ts";
import { createCallbacks } from "./callbacks.ts";
import type { RouterCtx } from "./context.ts";
import { createTopicChains } from "./deliver.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import type { createInbound } from "./inbound.ts";
import { createDownloader, startInboxCleanup } from "./inbox.ts";
import { addSecret } from "./log.ts";
import type { RouterOptions } from "./options.ts";
import type { Outbox } from "./outbox.ts";
import { Ownership } from "./ownership.ts";
import { defaultPaneDeps } from "./pane.ts";
import { loadBotInfo, pollLoop, wakeableSleep } from "./polling.ts";
import { createPresser } from "./press.ts";
import { createPacedQueue } from "./queue.ts";
import { applyQuiet } from "./quiet.ts";
import type { Registry, Session } from "./registry.ts";
import { createScreen } from "./screen.ts";
import { lateRegistry } from "./sessions.ts";
import { loadState, saveState } from "./state.ts";
import { createStuck } from "./stuck.ts";
import { captureScreen, typeLine } from "./terminal.ts";
import { createTopicApi } from "./topic-api.ts";
import { createTopicSend, postingApi } from "./topic-send.ts";
import { Topics } from "./topics.ts";
import { wireChat } from "./wire-chat.ts";
import { type DigestSources, digestFeeds } from "./wire-digest.ts";
import { wireInbound } from "./wire-inbound.ts";
import { wireNotify } from "./wire-notify.ts";
import { drainOutbox, wireOutbox } from "./wire-outbox.ts";
import { wirePc } from "./wire-pc.ts";
import { wireSession } from "./wire-session.ts";
import { openSocket, refuse } from "./wire-socket.ts";

export type { RouterOptions };

export async function startRouter(
  o: RouterOptions,
): Promise<{ stop(): Promise<void> }> {
  addSecret(o.token);
  const { socket, startedAt, attach } = await openSocket({
    socketPath: o.socketPath,
    configured: !!o.config,
  });
  const config = o.config;
  // Unconfigured: no polling, no handlers (a half-set-up group must not be left), hellos refused.
  if (!config) return { stop: () => socket.stop() };

  let stopping = false;
  const wake = new AbortController();
  const sleep = wakeableSleep(wake.signal);
  const backoff = o.pollBackoffMs ?? ((n: number) => Math.min(1000 * n, 15000));

  let registry: Registry | undefined; // late: Registry.onEnd -> dropSessionState -> stuck/forms/cbs read it
  let topics: Topics;
  // Each service pushes its stop at creation; stop() runs them last-created first (none depends on another's stop).
  const stops: Array<() => void> = [];
  // Late-bound only where the dependency is a real cycle, or where stop() (outside the try) needs the modules:
  // api proxy -> forms -> ctx.api; digest <-> status/forms/cbs; cbs <-> permwatch (paneShows); screen/cbs <-> inbound; Registry <-> dropSessionState <-> permwatch;
  // outbox.onGone -> topicSend.recreate -> topics -> ctx -> outbox (a closure over the later consts; runs only after start()).
  let onPosted: (tid: number) => void = () => {};
  let digestSources: DigestSources;
  let quickLate: ReturnType<typeof createInbound>["quick"] = () => {};
  let dropPermwatch: (s: Session) => void = () => {};
  let paneShows: (s: Session, sets: string[][]) => Promise<boolean[]> =
    async () => {
      throw new Error("paneShows used before the permwatch exists");
    };
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  let queue: ReturnType<typeof createPacedQueue> | undefined;
  let outbox: Outbox | undefined;
  let bot: ReturnType<typeof createBot>;
  let polling: Promise<void> = Promise.resolve();
  try {
    const paths = statePaths(o.stateDir);
    cleanupTimer = startInboxCleanup(paths.inbox, {
      ...o.inboxCleanup,
      inboxMaxMB: config.inboxMaxMB,
    });
    const state = loadState(paths.state);
    const save = () => saveState(paths.state, state);
    bot = createBot(o.token, {
      client: { apiRoot: o.apiRoot, ...o.client },
      botInfo: o.botInfo,
    });
    if (!o.botInfo) await loadBotInfo(bot, { backoff, sleep });
    queue = createPacedQueue({ perMinute: o.perMinute });
    const groupChatId = config.groupChatId;
    const regView = lateRegistry(() => registry);
    const ownership = new Ownership();
    const api = postingApi(bot.api, (tid) => onPosted(tid));
    const { outbox: ob, recreated } = wireOutbox({
      token: o.token,
      groupChatId,
      queue,
      registry: regView,
      recreate: (s, thread) => topicSend.recreate(s, thread),
      onPosted: (tid) => onPosted(tid),
      opts: o,
    });
    outbox = ob;
    const ctx: RouterCtx = {
      api,
      queue,
      groupChatId,
      outbox,
      stateDir: o.stateDir,
      ownership,
      chains: createTopicChains(),
      downloader: createDownloader({
        api: bot.api,
        token: o.token,
        apiRoot: o.apiRoot,
        inboxDir: paths.inbox,
        fetch: o.fetch,
        inboxMaxMB: config.inboxMaxMB,
      }),
    };
    const allowFrom = new Set(o.allowFrom);
    topics = new Topics({ state, save, api: createTopicApi(ctx) });
    const topicSend = createTopicSend({
      topics,
      // only recreate() calls it: remember which thread replaced which, for the outbox's onGone, and move the chat's
      // backlog of the gone thread now, before any later put on the new one (a recreate by ask/forms, not the outbox)
      setTopic: (pid, threadId, name) => {
        const stale = regView.byPid(pid)?.threadId;
        if (stale != null && stale !== threadId) {
          recreated.set(stale, threadId);
          ctx.outbox.moveThread(pid, stale, threadId);
        }
        regView.setTopic(pid, threadId, name);
      },
      groupChatId,
      isLive: regView.isLive,
    });
    const live = {
      isLive: regView.isLive,
      isRegistered: regView.isRegistered,
      touch: (s: Session) => regView.touch(s.claudePid),
      sendInTopic: topicSend.sendInTopic,
    };
    const digest = createDigest({
      groupChatId,
      ...digestFeeds(() => digestSources),
    });
    const { quiet, ring, events, status } = wireNotify({
      ctx,
      state,
      save,
      stops,
      digest,
      presenceMinutes: config.presenceMinutes,
      opts: o,
    });
    const terminal = { ...defaultPaneDeps, isLive: regView.isLive };
    const forms = createForms(ctx, {
      ...live,
      press: createPresser({ terminal }),
      asks: createAskWait(),
      type: (s, text) => typeLine(s, text, terminal),
      phoneTyping: (s, on) => ring.phoneTyping(s, on),
      pane: async (s) => {
        const r = await captureScreen(s, terminal);
        return r.ok ? r.text : null;
      },
      status,
      events,
      rawApi: bot.api,
      bumpMs: o.formBumpMs,
      moveGapMs: o.formMoveGapMs,
      now: o.formNow,
      file: `${o.stateDir}/forms.json`,
      isAlive: o.isAlive,
    });
    stops.push(() => forms.stop());
    onPosted = forms.posted;
    const screen = createScreen(ctx, {
      registry: regView,
      terminal,
      stop: (s, from) => quickLate(s, "s", from),
    });
    const stuck = createStuck(ctx, {
      registry: regView,
      terminal,
      status,
      events,
      ...o.stuck,
    });
    stops.push(() => stuck.stop());
    const { pc, files, diff, exportChat, desktop, resources } = wirePc({
      ctx,
      events,
      stops,
      fileRoots: config.fileRoots,
      chats: regView.liveChats,
      byPid: regView.byPid,
      opts: o,
    });
    const { presence, running, stats, control, mir, costs, caps } = wireChat({
      ctx,
      state,
      save,
      stops,
      events,
      status,
      ring,
      sendInTopic: topicSend.sendInTopic,
      posted: forms.posted,
      registry: regView,
      terminal,
      allowFrom,
      caps: {
        chatUsd: config.costCapChatUsd,
        dayUsd: config.costCapDayUsd,
      },
      opts: o,
    });
    const cbs = createCallbacks(ctx, {
      allowFrom,
      dialogShows: (s, sets) => paneShows(s, sets),
      forms,
      screen,
      pc,
      ...live,
      status,
      events,
      quiet: {
        apply: (arg) => applyQuiet(quiet, arg, Date.now(), true),
      },
      quick: {
        act: (s, a, from) => quickLate(s, a, from),
        capStop: caps.session,
        peek: (mid) => mir.peekDiff(mid),
        diff: (t) => diff.send(t),
      },
    });
    stops.push(() => cbs.stop());
    digestSources = { forms, cbs, status };
    const { reg, permwatch, sessions } = await wireSession({
      ctx,
      state,
      save,
      stops,
      digest,
      ownership,
      status,
      topics,
      events,
      topicSend,
      forms,
      cbs,
      stuck,
      chat: { mir, ring, stats, costs, caps, control },
      mirror: mir,
      stats,
      terminal,
      refuse,
      startedAt,
      dropPermwatch: (s) => dropPermwatch(s),
      onRegistry: (r) => {
        registry = r;
      },
      onPermwatch: (p) => {
        dropPermwatch = p.drop;
        paneShows = p.showsEach;
      },
      opts: o,
    });
    attach(sessions);

    // Esc ends the turn without a final: all the turn state closes here. Not the agents' turnEnd/final (a real final only), nor
    // presence.stop(s, true): mirror's final and sessions' prompt/final keep their own subsets (grace window, calls made before).
    const turnEnded = (s: Session) => {
      presence.stop(s);
      status.idle(s);
      control.turnEnded(s); // a queued /model etc. is typed once the pane is clear
      permwatch.turnEnded(s); // F-10 (D-173): pending permission buttons close once the pane is idle
    };
    const inbound = wireInbound({
      ctx,
      bot,
      state,
      save,
      allowFrom,
      registry: reg,
      topics,
      status,
      forms,
      cbs,
      inboxDir: paths.inbox,
      config,
      caps: { chatUsd: config.costCapChatUsd, dayUsd: config.costCapDayUsd },
      mir,
      costs,
      presence: {
        received: (id, s) => presence.received(id, s),
        stop: turnEnded,
        isActive: running,
      },
      svc: {
        ring,
        quiet,
        digest,
        screen,
        pc,
        files,
        diff,
        exportChat,
        resources,
        desktop,
        terminal,
      },
      control,
      opts: o,
    });
    quickLate = inbound.quick;
    outbox.start();

    polling = pollLoop(bot, {
      backoff,
      sleep,
      isStopping: () => stopping,
      onFatal: o.onFatal,
    });
  } catch (e) {
    clearInterval(cleanupTimer);
    await socket.stop();
    for (const f of stops.reverse()) f();
    await outbox?.stop();
    queue?.stop(); // a failed start must not leave services or the paced queue's timers behind
    throw e;
  }

  let stopped: Promise<void> | undefined;
  return {
    stop() {
      stopped ??= (async () => {
        stopping = true;
        wake.abort();
        clearInterval(cleanupTimer);
        await bot.stop().catch(() => {});
        await polling;
        await socket.stop();
        for (const f of stops.reverse()) f();
        await drainOutbox(outbox as Outbox, topics, queue);
      })();
      return stopped;
    },
  };
}
