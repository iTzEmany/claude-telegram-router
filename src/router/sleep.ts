// Pre-suspend alert (R-75): runs `helpers/desktop.py sleep-watch`, which holds a logind delay inhibitor.
// Line protocol: helper -> `sleep` / `resume`; router -> `ack` once the alert is sent (the helper releases at 4 s anyway).
import { escapeHtml } from "../shared/text.ts";
import { codeFields, log } from "./log.ts";

export type SpawnLike = {
  stdin: { write(s: string): unknown; end(): unknown };
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
};

const ACK_MAX_MS = 3000;
const BACKOFF_MIN_MS = 5000;
const BACKOFF_MAX_MS = 600_000;
const STABLE_MS = 60_000; // ran at least this long: the next failure starts the backoff over

export function createSleep(deps: {
  helperPath: string;
  /** `priority`: goes ahead of the queued messages (the PC is about to sleep). */
  notify: (html: string, o?: { priority?: boolean }) => Promise<void>;
  chats: () => { topicName: string | null }[];
  spawn?: (argv: string[]) => SpawnLike;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}) {
  const spawn =
    deps.spawn ??
    ((argv: string[]) =>
      // long-lived: inhibitor child held for the sleep block, killed by the service
      Bun.spawn(argv, {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      }) as unknown as SpawnLike);
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    deps.clearTimer ??
    ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let proc: SpawnLike | undefined;
  let running = false;
  let stopped = true;
  let retry: unknown;
  let backoff = BACKOFF_MIN_MS;
  let announced = false; // one alert per PrepareForSleep, until `resume`

  async function onSleep(p: SpawnLike) {
    const names = deps
      .chats()
      .flatMap((c) => (c.topicName ? [escapeHtml(c.topicName)] : []));
    const html = `💤 il PC va in sospensione\n${
      names.length ? `Chat attive: ${names.join(", ")}` : "Nessuna chat attiva"
    }`;
    let t: unknown;
    const cap = new Promise<void>((r) => {
      t = setTimer(r, ACK_MAX_MS);
    });
    await Promise.race([
      deps
        .notify(html, { priority: true })
        .catch((e) => log("sleep_error", codeFields(e))),
      cap,
    ]);
    clearTimer(t);
    try {
      p.stdin.write("ack\n");
    } catch {
      // helper gone: nothing to release
    }
  }

  async function readLines(p: SpawnLike) {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of p.stdout) {
      buf += dec.decode(chunk, { stream: true });
      let i = buf.indexOf("\n");
      while (i >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === "sleep" && !announced) {
          announced = true;
          void onSleep(p);
        } else if (line === "resume") announced = false;
        else if (line === "lock-lost" && proc === p) {
          // the helper has no delay lock any more and exits: same as an exit (restart with backoff)
          running = false;
          p.kill();
        }
        i = buf.indexOf("\n");
      }
    }
  }

  function launch() {
    retry = undefined;
    if (stopped) return;
    const startedAt = now();
    let p: SpawnLike;
    try {
      p = spawn(["python3", "-I", deps.helperPath, "sleep-watch"]);
    } catch (e) {
      log("sleep_error", codeFields(e));
      return schedule();
    }
    proc = p;
    running = true;
    announced = false;
    void readLines(p).catch(() => {});
    void p.exited
      .catch(() => -1)
      .then((code) => {
        if (proc !== p) return;
        proc = undefined;
        running = false;
        if (stopped) return;
        log("sleep.helper_exit", { code });
        if (now() - startedAt >= STABLE_MS) backoff = BACKOFF_MIN_MS;
        schedule();
      });
  }

  function schedule() {
    if (stopped || retry !== undefined) return;
    retry = setTimer(launch, backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      launch();
    },
    stop() {
      stopped = true;
      if (retry !== undefined) clearTimer(retry);
      retry = undefined;
      const p = proc;
      proc = undefined;
      running = false;
      if (!p) return;
      try {
        p.stdin.end(); // the helper releases its lock and exits
      } catch {}
      p.kill();
    },
    /** True while the helper runs (so `/pc` can say «non attivo»). */
    active: () => running,
  };
}
