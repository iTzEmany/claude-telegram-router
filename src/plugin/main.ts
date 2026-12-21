/**
 * Entry point of the tgrouter channel plugin (stdio MCP server).
 *
 * Derived from the shutdown handling of the official Telegram channel plugin
 * (claude-plugins-official/telegram 0.0.7, server.ts), Apache-2.0.
 * Changes: the router client replaces the Telegram code.
 * Nothing goes to stdout (it is the MCP channel); diagnostics go to stderr without message text.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { socketPath } from "../shared/paths.ts";
import { createRouterClient, helloFromEnv } from "./client.ts";
import {
  channelNotification,
  connectedOnce,
  createMcpServer,
  permissionNotification,
} from "./server.ts";

const notify = (n: { method: string; params: Record<string, unknown> }) =>
  mcp.notification(n).catch((e: unknown) => {
    console.error(
      `tgrouter: notification failed: ${e instanceof Error ? e.name : "error"}`,
    );
  });

const client = createRouterClient({
  socketPath: socketPath(process.env),
  hello: helloFromEnv(process.env, process.cwd(), process.ppid),
  retryMs: Number(process.env.TGROUTER_RETRY_MS) || 5000,
  events: {
    onInbound: (content, meta) =>
      void notify(channelNotification(content, meta)),
    onPermission: (request_id, behavior) =>
      void notify(permissionNotification(request_id, behavior)),
    onConnected: connectedOnce((n) => void notify(n)),
  },
});
const mcp = createMcpServer(client);

let shuttingDown = false;
async function shutdown(): Promise<never> {
  if (!shuttingDown) {
    shuttingDown = true;
    await client.bye().catch(() => {});
  }
  process.exit(0);
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.stdout.on("error", shutdown); // EPIPE: Claude Code is gone
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await mcp.connect(new StdioServerTransport());
client.start(); // after connect: the router never delays MCP startup
