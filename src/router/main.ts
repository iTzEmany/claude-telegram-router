import { socketPath, stateDir } from "../shared/paths.ts";
import { loadAccess, loadRouterConfig, loadToken } from "./config.ts";
import { errorFields, log } from "./log.ts";
import { startRouter } from "./router.ts";

try {
  const dir = stateDir(process.env);
  const token = loadToken(dir);
  const config = loadRouterConfig(dir);
  const allowFrom = loadAccess(dir)?.allowFrom ?? [];
  const exit = (code: number) =>
    router.stop().finally(() => process.exit(code));
  const router = await startRouter({
    stateDir: dir,
    socketPath: socketPath(process.env),
    token,
    config,
    allowFrom,
    // Tests and development only, never in user docs; grammY refuses a trailing slash.
    apiRoot:
      process.env.TELEGRAM_ROUTER_API_ROOT?.replace(/\/+$/, "") || undefined,
    sleepWatch: true,
    onFatal: () => void exit(1),
  });
  log("router.started", {
    configured: config !== null,
    chat: config?.groupChatId,
    allowed: allowFrom.length,
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => void exit(0));
} catch (e) {
  log("router.start_failed", errorFields(e));
  process.exit(1);
}
