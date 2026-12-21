import type { ApiClientOptions, Bot } from "grammy";
import type { RouterConfig } from "./config.ts";
import type { Run } from "./desktop.ts";
import type { PcDeps } from "./pc.ts";
import type { Session } from "./registry.ts";

export type RouterOptions = {
  stateDir: string;
  socketPath: string;
  token: string;
  config: RouterConfig | null;
  allowFrom: string[];
  client?: ApiClientOptions; // tests pass the fake's
  apiRoot?: string; // TELEGRAM_ROUTER_API_ROOT (tests and development only); default https://api.telegram.org
  botInfo?: Bot["botInfo"];
  fetch?: typeof fetch; // inbox downloads
  graceMs?: number;
  perMinute?: number;
  statsEditMs?: number;
  status?: { debounceMs?: number; dashboardMs?: number; reminderMs?: number }; // tests
  stuck?: { everyMs?: number; afterMs?: number; now?: () => number }; // tests
  pc?: PcDeps; // tests: fake /proc roots and clocks for /pc and its alerts
  sleepWatch?: boolean; // the pre-suspend watcher (helpers/desktop.py sleep-watch): main.ts turns it on, tests never spawn it
  desktop?: { run?: Run; picturesDir?: () => string; now?: () => number }; // tests: /schermo helper and pictures dir
  exportChat?: { projectsRoot?: string }; // tests: never the host's ~/.claude/projects
  resources?: { lockDir?: string; isAlive?: (pid: number) => boolean }; // tests: never the host's device locks
  formNow?: () => number; // tests: clock for the 48 h limit
  formMoveGapMs?: number; // min time between two moves of one form (default 10 s)
  formBumpMs?: number; // debounce of the open form's move to the bottom (default 1500)
  presence?: { everyMs?: number; graceMs?: number }; // tests
  permwatch?: {
    intervalMs?: number;
    capture?: (s: Session) => Promise<string | undefined>;
  }; // tests: fake pane capture
  isAlive?: (pid: number) => boolean;
  pollBackoffMs?: (attempt: number) => number;
  inboxCleanup?: { now?: () => number; everyMs?: number }; // tests
  restartRun?: (argv: string[]) => Promise<number>; // tests: a fake systemctl runner (never the real one)
  onFatal?: () => void; // polling cannot continue: the owner should stop and exit non-zero
};
