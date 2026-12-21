// Adapted from the official Claude Code Telegram plugin (claude-plugins-official/telegram 0.0.7),
// Copyright Anthropic, licensed under Apache-2.0 (see NOTICE, LICENSE).
// Changes: chunk() reduced to 'length' mode; assertSendable() became readSendable() (now in sendable.ts);
// tools run in the router, scoped to one session's topic; reply and edit_message go through the durable outbox.

import { basename, extname } from "node:path";
import type { ReactionTypeEmoji } from "grammy/types";
import {
  type RouterMessage,
  type ToolCall,
  toolArgs,
} from "../shared/protocol.ts";
import { cut } from "../shared/text.ts";
import type { RouterCtx } from "./context.ts";
import { firstLine } from "./digest.ts";
import type { Events } from "./events.ts";
import { errorFields, log, redact } from "./log.ts";
import type { Op, Result as OutResult } from "./outbox.ts";
import type { Session } from "./registry.ts";
import { readSendable, SendRefusal } from "./sendable.ts";

const CHUNK_LIMIT = 4096;
const PHOTO_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

const MILESTONE_WINDOW_MS = 60_000;
const lastRingAt = new WeakMap<Session, number>(); // memory only

type Result = Extract<RouterMessage, { type: "result" }>;

function chunk(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const head = cut(rest, limit);
    out.push(head);
    rest = rest.slice(head.length).replace(/^\n+/, "");
  }
  if (rest) out.push(rest);
  return out;
}

// The router's own state (token, access, state.json) must never leave through a tool; only inbox/ may.
// The file is opened once and everything (realpath, type, size, bytes) is taken from that fd, so a symlink
// repointed after the check cannot change what is uploaded; the Buffer also survives auto-retries.
type MilestoneKind = "pr" | "ci_red" | "merged" | "phase" | "blocked";
/** Milestone kind (protocol.ts) → R-100 ring kind; a new kind will not compile until it is mapped. */
const MILESTONE_RING: Record<
  MilestoneKind,
  "milestone_pr" | "milestone" | "milestone_blocked"
> = {
  pr: "milestone_pr",
  ci_red: "milestone",
  merged: "milestone",
  phase: "milestone",
  blocked: "milestone_blocked",
};

const msgId = (v: string): number => {
  if (!/^\d+$/.test(v)) throw new Error("message is not in this chat's topic");
  return Number(v);
};

export async function runTool(
  ctx: RouterCtx,
  s: Session,
  call: ToolCall,
  opts: {
    ackMs?: number;
    events: Events;
    now?: () => number;
  },
): Promise<Result> {
  const ackMs = opts.ackMs ?? 1500;
  const { events } = opts;
  const pid = s.claudePid; // for logs only; ownership is keyed by the session
  const fail = (error: string): Result => ({
    type: "result",
    id: call.id,
    ok: false,
    error: redact(error),
  });

  async function exec(): Promise<string> {
    const threadId = s.threadId;
    if (threadId === null) throw new Error("this chat has no topic yet");
    const parsed = toolArgs[call.name].safeParse(call.args);
    if (!parsed.success) {
      const fields = [
        ...new Set(
          parsed.error.issues.map((i) => i.path.join(".") || "(root)"),
        ),
      ];
      throw new Error(`invalid arguments: ${fields.join(", ")}`);
    }
    const a = parsed.data as Record<string, unknown>;
    // chat_id is ignored: every call goes to the session's own topic, and models often pass the user's DM id.
    const owned = (v: string): number => {
      const n = msgId(v);
      if (!ctx.ownership.hasMessage(s, n))
        throw new Error("message is not in this chat's topic");
      return n;
    };
    const send = <T>(fn: () => Promise<T>) => ctx.queue.push(fn);
    // Journaled before the tool waits on it: the item survives a crash or an outage (outbox spec 1).
    const put = (
      kind: "reply" | "edit",
      op: Op,
      silent = false,
      data?: Buffer,
    ) =>
      ctx.outbox.put({
        pid,
        thread: threadId,
        kind,
        op,
        silent,
        ...(data ? { data } : {}),
      }).done;
    const landed = async (p: Promise<OutResult>): Promise<number> => {
      const r = await p;
      if (r.ok) return r.mid as number;
      throw r.error ?? new Error(`not delivered (${r.why})`);
    };
    const replyParams = (replyTo?: number) =>
      replyTo !== undefined
        ? { reply_parameters: { message_id: replyTo } }
        : {};

    // R-104: «🏁 text» in the topic; the ring comes from R-100 by kind, one ringing milestone per chat per 60 s.
    // Put synchronously (journaled now); the returned promise records the send once it lands.
    const postMilestone = (
      m: { kind: MilestoneKind; text: string },
      replyTo?: number,
    ): Promise<string> => {
      const kind = MILESTONE_RING[m.kind];
      const at = (opts.now ?? Date.now)();
      let rings = events.rings(kind, s);
      // «bloccato» always rings (R-97), so it is not capped
      if (rings && kind !== "milestone_blocked") {
        if (at - (lastRingAt.get(s) ?? -Infinity) < MILESTONE_WINDOW_MS)
          rings = false;
      }
      const rang = rings && kind !== "milestone_blocked";
      const done = put(
        "reply",
        { m: "send", text: `🏁 ${m.text}`, extra: replyParams(replyTo) },
        !rings,
      );
      return landed(done).then((id) => {
        if (rang) lastRingAt.set(s, at); // only a send that landed uses the window
        ctx.ownership.addMessage(s, id);
        events.emit(kind, s, { text: m.text, messageId: id });
        return `sent (id: ${id})`;
      });
    };

    switch (call.name) {
      case "reply": {
        const r = a as {
          text: string;
          reply_to?: string;
          files?: string[];
          format?: string;
          milestone?: { kind: MilestoneKind; text: string };
        };
        const replyTo =
          r.reply_to !== undefined ? owned(r.reply_to) : undefined;
        const files = r.files ?? [];
        const skipped: string[] = [];
        // Read once here (all the checks on the open fd); the outbox stores the bytes, so a file deleted or
        // overwritten before delivery changes nothing.
        let room = ctx.outbox.room();
        const blobs = files.map((f, i) => {
          try {
            const data = readSendable(f, ctx.stateDir);
            room -= data.length;
            if (room < 0)
              throw new Error(
                "the outbox is full (50 MB of queued data): try again later",
              );
            return data;
          } catch (e) {
            if (e instanceof SendRefusal && e.reason === "large") {
              skipped.push(basename(f));
              return null;
            }
            throw new Error(`files[${i}]: ${(e as Error).message}`);
          }
        });
        const note = skipped
          .map((n) => `; non inviato, oltre 50 MB: ${n}`)
          .join("");
        // The milestone is posted first; the text and files go on as a normal reply unless they only repeat it.
        // Everything is put before the first await, so the whole call is journaled in order.
        let ms = "";
        let milestone: Promise<string> | undefined;
        if (r.milestone) {
          milestone = postMilestone(r.milestone, replyTo);
          if (
            files.length === 0 &&
            (r.text.trim() === "" || r.text.trim() === r.milestone.text.trim())
          )
            return milestone;
        }
        // handled now: a milestone rejecting while the parts are awaited is not an unhandled rejection
        let msFailed = false;
        const msOut = milestone?.then(
          (t) => `milestone ${t}; `,
          (e) => {
            msFailed = true;
            return `milestone failed: ${errorFields(e).error}; `;
          },
        );
        // Nothing to send: only oversize files and no text.
        if (
          r.text.trim() === "" &&
          files.length > 0 &&
          skipped.length === files.length
        )
          return `${milestone ? `milestone ${await milestone}; ` : ""}nothing sent${note}`;
        // Claude's answer through the tool is a final for the ring table (R-97, R-100)
        const silent = !events.rings("final", s);
        const chunks = chunk(r.text, CHUNK_LIMIT);
        const parts = [
          ...chunks.map((c, i) =>
            put(
              "reply",
              {
                m: "send",
                text: c,
                extra: {
                  ...(i === 0 ? replyParams(replyTo) : {}),
                  ...(r.format === "markdownv2"
                    ? { parse_mode: "MarkdownV2" }
                    : {}),
                },
              },
              silent,
            ),
          ),
          ...files.flatMap((f, i) =>
            blobs[i] === null
              ? []
              : [
                  put(
                    "reply",
                    {
                      m: "doc",
                      name: basename(f),
                      photo: PHOTO_EXTS.has(extname(f).toLowerCase()),
                      extra: replyParams(replyTo),
                    },
                    silent,
                    blobs[i] as Buffer,
                  ),
                ],
          ),
        ];
        const results = await Promise.all(parts);
        const ids: number[] = [];
        for (const x of results)
          if (x.ok && x.mid !== undefined) {
            ids.push(x.mid);
            ctx.ownership.addMessage(s, x.mid);
          }
        // after the parts are owned; a failed milestone is reported with what landed, never instead of it
        if (msOut) ms = await msOut;
        if (ids.length > 0)
          events.emit("final", s, {
            line: firstLine(r.text),
            messageId: ids.at(-1),
          });
        const bad = results.find((x) => !x.ok);
        if (msFailed || (bad && !bad.ok))
          throw new Error(
            `${ms}reply failed after ${ids.length} of ${parts.length} part(s) sent${bad && !bad.ok ? `: ${errorFields(bad.error ?? new Error(bad.why)).error}` : ""}`,
          );
        return `${
          ids.length === 1
            ? `${ms}sent (id: ${ids[0]})`
            : `${ms}sent ${ids.length} parts (ids: ${ids.join(", ")})`
        }${note}`;
      }
      case "react": {
        const r = a as { message_id: string; emoji: string };
        const id = owned(r.message_id);
        await send(() =>
          ctx.api.setMessageReaction(ctx.groupChatId, id, [
            { type: "emoji", emoji: r.emoji as ReactionTypeEmoji["emoji"] },
          ]),
        );
        return "reacted";
      }
      case "edit_message": {
        const r = a as { message_id: string; text: string; format?: string };
        const id = owned(r.message_id);
        // no sendIfGone: an edit of a vanished message is an error, never a new message (outbox spec 3)
        await landed(
          put("edit", {
            m: "edit",
            target: { mid: id },
            text: r.text,
            ...(r.format === "markdownv2"
              ? { extra: { parse_mode: "MarkdownV2" } }
              : {}),
          }),
        );
        return `edited (id: ${id})`;
      }
      case "download_attachment": {
        const fileId = (a as { file_id: string }).file_id;
        if (!ctx.ownership.hasFile(s, fileId))
          throw new Error("file is not in this chat's topic");
        return await ctx.downloader.download(fileId);
      }
    }
  }

  let acked = false;
  const done = exec().then(
    (text): Result => ({ type: "result", id: call.id, ok: true, text }),
    (e): Result => {
      if (!acked)
        log("tool.error", { name: call.name, pid, ...errorFields(e) });
      return fail(e instanceof Error ? e.message : String(e));
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => {
      acked = true;
      r(null);
    }, ackMs);
  });
  const first = await Promise.race([done, late]);
  clearTimeout(timer);
  if (first) return first;
  void done.then((r) => {
    if (!r.ok)
      log("tool.late_error", { name: call.name, pid, ...errorFields(r.error) });
  });
  return call.name === "download_attachment"
    ? fail(
        "download still running: call download_attachment again in a few seconds",
      )
    : {
        type: "result",
        id: call.id,
        ok: true,
        text: "queued: Telegram rate limit, it will be delivered in order",
      };
}
