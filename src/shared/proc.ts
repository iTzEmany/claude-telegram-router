import { readFileSync, statSync } from "node:fs";

/** Channel argv element that marks one of our Claude Code processes. */
export const TGROUTER_MARKER = "plugin:tgrouter@inline";

/** Fields of /proc/<pid>/stat; comm may hold spaces and ")", so fields restart after the last ")". */
export function readStat(
  pid: number,
  procRoot = "/proc",
): { ppid: number; starttime: number; uid?: number } | null {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // f[0] = state (field 3)
    const ppid = Number(f[1]);
    const starttime = Number(f[19]); // field 22
    if (!Number.isInteger(ppid)) return null;
    let uid: number | undefined;
    try {
      uid = statSync(`${procRoot}/${pid}`).uid;
    } catch {}
    return { ppid, starttime, uid };
  } catch {
    return null;
  }
}

/** Whole argv elements only: a shell whose command text mentions the marker must not match. */
export function argvHasMarker(
  pid: number,
  marker: string,
  procRoot = "/proc",
): boolean {
  try {
    const argv = readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").split("\0");
    // a value may be `--flag=value` and/or a comma-separated channel list
    return argv.some((a) =>
      (a.startsWith("--") ? a.slice(a.indexOf("=") + 1) : a)
        .split(",")
        .some((x) => x.trim() === marker),
    );
  } catch {
    return false;
  }
}

/** Stdout as text, or null as soon as it passes `max` bytes. */
async function readCapped(
  s: ReadableStream<Uint8Array>,
  max: number,
  onOver: () => void,
): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const c of s) {
    total += c.length;
    if (total > max) {
      onOver(); // kill now: a child that ignores SIGPIPE would keep running
      return null;
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString();
}

/**
 * Runs argv (never a shell) with a hard deadline; code is -1 at the deadline (process group killed, output so far dropped).
 * opts.maxBytes: stdout over it kills the process and gives code -2; opts.env is added to the environment.
 */
export async function runCapture(
  argv: string[],
  timeoutMs: number,
  stderr: "pipe" | "ignore" = "pipe",
  opts: { env?: Record<string, string>; maxBytes?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  // deadline: killed by the timer below
  const p = Bun.spawn(argv, {
    stdout: "pipe",
    stderr,
    stdin: "ignore",
    detached: true, // own process group: a timeout kills the children too
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
  });
  const killGroup = () => {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {
      p.kill("SIGKILL");
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{
    code: number;
    stdout: string;
    stderr: string;
  }>((res) => {
    timer = setTimeout(() => {
      killGroup();
      res({ code: -1, stdout: "", stderr: "" });
    }, timeoutMs);
  });
  // A killed child's grandchildren may hold stdout open: settle on the deadline, not on EOF.
  try {
    return await Promise.race([
      Promise.all([
        opts.maxBytes === undefined
          ? new Response(p.stdout).text()
          : readCapped(p.stdout, opts.maxBytes, killGroup),
        stderr === "pipe" ? new Response(p.stderr).text() : "",
        p.exited,
      ]).then(([stdout, stderr, code]) => {
        if (stdout === null) {
          return { code: -2, stdout: "", stderr: "" };
        }
        return { code, stdout, stderr };
      }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves to stdout, rejects on non-zero exit or timeout. */
export async function runBounded(
  argv: string[],
  timeoutMs: number,
): Promise<string> {
  const r = await runCapture(argv, timeoutMs, "ignore");
  if (r.code === -1) throw new Error("timeout");
  if (r.code !== 0) throw new Error("command failed");
  return r.stdout;
}
