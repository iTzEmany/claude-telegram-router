// Peak RSS of the outbox restart load + initial compaction on a ~80 MB synthetic journal. Not part of `bun test`.
// Usage: bun scripts/bench-journal.ts [MB=80]   (the child run is `bun scripts/bench-journal.ts --child <dir>`)
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api } from "grammy";
import { createOutbox } from "../src/router/outbox.ts";
import { createPacedQueue } from "../src/router/queue.ts";

const line = (r: unknown) => {
  const json = JSON.stringify(r);
  return `${Bun.hash.crc32(json).toString(16).padStart(8, "0")} ${json}\n`;
};
const vmhwm = () =>
  Number(
    /VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))?.[1],
  ) / 1024;

if (process.argv[2] === "--child") {
  const dir = process.argv[3] as string;
  const queue = createPacedQueue({ perMinute: 10_000 });
  const t0 = performance.now();
  const box = createOutbox({
    dir,
    api: {} as Api,
    queue,
    groupChatId: -100,
    onGone: async () => null,
    timers: { set: () => 0, clear: () => {} }, // nothing is sent: the load + compaction is all that runs
  });
  const ms = Math.round(performance.now() - t0);
  console.log(
    JSON.stringify({
      peakRssMB: Math.round(vmhwm()),
      loadMs: ms,
      journalMB: Math.round(statSync(join(dir, "journal.jsonl")).size / 1e6),
    }),
  );
  await box.stop();
  queue.stop();
  process.exit(0);
}

const mb = Number(process.argv[2] ?? 80);
const root = mkdtempSync(join(tmpdir(), "bj-"));
const dir = join(root, "outbox");
mkdirSync(dir, { recursive: true });
const fd = openSync(join(dir, "journal.jsonl"), "w");
const text = "x".repeat(2000);
for (let seq = 1; statSync(join(dir, "journal.jsonl")).size < mb * 1e6; ) {
  let batch = "";
  for (let i = 0; i < 2000; i++, seq++) {
    const item = {
      seq,
      pid: 1,
      thread: 7,
      kind: "final",
      op: { m: "send", text },
      at: 1,
    };
    batch += line({ t: "put", item });
    if (seq % 4 !== 0) batch += line({ t: "done", seq, mid: seq }); // a quarter stays live
  }
  writeSync(fd, batch);
}
closeSync(fd);
try {
  const p = Bun.spawnSync(["bun", import.meta.path, "--child", dir], {
    stdout: "pipe",
    stderr: "inherit",
  });
  console.log(`bun ${Bun.version}:`, p.stdout.toString().trim());
} finally {
  rmSync(root, { recursive: true, force: true });
}
