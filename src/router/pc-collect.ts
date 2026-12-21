// `/pc` collection (R-73): disks, external commands and /proc readers. Every wait here is bounded.
import { readdir, readFile, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { runBounded } from "../shared/proc.ts";

const DEADLINE_MS = 2000;

export const text = (p: string) => readFile(p, "utf8").catch(() => undefined);
export const ls = (p: string) => readdir(p).catch(() => [] as string[]);

type DiskInfo = { free: number; total: number; dev: number } | null;
// statfs cannot be killed: one in-flight read per path, reused until it settles, so a dead mount
// costs one pool thread, not one per call.
const inflight = new Map<string, Promise<DiskInfo>>();

/** Races the disk read against the deadline; null = «non disponibile». */
export async function defaultDisk(
  path: string,
  ms = DEADLINE_MS,
  statfsFn: typeof statfs = statfs,
): Promise<DiskInfo> {
  let work = inflight.get(path);
  if (!work) {
    work = Promise.all([statfsFn(path), stat(path)])
      .then(
        ([f, s]): DiskInfo => ({
          free: f.bavail * f.bsize,
          total: f.blocks * f.bsize,
          dev: s.dev,
        }),
        () => null,
      )
      .finally(() => inflight.delete(path));
    inflight.set(path, work);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Rejects on non-zero exit or deadline; callers turn that into «nothing read». */
const run = (cmd: string[], ms: number) => runBounded(cmd, ms);

export const defaultNvidia = (ms = DEADLINE_MS, bin = "nvidia-smi") =>
  run(
    [bin, "--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
    ms,
  );

export async function defaultVitals(
  home: string,
  ms = DEADLINE_MS,
  bin = "gsettings",
): Promise<string[]> {
  const dir = join(
    home,
    ".local/share/gnome-shell/extensions/Vitals@CoreCoding.com/schemas",
  );
  if (!(await ls(dir)).length) return [];
  const out = await run(
    [
      bin,
      "--schemadir",
      dir,
      "get",
      "org.gnome.shell.extensions.vitals",
      "hot-sensors",
    ],
    ms,
  ).catch(() => "");
  return [...out.matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
}

export const cpuTimes = async (root: string) => {
  const f = (await text(join(root, "stat")))
    ?.split("\n")[0]
    ?.trim()
    ?.split(/\s+/)
    .slice(1)
    .map(Number);
  if (!f || f.length < 4 || f.some(Number.isNaN)) return undefined;
  return {
    total: f.reduce((a, b) => a + b, 0),
    idle: (f[3] ?? 0) + (f[4] ?? 0),
  };
};
