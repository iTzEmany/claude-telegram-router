import { z } from "zod";

export const PROTOCOL_VERSION = 1;
// sendDocument: 51 380 224 bytes accepted, 52 428 801 refused with 413 (spike 2026-12-08, docs/gotchas.md).
export const UPLOAD_MAX_BYTES = 50_000_000;
// Bot API getFile limit per docs (unverified).
export const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const MAX_LINE_BYTES = 1024 * 1024;
export const TOOL_NAMES = [
  "reply",
  "react",
  "edit_message",
  "download_attachment",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const format = z
  .enum(["text", "markdownv2"])
  .optional()
  .describe(
    "Rendering mode. 'markdownv2' enables Telegram formatting (bold, italic, code, links). Caller must escape special chars per MarkdownV2 rules. Default: 'text' (plain, no escaping needed).",
  );

export const MILESTONE_KINDS = [
  "pr",
  "ci_red",
  "merged",
  "phase",
  "blocked",
] as const;
export const MILESTONE_MAX_TEXT = 300;

// Tool arguments: same shape and descriptions as the official plugin's inputSchema.
export const toolArgs = {
  reply: z.object({
    chat_id: z.string(),
    text: z.string(),
    reply_to: z
      .string()
      .optional()
      .describe(
        "Message ID to thread under. Use message_id from the inbound <channel> block.",
      ),
    files: z
      .array(z.string())
      .optional()
      .describe(
        "Absolute file paths to attach. Images send as photos (inline preview); other types as documents. Max 50MB each.",
      ),
    format,
    milestone: z
      .object({
        kind: z.enum(MILESTONE_KINDS),
        text: z.string().min(1).max(MILESTONE_MAX_TEXT),
      })
      .optional()
      .describe(
        "Mark this reply as a /pilot milestone: the router posts «🏁 <text>» (plain text, from milestone.text) and decides whether it rings; a different `text` or `files` are then also sent as a normal reply.",
      ),
  }),
  react: z.object({
    chat_id: z.string(),
    message_id: z.string(),
    emoji: z.string(),
  }),
  edit_message: z.object({
    chat_id: z.string(),
    message_id: z.string(),
    text: z.string(),
    format,
  }),
  download_attachment: z.object({
    file_id: z.string().describe("The attachment_file_id from inbound meta"),
  }),
} satisfies Record<ToolName, z.ZodType>;

export type ToolArgs = { [K in ToolName]: z.infer<(typeof toolArgs)[K]> };

// Adapted from the official plugin: chat_id and message ids are only those of this chat's topic.
export const toolDescriptions: Record<ToolName, string> = {
  reply:
    "Reply on Telegram in this chat's topic. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) for threading, and files (absolute paths) to attach images or documents (a file over 50 MB is skipped and named in the result; text and the other files still go). Optionally pass milestone {kind: pr|ci_red|merged|phase|blocked, text} (at most 300 characters) only for /pilot progress milestones (PR opened, CI red, CI green and PR merged, phase done, blocked): the router then posts «🏁 text» and decides whether it rings; a different reply text or files are also sent as a normal reply.",
  react:
    "Add an emoji reaction to a message of this chat's topic. Telegram only accepts a fixed whitelist (👍 👎 ❤ 🔥 👀 🎉 etc) — non-whitelisted emoji will be rejected.",
  download_attachment:
    "Download a file attachment from a Telegram message to the local inbox. Use when the inbound <channel> meta shows attachment_file_id. Returns the local file path ready to Read. Telegram caps bot downloads at 20MB.",
  edit_message:
    "Edit a message the bot previously sent in this chat's topic. Useful for interim progress updates. Edits don't trigger push notifications — send a new reply when a long task completes so the user's device pings.",
};

// plugin -> router
const NO_CTL = /^[^\p{Cc}]+$/u;
export const helloSchema = z.object({
  type: z.literal("hello"),
  v: z.literal(1),
  claudePid: z.number().int().positive(),
  sessionId: z.string().max(128).optional(),
  projectDir: z.string().startsWith("/").max(4096).regex(NO_CTL),
  tmuxSocket: z.string().startsWith("/").max(4096).regex(NO_CTL).optional(),
  tmuxPane: z
    .string()
    .regex(/^%\d+$/)
    .max(32)
    .optional(),
});
export const toolCallSchema = z.object({
  type: z.literal("tool"),
  id: z.string().min(1).max(64),
  name: z.enum(TOOL_NAMES),
  args: z.unknown(),
});
export const byeSchema = z.object({ type: z.literal("bye") });
// hook -> router, fire-and-forget: no hello, no reply
export const mirrorSchema = z.object({
  type: z.literal("mirror"),
  v: z.literal(1),
  claudePid: z.number().int().positive(),
  kind: z.enum([
    "progress",
    "final",
    "prompt",
    "peer",
    "status",
    "agent_start",
    "agent_stop",
  ]),
  text: z.string().max(200_000), // raw Markdown (progress/final; "" = a final without text), the typed prompt, or a chat-to-chat copy
  dir: z.enum(["out", "in"]).optional(), // peer: sent to / received from another chat
  name: z.string().max(200).optional(), // peer: the other chat's topic name
  replyTo: z.number().int().positive().optional(), // final: message_id of the owner's message that started the turn (R-67)
  tool: z
    .string()
    .max(64)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
    .regex(/^[^\x00-\x1f\x7f]*$/)
    .optional(), // status: the tool just used (R-43), text is ""
  agentId: z.string().min(1).max(64).optional(), // agent_start / agent_stop (R-93): the subagent's id
  description: z
    .string()
    .max(60)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
    .regex(/^[^\x00-\x1f\x7f]*$/)
    .optional(), // agent_start: the Agent call's description, else the agent type; text is ""
  edited: z.boolean().optional(), // final: the turn edited files, so the final carries «📄 diff»
  peerTurn: z.boolean().optional(), // final of a turn started by a peer message: posted silently (D-121)
  parts: z
    .array(
      z.object({
        html: z.string().max(16_384), // Telegram HTML of one chunk
        plain: z.string().max(4_000), // same chunk as raw text (fallback when HTML is refused)
      }),
    )
    .max(100)
    .default([]),
});
// hook -> router, fire-and-forget: a native AskUserQuestion dialog opened (`question`) or ended (`question_end`)
const questionsField = z
  .array(
    z.object({
      question: z.string().max(2000),
      header: z.string().max(200),
      multiSelect: z.boolean(),
      options: z
        .array(
          z.object({
            label: z.string().max(500),
            description: z.string().max(2000).optional(),
          }),
        )
        .min(1)
        .max(8),
    }),
  )
  .min(1)
  .max(8);
export const questionSchema = z.object({
  type: z.literal("question"),
  v: z.literal(1),
  claudePid: z.number().int().positive(),
  toolUseId: z.string().min(1).max(128),
  questions: questionsField,
});
export type WireQuestions = z.infer<typeof questionsField>;
// hook -> router, first line of a connection that stays open: the PermissionRequest hook waits for the answer
// (docs/architecture.md, native questions). `question_taken`: the decision was written to stdout.
export const questionWaitSchema = z
  .object({
    type: z.literal("question_wait"),
    v: z.literal(1),
    claudePid: z.number().int().positive(),
    questions: questionsField,
  })
  .strict();
export const questionTakenSchema = z
  .object({ type: z.literal("question_taken"), v: z.literal(1) })
  .strict();
export const questionEndSchema = z
  .object({
    type: z.literal("question_end"),
    v: z.literal(1),
    claudePid: z.number().int().positive(),
    toolUseId: z.string().min(1).max(128),
    answers: z.record(z.string().max(2000), z.string().max(20_000)).optional(),
    rejected: z.literal(true).optional(),
    late: z.literal(true).optional(), // found in the transcript after the fact: may belong to an older dialog
  })
  .refine(
    (m) =>
      (m.answers !== undefined) !== (m.rejected !== undefined) &&
      Object.keys(m.answers ?? {}).length <= 8,
    "exactly one of answers (≤ 8) or rejected",
  );
// status line -> router, fire-and-forget like `mirror`: the session's cost, tokens and context share
export const statsSchema = z.object({
  type: z.literal("stats"),
  v: z.literal(1),
  claudePid: z.number().int().positive(),
  costUsd: z.number().nonnegative().max(1e6),
  tokens: z.number().int().nonnegative().max(1e13),
  contextPct: z.number().min(0).max(100).nullable(),
  windowSize: z.number().int().positive().nullable(),
  model: z.string().max(100).optional(), // status line `model.id` (old hooks omit it)
  sessionId: z.string().min(1).max(100).optional(), // status line `session_id` (old hooks omit it)
});
// plugin -> router: Claude Code's permission prompt, relayed after hello (session = the connection's)
export const permissionRequestSchema = z.object({
  type: z.literal("permission_request"),
  request_id: z.string().min(1).max(64),
  tool_name: z.string().max(200),
  description: z.string().max(4000),
  input_preview: z.string().max(20_000),
  resent: z.boolean().optional(), // sent again after a reconnect: the router posts it only if its dialog is still on the pane
});
// CLI -> router: no hello, one answer (`status_result`) per query
export const statusSchema = z.object({
  type: z.literal("status"),
  v: z.literal(1),
  claudePid: z.number().int().positive(),
});
// CLI -> router: no hello, one answer (`admin_status_result`)
export const adminStatusSchema = z.object({
  type: z.literal("admin_status"),
  v: z.literal(1),
});
export const pluginMessageSchema = z.discriminatedUnion("type", [
  helloSchema,
  toolCallSchema,
  byeSchema,
  mirrorSchema,
  questionSchema,
  questionEndSchema,
  questionWaitSchema,
  questionTakenSchema,
  statsSchema,
  permissionRequestSchema,
  statusSchema,
  adminStatusSchema,
]);
export type Hello = z.infer<typeof helloSchema>;
export type ToolCall = z.infer<typeof toolCallSchema>;
export type PluginMessage = z.infer<typeof pluginMessageSchema>;

// router -> plugin
export const welcomeSchema = z.object({
  type: z.literal("welcome"),
  topicName: z.string(),
  threadId: z.number().int().positive(),
  chatId: z.string(),
});
export const inboundSchema = z.object({
  type: z.literal("inbound"),
  content: z.string(),
  meta: z.record(z.string(), z.string()),
});
export const resultSchema = z.discriminatedUnion("ok", [
  z.object({
    type: z.literal("result"),
    id: z.string(),
    ok: z.literal(true),
    text: z.string(),
  }),
  z.object({
    type: z.literal("result"),
    id: z.string(),
    ok: z.literal(false),
    error: z.string(),
  }),
]);
export const refusedSchema = z.object({
  type: z.literal("refused"),
  reason: z.string(),
});
// router -> plugin: the owner's verdict from the topic's buttons
export const permissionSchema = z.object({
  type: z.literal("permission"),
  request_id: z.string().min(1).max(64),
  behavior: z.enum(["allow", "deny"]),
});
export const statusResultSchema = z.object({
  type: z.literal("status_result"),
  topicName: z.string().nullable(),
});
// Names and numbers only: never message text.
export const adminStatusResultSchema = z.object({
  type: z.literal("admin_status_result"),
  state: z.enum(["starting", "unconfigured", "running"]),
  startedAt: z.number(),
  version: z.string(),
  sessions: z.array(
    z.object({
      topicName: z.string().nullable(),
      project: z.string(),
      claudePid: z.number(),
      startedAt: z.number(),
      lastActivity: z.number(),
      live: z.boolean(),
    }),
  ),
  lastErrors: z.array(z.object({ ts: z.number(), event: z.string() })),
});
// router -> hook (question_wait connection): indexes, never labels
export const questionAnswerSchema = z
  .object({
    type: z.literal("question_answer"),
    answers: z
      .array(
        z.discriminatedUnion("kind", [
          z.object({
            kind: z.literal("options"),
            idx: z.array(z.number().int().nonnegative()).max(8),
          }),
          z.object({ kind: z.literal("other"), text: z.string().max(2000) }),
        ]),
      )
      .min(1)
      .max(8),
  })
  .strict();
export const questionDenySchema = z
  .object({ type: z.literal("question_deny") })
  .strict();
export const questionCloseSchema = z
  .object({ type: z.literal("question_close") })
  .strict();
export const routerMessageSchema = z.union([
  welcomeSchema,
  inboundSchema,
  resultSchema,
  refusedSchema,
  permissionSchema,
  statusResultSchema,
  adminStatusResultSchema,
  questionAnswerSchema,
  questionDenySchema,
  questionCloseSchema,
]);
export type RouterMessage = z.infer<typeof routerMessageSchema>;

export function encode(msg: PluginMessage | RouterMessage): string {
  return `${JSON.stringify(msg)}\n`;
}

// Never throws; bad lines are reported via onError and dropped.
// Work is linear: "\n" is searched only in the new chunk, memory stays <= MAX_LINE_BYTES.
export function createLineDecoder(
  onError: (reason: string) => void,
): (chunk: string | Uint8Array) => unknown[] {
  const td = new TextDecoder();
  let buf = "";
  let bytes = 0;
  let skipping = false; // inside an overlong line already reported

  return (chunk) => {
    const out: unknown[] = [];
    const s =
      typeof chunk === "string" ? chunk : td.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const i = s.indexOf("\n", start);
      const seg = s.slice(start, i < 0 ? s.length : i);
      if (!skipping) {
        bytes += Buffer.byteLength(seg);
        if (bytes > MAX_LINE_BYTES) {
          onError("line too long");
          skipping = true;
          buf = "";
        } else buf += seg;
      }
      if (i < 0) break;
      if (!skipping && buf.trim() !== "") {
        try {
          out.push(JSON.parse(buf));
        } catch {
          onError("invalid JSON");
        }
      }
      buf = "";
      bytes = 0;
      skipping = false;
      start = i + 1;
    }
    return out;
  };
}

export function parsePluginMessage(x: unknown): PluginMessage | null {
  const r = pluginMessageSchema.safeParse(x);
  return r.success ? r.data : null;
}

export function parseRouterMessage(x: unknown): RouterMessage | null {
  const r = routerMessageSchema.safeParse(x);
  return r.success ? r.data : null;
}
