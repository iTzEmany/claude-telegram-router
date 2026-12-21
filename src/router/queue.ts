export interface PacedQueue {
  /** `priority` jumps ahead of queued normal items (FIFO among priority ones); pacing is shared and unchanged. */
  push<T>(fn: () => Promise<T>, o?: { priority?: boolean }): Promise<T>;
  readonly size: number; // waiting + running
  stop(): void; // pending items reject with Error("queue stopped"); no new starts
}

type Item = {
  run: () => Promise<void>;
  cancel: () => void;
  priority: boolean;
};

// Caveats: a fn that never settles blocks the queue (bounded by the client timeout);
// pushing from inside a running fn and awaiting it deadlocks, by design.
// One FIFO: calls run one at a time in push order, at most `perMinute` STARTED per sliding window.
export function createPacedQueue(
  opts: {
    perMinute?: number;
    windowMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): PacedQueue {
  const perMinute = opts.perMinute ?? 20;
  const windowMs = opts.windowMs ?? 60_000;
  if (!(perMinute > 0) || !(windowMs > 0))
    throw new Error("perMinute and windowMs must be > 0");
  const now = opts.now ?? (() => performance.now()); // monotonic: immune to wall-clock jumps
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((r) => {
        setTimeout(r, ms).unref(); // never keeps the process alive
      }));
  let wake!: () => void;
  const woken = new Promise<void>((r) => {
    wake = r;
  });
  const items: Item[] = [];
  const starts: number[] = [];
  let draining = false;
  let stopped = false;
  let running = 0;

  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    while (!stopped && items.length > 0) {
      while (starts.length > 0 && now() - (starts[0] as number) >= windowMs)
        starts.shift();
      if (starts.length >= perMinute) {
        await Promise.race([
          sleep(windowMs - (now() - (starts[0] as number))),
          woken,
        ]);
        continue; // re-check: stop() may have run, the window slid
      }
      const item = items.shift() as Item;
      starts.push(now());
      running = 1;
      await item.run();
      running = 0;
    }
    draining = false;
  }

  return {
    push<T>(fn: () => Promise<T>, o?: { priority?: boolean }): Promise<T> {
      if (stopped) return Promise.reject(new Error("queue stopped"));
      return new Promise<T>((resolve, reject) => {
        const priority = o?.priority === true;
        const item: Item = {
          priority,
          run: () => Promise.resolve().then(fn).then(resolve, reject), // also catches a sync throw
          cancel: () => reject(new Error("queue stopped")),
        };
        const at = priority ? items.findIndex((i) => !i.priority) : -1;
        if (at < 0) items.push(item);
        else items.splice(at, 0, item);
        void drain();
      });
    },
    get size() {
      return items.length + running;
    },
    stop() {
      stopped = true;
      wake();
      for (const i of items.splice(0)) i.cancel();
    },
  };
}
