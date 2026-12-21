import { readStat, runBounded } from "../shared/proc.ts";
import type { Session } from "./registry.ts";

export type PaneDeps = {
  /** Runs argv (never a shell); resolves to stdout, rejects on non-zero exit or timeout. */
  run: (argv: string[], timeoutMs: number) => Promise<string>;
  procRoot: string;
};

const PANE_RE = /^%\d+$/;
const MAX_DEPTH = 64;

export const defaultPaneDeps: PaneDeps = {
  procRoot: "/proc",
  run: runBounded,
};

/** Whether the router may type into this session's pane at all (hello gave the pane, connection live). */
export function canType(
  s: Session,
): { ok: true } | { ok: false; reason: string } {
  if (!s.tmuxSocket || !s.tmuxPane)
    return { ok: false, reason: "no tmux pane known for this chat" };
  if (!s.conn) return { ok: false, reason: "chat not connected" };
  return { ok: true };
}

/** K-02: keys must never go to another pane: the pane's process is Claude Code or one of its ancestors. */
export async function verifyPane(
  s: Session,
  deps: PaneDeps = defaultPaneDeps,
): Promise<boolean> {
  if (!canType(s).ok || !s.tmuxSocket || !s.tmuxPane) return false;
  if (!PANE_RE.test(s.tmuxPane)) return false;
  let panePid: number;
  try {
    const out = await deps.run(
      [
        "tmux",
        "-S",
        s.tmuxSocket,
        "display-message",
        "-p",
        "-t",
        s.tmuxPane,
        "#{pane_pid}",
      ],
      1000,
    );
    if (!/^\d+\s*$/.test(out)) return false;
    panePid = Number(out);
  } catch {
    return false;
  }
  let pid: number | null = s.claudePid;
  for (let i = 0; i < MAX_DEPTH && pid !== null && pid > 1; i++) {
    if (pid === panePid) return true;
    pid = readStat(pid, deps.procRoot)?.ppid ?? null;
  }
  return false;
}
