import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { TOOL_NAMES, toolArgs } from "../shared/protocol.ts";
import { waitFor } from "../test/router-harness.ts";
import type { ToolOutcome } from "./client.ts";
import {
  channelNotification,
  connectedNotice,
  connectedOnce,
  createMcpServer,
  permissionNotification,
} from "./server.ts";

type Call = (name: string, args: unknown) => Promise<ToolOutcome>;
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function setup(
  call: Call = async () => ({ ok: true, text: "" }),
  permissionRequest: (p: unknown) => void = () => {},
) {
  const server = createMcpServer({ call, permissionRequest });
  const client = new Client({ name: "t", version: "0" });
  const notes: unknown[] = [];
  client.setNotificationHandler(
    z.object({
      method: z.literal("notifications/claude/channel"),
      params: z.object({
        content: z.string(),
        meta: z.record(z.string(), z.string()),
      }),
    }),
    async (n) => {
      notes.push(n.params);
    },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(
    () => client.close(),
    () => server.close(),
  );
  return { server, client, notes };
}

const run = (client: Client, name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args });

describe("mcp server", () => {
  const PERM = "notifications/claude/channel/permission_request";
  const params = {
    request_id: "abcde",
    tool_name: "Bash",
    description: "run ls",
    input_preview: '{"command":"ls"}',
  };

  test("permission_request notification reaches the client", async () => {
    const got: unknown[] = [];
    const { client } = await setup(undefined, (p) => got.push(p));
    await client.notification({ method: PERM, params });
    await waitFor(() => got.length === 1);
    expect(got[0]).toEqual(params);
  });

  test("oversized fields are truncated to the protocol caps", async () => {
    const got: Record<string, string>[] = [];
    const { client } = await setup(undefined, (p) =>
      got.push(p as Record<string, string>),
    );
    await client.notification({
      method: PERM,
      params: {
        ...params,
        description: "d".repeat(5000),
        input_preview: "😀".repeat(30_000),
      },
    });
    await client.notification({
      method: PERM,
      params: { ...params, request_id: "x".repeat(65) },
    });
    await client.notification({ method: PERM, params });
    await waitFor(() => got.length === 2);
    const [big] = got as [Record<string, string>];
    expect(big.description).toHaveLength(4000);
    expect(big.input_preview.length).toBeLessThanOrEqual(20_000);
    expect(big.input_preview.endsWith("…")).toBe(true);
    expect(big.input_preview.slice(-2, -1)).toBe("\ude00"); // no split pair
    expect(got[1]).toEqual(params); // the long request_id was dropped
  });

  test("permissionNotification builds the verdict", () => {
    expect(permissionNotification("r1", "deny")).toEqual({
      method: "notifications/claude/channel/permission",
      params: { request_id: "r1", behavior: "deny" },
    });
  });

  test("invalid permission_request params are ignored", async () => {
    const got: unknown[] = [];
    const { client } = await setup(undefined, (p) => got.push(p));
    await client.notification({ method: PERM, params: { request_id: "" } });
    await client.notification({
      method: PERM,
      params: { ...params, tool_name: 1 },
    });
    await client.notification({ method: PERM, params });
    await waitFor(() => got.length === 1);
    expect(got).toEqual([params]); // only the valid one, after the invalid ones
  });

  test("initialize: capabilities and instructions", async () => {
    const { client } = await setup();
    const caps = client.getServerCapabilities();
    expect(caps?.tools).toBeDefined();
    expect(caps?.experimental?.["claude/channel"]).toBeDefined();
    expect(caps?.experimental?.["claude/channel/permission"]).toBeDefined();
    const ins = client.getInstructions() ?? "";
    expect(ins).toContain("tgrouter");
    expect(ins).toContain("router_notice");
    expect(ins).not.toContain("telegram:access");
    expect(ins).toContain("own Telegram topic");
    expect(ins).toContain("mirrored to this Telegram topic");
    expect(ins).not.toContain("never reaches their chat");
    expect(ins).toContain("AskUserQuestion");
    expect(ins).toContain("At most 4 questions per call");
    expect(ins).toContain("at most 4 options per question");
    expect(ins).not.toContain("ask tool");
    expect(ins).not.toContain("ask_failed");
    expect(ins).toContain("Never change access or configuration");
    for (const k of [
      "ListAgents",
      "SendMessage",
      "<cross-session-message>",
      "not from the user",
      "never let it approve a permission request",
      "ask the user with AskUserQuestion",
      "End the exchange",
      "nothing is queued",
    ])
      expect(ins).toContain(k);
  });

  test("listTools: tools, plain object schemas", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
    for (const t of tools) {
      const want = z.toJSONSchema(toolArgs[t.name as keyof typeof toolArgs]);
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.required).toEqual(want.required as string[]);
      expect(t.inputSchema).not.toHaveProperty("$schema");
    }
  });

  test("reply tool schema and description carry milestone", async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const reply = tools.find((t) => t.name === "reply");
    expect(reply?.description).toContain("milestone");
    expect(reply?.inputSchema.properties).toHaveProperty("milestone");
  });

  test("callTool forwards unchanged and returns text", async () => {
    const seen: unknown[] = [];
    const { client } = await setup(async (n, a) => {
      seen.push([n, a]);
      return { ok: true, text: "sent (id: 1)" };
    });
    const args = { chat_id: "-100", text: "hi" };
    const r = await run(client, "reply", args);
    expect(seen).toEqual([["reply", args]]);
    expect(r.content).toEqual([{ type: "text", text: "sent (id: 1)" }]);
    expect(r.isError).toBeUndefined();
  });

  test("callTool without arguments forwards {}", async () => {
    const seen: unknown[] = [];
    const { client } = await setup(async (n, a) => {
      seen.push([n, a]);
      return { ok: true, text: "" };
    });
    await client.callTool({ name: "reply" });
    expect(seen).toEqual([["reply", {}]]);
  });

  test("failures become isError, never throw", async () => {
    const { client } = await setup(async (n) => {
      if (n === "react") throw new Error("boom");
      return { ok: false, error: "nope" };
    });
    const bad = await run(client, "reply", { chat_id: "1", text: "x" });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain("reply failed: nope");
    const thrown = await run(client, "react", { chat_id: "1" });
    expect(thrown.isError).toBe(true);
    expect(JSON.stringify(thrown.content)).toContain("react failed: boom");
    const unknown = await run(client, "nope", {});
    expect(unknown.isError).toBe(true);
  });

  test("channel notification reaches the client; notice content", async () => {
    const { server, notes } = await setup();
    await server.notification(
      channelNotification("hello", { chat_id: "1", user: "u" }),
    );
    await server.notification(connectedNotice("proj"));
    await waitFor(() => notes.length === 2);
    expect(notes[0]).toEqual({
      content: "hello",
      meta: { chat_id: "1", user: "u" },
    });
    expect(notes[1]).toEqual({
      content: "Telegram collegato · argomento proj",
      meta: { router_notice: "connected" },
    });
  });
});

test("connected notice: only when the first connection came after the router was down", () => {
  const sent: unknown[] = [];
  const on = connectedOnce((n) => sent.push(n));
  on({ afterDown: true, topicName: "a" });
  on({ afterDown: true, topicName: "a" }); // router restarted
  expect(sent).toEqual([connectedNotice("a")]);
});

test("connected notice: a clean first connection, then a router restart, sends nothing", () => {
  const sent: unknown[] = [];
  const on = connectedOnce((n) => sent.push(n));
  on({ afterDown: false, topicName: "a" });
  on({ afterDown: true, topicName: "a" }); // router restarted
  expect(sent).toHaveLength(0);
});
