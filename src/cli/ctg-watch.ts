// Confirms Claude Code's dev-channel warning for OUR channel only, by pressing Enter once.
// Anything uncertain (other dialog, extra channel, partial render) -> do nothing.
export const OUR_CHANNEL = "plugin:tgrouter@inline";

type Run = (argv: string[]) => Promise<{ code: number; stdout: string }>;

// The exact warning block (Claude Code 2.1.332, fixtures/dev-channel-warning*.txt), trimmed lines.
// Its two prose lines are compared joined with single spaces: Claude Code wraps them to the pane width.
const HEADER = "WARNING: Loading development channels";
const PROSE =
  "--dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet. Please use --channels to run a list of approved channels.";
const TAIL = [
  `Channels: ${OUR_CHANNEL}`,
  "❯ 1. I am using this for local development",
  "2. Exit",
  "Enter to confirm · Esc to cancel",
];

// From the header to the last non-blank line the screen must be exactly the warning:
// a second dialog below (trust, MCP approval) or a prompt makes it "not ours".
export function isOurWarning(pane: string): boolean {
  const lines = pane
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const start = lines.indexOf(HEADER);
  if (start < 0) return false;
  const rest = lines.slice(start + 1);
  const ch = rest.findIndex((l) => l.startsWith("Channels:"));
  if (ch < 1) return false;
  const prose = rest.slice(0, ch).join(" ").replace(/\s+/g, " ");
  const tail = rest.slice(ch);
  return (
    prose === PROSE &&
    tail.length === TAIL.length &&
    tail.every((l, i) => l === TAIL[i])
  );
}

const defaultRun: Run = async (argv) => {
  // long-lived: tmux watcher stream, ends with the CLI
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore" });
  const stdout = await new Response(p.stdout).text();
  return { code: await p.exited, stdout };
};

// target must be a tmux pane id (%N) created by bin/ctg: session names prefix-match and get reused.
// The pane exists when the watcher starts, so any failed capture means it is gone: stop.
export async function watch(opts: {
  tmux: string[];
  target: string;
  timeoutMs?: number;
  intervalMs?: number;
  hardCapMs?: number;
  run?: Run;
}): Promise<"confirmed" | "not-found"> {
  const {
    tmux,
    target,
    timeoutMs = 15000,
    intervalMs = 250,
    hardCapMs = 300000,
    run = defaultRun,
  } = opts;
  if (!/^[A-Za-z0-9_.:%-]+$/.test(target))
    throw new Error("invalid tmux target");
  const hardDeadline = Date.now() + hardCapMs;
  let left = timeoutMs; // time on the trust dialog (user is deciding) is not counted
  while (left > 0 && Date.now() < hardDeadline) {
    const r = await run([...tmux, "capture-pane", "-p", "-J", "-t", target]);
    if (r.code !== 0) return "not-found";
    if (isOurWarning(r.stdout)) {
      await run([...tmux, "send-keys", "-t", target, "Enter"]);
      return "confirmed";
    }
    if (!r.stdout.includes("Quick safety check:")) left -= intervalMs;
    await Bun.sleep(intervalMs);
  }
  return "not-found";
}

if (import.meta.main) {
  const [socket, target] = process.argv.slice(2);
  try {
    await watch({
      tmux: ["tmux", "-L", socket ?? "ctg"],
      target: target ?? "",
    });
  } catch (e) {
    console.error(`ctg-watch: ${e instanceof Error ? e.message : String(e)}`);
  }
  process.exit(0);
}
