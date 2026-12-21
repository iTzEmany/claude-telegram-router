import { realpathSync } from "node:fs";
import { homedir } from "node:os";

/** `$HOME` first: Bun caches os.homedir(), so a changed env would be ignored. */
export const home = (): string => process.env.HOME || homedir();

export const realOrNull = (p: string): string | null => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

export function socketPath(env: Record<string, string | undefined>): string {
  const x = env.XDG_RUNTIME_DIR;
  const dir = x?.startsWith("/") ? x : `/run/user/${process.getuid?.() ?? 0}`;
  return `${dir}/telegram-router.sock`;
}

export function stateDir(env: Record<string, string | undefined>): string {
  const d = env.TELEGRAM_ROUTER_STATE_DIR;
  if (d) {
    if (!d.startsWith("/"))
      throw new Error(
        `TELEGRAM_ROUTER_STATE_DIR must be an absolute path (got "${d}"; "~" is not expanded)`,
      );
    return d;
  }
  if (!env.HOME) throw new Error("HOME or TELEGRAM_ROUTER_STATE_DIR required");
  return `${env.HOME}/.claude/channels/telegram`;
}

export function statePaths(dir: string) {
  return {
    env: `${dir}/.env`,
    access: `${dir}/access.json`,
    routerConfig: `${dir}/router.json`,
    state: `${dir}/state.json`,
    inbox: `${dir}/inbox`,
  };
}
