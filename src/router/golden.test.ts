import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visibleLength } from "../shared/text.ts";
import { eventsOf } from "../test/events-kit.ts";
import { golden } from "../test/golden.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { tmpDir } from "../test/setup.ts";
import { createCallbacks } from "./callbacks.ts";
import {
  ALREADY_SENT_TEXT,
  costsText,
  NOTHING_RUNNING_TEXT,
  RAW_DISABLED_TEXT,
  STOPPED_TEXT,
  sessionsText,
  TOPIC_ONLY_TEXT,
  UNAVAILABLE_TEXT,
} from "./commands.ts";
import { createCostCaps } from "./cost-caps.ts";
import { createCosts } from "./costs.ts";
import { createDiff } from "./diff.ts";
import { createDigest } from "./digest.ts";
import { HELP_TEXT, INACTIVE_TEXT } from "./inbound.ts";
import { createInboxCmd, INBOX_TOPIC_TEXT } from "./inbox-cmd.ts";
import { copyRows, finalRows, toMessages } from "./mirror-format.ts";
import { createPc } from "./pc.ts";
import {
  applyQuiet,
  QUIET_ASK_TEXT,
  QUIET_BUTTONS,
  QUIET_ENDED_TEXT,
  quietOnText,
} from "./quiet.ts";
import type { Session } from "./registry.ts";
import { createRestart, RESTART_TOPIC_TEXT } from "./restart.ts";
import { createScreen, NO_CHATS } from "./screen.ts";
import { emptyState } from "./state.ts";
import { renderStats } from "./stats.ts";
import { createStatus } from "./status.ts";

// Goldens of router message builders (direction B); each step adds its kinds here.
type Out = { text: string; mode?: string; rows: string[][] };
const rowsOf = (o?: { reply_markup?: unknown }) =>
  (
    (o?.reply_markup as { inline_keyboard?: { text: string }[][] })
      ?.inline_keyboard ?? []
  ).map((r) => r.map((b) => b.text));

function permSetup() {
  let rid = 0; // a re-sent id is dropped: ids are unique like Claude Code's
  const sent: Out[] = [];
  const edits: Out[] = [];
  const s = {
    claudePid: 1,
    threadId: 7,
    conn: { send: () => {} },
  } as unknown as Session;
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      o?: { parse_mode?: string; reply_markup?: unknown },
    ) => {
      sent.push({
        text,
        mode: o?.parse_mode,
        rows: rowsOf(o),
      });
      return { message_id: 100 + sent.length };
    },
    answerCallbackQuery: async () => true,
    editMessageText: async (
      _c: number,
      _m: number,
      text: string,
      o?: { parse_mode?: string; reply_markup?: unknown },
    ) => {
      edits.push({
        text,
        mode: o?.parse_mode,
        rows: rowsOf(o),
      });
    },
    editMessageReplyMarkup: async () => true,
  };
  const cb = createCallbacks(
    {
      api: api as never,
      queue: { push: (f: () => Promise<unknown>) => f() } as never,
      groupChatId: -1,
      outbox: testOutbox(api as never, { groupChatId: -1 }),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      allowFrom: new Set(["42"]),
      isLive: () => true,
      touch: () => {},
      caps: { renderMs: 1e9 },
    },
  );
  const tap = (mid: number, data: string) =>
    cb.onCallback({
      id: "q",
      from: { id: 42 },
      message: { message_id: mid, chat: { id: -1 } },
      data,
    } as never);
  const req = (
    command: string,
    tool = "Bash",
    description = "Pubblica <main> & tag",
  ) =>
    cb.permissionRequest(s, {
      type: "permission_request",
      request_id: `r${++rid}`,
      tool_name: tool,
      description,
      input_preview: JSON.stringify({ command }),
    });
  const reqP = (preview: string, description = "d", tool = "Bash") =>
    cb.permissionRequest(s, {
      type: "permission_request",
      request_id: `r${++rid}`,
      tool_name: tool,
      description,
      input_preview: preview,
    });
  return { sent, edits, tap, req, reqP, cb, s };
}
// the outbox delivers edits a few turns later
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};
const dump = (o: Out) =>
  `${o.text}\n--- parse_mode=${o.mode}\n${o.rows.map((r) => r.join(" | ")).join("\n")}\n`;

test("permission request: one-line command in <code>", async () => {
  const t = permSetup();
  await t.req("git push origin main");
  expect(t.sent[0]?.mode).toBe("HTML");
  golden("permission-request", dump(t.sent[0] as Out));
});

test("permission request: multi-line command in <pre>, hostile text escaped", async () => {
  const t = permSetup();
  await t.req("echo '<b>'\ncat a && b", "Ba<sh>");
  golden("permission-request-multiline", dump(t.sent[0] as Out));
});

test("permission allowed / denied: verdict on the first line, no keyboard", async () => {
  const a = permSetup();
  await a.req("git push origin main");
  await a.tap(101, "p:a:1");
  golden("permission-allowed", dump(a.edits[0] as Out));
  const d = permSetup();
  await d.req("git push origin main");
  await d.tap(101, "p:d:1");
  golden("permission-denied", dump(d.edits[0] as Out));
  expect(a.edits[0]?.rows).toEqual([]);
});

test("permission details: full input escaped, «Dettagli» row gone", async () => {
  const t = permSetup();
  await t.req("git push origin main");
  await t.tap(101, "p:m:1");
  golden("permission-details", dump(t.edits[0] as Out));
});

const wellFormed = (html: string) => {
  expect(html.replace(/<\/?(b|code|pre)>/g, "")).not.toMatch(/[<>]/);
  expect(html).not.toMatch(/&(?!(amp|lt|gt);)/);
  for (const t of ["b", "code", "pre"])
    expect(html.split(`<${t}>`).length).toBe(html.split(`</${t}>`).length);
};
const HOSTILE = "<&>\n\"'</pre></code>😀".repeat(900);

test("hostile 10000-char input: every view stays within 4096 visible chars, well formed, cut visibly", async () => {
  for (const [desc, tool] of [
    ["d".repeat(10000), "T".repeat(500)],
    [HOSTILE, "Ba<sh>"],
    ["", "Bash"],
  ] as const) {
    const t = permSetup();
    await t.reqP(JSON.stringify({ command: HOSTILE }), desc, tool);
    await t.tap(101, "p:m:1");
    await t.tap(101, "p:a:1");
    const views = [t.sent[0], ...t.edits].map((o) => o?.text as string);
    expect(views).toHaveLength(3);
    for (const v of views) {
      expect(visibleLength(v)).toBeLessThanOrEqual(4096);
      wellFormed(v);
    }
    expect(views[0]).toMatch(/…<\/(code|pre)>$/);
    expect(views[1]).toMatch(/…<\/pre>$/);
    expect(views[2]).toMatch(/…<\/(code|pre)>$/);
  }
});

test("entities at the cut point: cut first, escape after (never a half entity)", async () => {
  for (const ch of ["&", "<", ">"]) {
    const t = permSetup();
    await t.req(ch.repeat(5000));
    const v = t.sent[0]?.text as string;
    wellFormed(v);
    expect(visibleLength(v)).toBeLessThanOrEqual(4096);
    expect(v).toMatch(/…<\/code>$/);
  }
});

test("long tool name is cut with a visible mark", async () => {
  const t = permSetup();
  await t.req("ls", "T".repeat(300));
  expect(t.sent[0]?.text).toStartWith(
    `🔐 <b>Permesso</b> · <code>${"T".repeat(99)}…</code>`,
  );
});

test("description caps: 300 in the request, 1000 in the details", async () => {
  const t = permSetup();
  await t.reqP("{}", "x".repeat(2000));
  expect(t.sent[0]?.text).toContain(`\n${"x".repeat(299)}…`);
  await t.tap(101, "p:m:1");
  expect(t.edits[0]?.text).toContain(`\n${"x".repeat(999)}…\n`);
  expect(t.edits[0]?.text).not.toContain("x".repeat(1000));
});

test("empty description and blank or missing command: no blank line, no empty block", async () => {
  const t = permSetup();
  await t.reqP("{}", "");
  await t.reqP(JSON.stringify({ command: "   " }), "");
  await t.reqP(JSON.stringify({ command: "ls" }), "");
  await t.reqP("", "");
  expect(t.sent.map((o) => o.text)).toEqual([
    "🔐 <b>Permesso</b> · <code>Bash</code>",
    "🔐 <b>Permesso</b> · <code>Bash</code>\n<code>{&quot;command&quot;:&quot;   &quot;}</code>".replace(
      /&quot;/g,
      '"',
    ),
    "🔐 <b>Permesso</b> · <code>Bash</code>\n<code>ls</code>",
    "🔐 <b>Permesso</b> · <code>Bash</code>",
  ]);
});

test("input without a command: the identifying field, else the first line", async () => {
  const t = permSetup();
  await t.reqP(
    JSON.stringify({ file_path: "/a/b<c>.ts", content: "zz" }),
    "",
    "Write",
  );
  await t.reqP(JSON.stringify({ q: "x", n: 1 }), "", "mcp__srv__tool");
  await t.reqP("plain text\nsecond line", "", "Odd");
  expect(t.sent.map((o) => o.text)).toEqual([
    "🔐 <b>Permesso</b> · <code>Write</code>\n<code>/a/b&lt;c&gt;.ts</code>",
    '🔐 <b>Permesso</b> · <code>mcp__srv__tool</code>\n<code>{"q":"x","n":1}</code>',
    "🔐 <b>Permesso</b> · <code>Odd</code>\n<code>plain text</code>",
  ]);
});

test("every edit of a permission message is HTML, verdict first: tutti, terminal, closed chat", async () => {
  const t = permSetup();
  await t.req("ls");
  await t.req("pwd");
  await t.req("who");
  await t.tap(102, "p:A:2");
  await flush();
  const all = t.edits.filter((e) => e.text.includes("(tutti)"));
  expect(all).toHaveLength(2);
  expect(
    all.every(
      (e) =>
        e.mode === "HTML" &&
        e.text.startsWith("✅ <b>Consentito</b> (tutti) · "),
    ),
  ).toBe(true);
  t.cb.markAnsweredInTerminal(t.s, 3);
  t.cb.drop(t.s);
  await flush();
  const closed = t.edits.filter((e) => /^(⌨️|🔒) <b>/.test(e.text));
  expect(closed).toHaveLength(1);
  expect(closed[0]?.text).toStartWith("⌨️ <b>Risposto nel terminale</b> · ");
  const t2 = permSetup();
  await t2.req("ls");
  t2.cb.drop(t2.s);
  await flush();
  expect(t2.edits[0]?.mode).toBe("HTML");
  expect(t2.edits[0]?.text).toStartWith("🔒 <b>Chat chiusa</b> · ");
  expect(t.edits.every((e) => e.mode === "HTML")).toBe(true);
});

// ---- Step 7, router messages A: help, notices, sessions, costs, dashboard, digest ----
const at = (h: number, m: number) => new Date(2026, 11, 8, h, m).getTime();
const HEAD = /^\p{Extended_Pictographic}\uFE0F? <b>[^<]+<\/b>/u;
const kind = (name: string, text: string) => {
  expect(text.split("\n")[0]).toMatch(HEAD);
  golden(name, text);
};

describe("router look A", () => {
  afterAll(stopOutboxes);

  test("help and notices", () => {
    kind("help", HELP_TEXT);
    kind("notice-inactive", INACTIVE_TEXT);
    kind("notice-unavailable", UNAVAILABLE_TEXT);
    expect(visibleLength(HELP_TEXT)).toBeLessThan(4096);
  });

  test("sessions and costs", () => {
    const live = [
      {
        threadId: 11,
        projectDir: "/home/u/telegram-router",
        startedAt: at(10, 2),
        lastActivity: at(10, 40),
      },
    ] as unknown as Session[];
    const done = [
      {
        threadId: 12,
        name: "dotfiles <x>",
        startedAt: at(7, 30),
        endedAt: at(7, 58),
        how: "finita",
        costUsd: 0.4,
      },
    ] as never;
    kind(
      "sessions",
      sessionsText(live, -1001234567890, done, (t) =>
        t === 11 ? "demo-app" : undefined,
      ),
    );
    kind("sessions-empty", sessionsText([], -1001234567890));
    kind(
      "costs",
      costsText(
        {
          today: [
            ["demo-app", 3.1],
            ["a&b", 1.9],
          ],
          todayTotal: 5.02,
          yesterday: 1.234,
          week: 10,
        },
        { dayUsd: 20 },
      ),
    );
  });

  test("dashboard and digest rows share one row builder", async () => {
    const texts: string[] = [];
    const timers: (() => void)[] = [];
    const api = {
      sendMessage: async (_c: number, text: string) => {
        texts.push(text);
        return { message_id: 100 };
      },
      pinChatMessage: async () => true,
      getForumTopicIconStickers: async () => [],
      editForumTopic: async () => true,
    };
    const st = createStatus(
      {
        api: api as never,
        queue: { push: (f: () => Promise<unknown>) => f(), size: 0 } as never,
        groupChatId: -1,
        outbox: testOutbox(api, { groupChatId: -1 }),
      } as never,
      {
        state: emptyState(),
        save() {},
        now: () => 1_000_000,
        timer: {
          set: (fn: () => void) => {
            timers.push(fn);
            return timers.length as never;
          },
          clear() {},
        },
        events: eventsOf(createDigest({ groupChatId: 1 })),
        quietUntil: () => undefined,
      },
    );
    const mk = (pid: number, name: string) =>
      ({
        claudePid: pid,
        projectDir: `/p/${name}`,
        topicName: name,
        threadId: pid + 10,
        conn: { send: () => {} },
      }) as unknown as Session;
    st.working(mk(1, "alfa <1>"));
    st.hold(mk(2, "beta"), "f:1");
    for (const fn of timers.splice(0)) fn();
    await st.settled();
    st.stop();
    kind("dashboard", texts.find((t) => t.startsWith("🗂")) ?? "");

    const d = createDigest({
      now: () => 5,
      groupChatId: -1001234567890,
      state: (pid) => (pid === 1 ? "working" : "idle"),
    });
    const a = mk(1, "alfa");
    d.count(a, "final");
    d.final(a, "fatto <ok>", 9);
    d.cost(a, 0.4);
    kind("digest-row", d.render("all").parts.join("\n\n"));
  });
});

// ---- Step 7, router messages B: pc, stats, diff, screen, quiet, restart, inbox, cost caps ----
describe("router look B", () => {
  afterAll(stopOutboxes);
  // a recording Bot API: every sendMessage as text + parse_mode + button labels
  const rec = () => {
    const sent: Out[] = [];
    const api = new Proxy(
      {},
      {
        get:
          (_, m: string) =>
          async (...a: unknown[]) => {
            if (m === "sendMessage") {
              const o = a[2] as { parse_mode?: string; reply_markup?: unknown };
              sent.push({
                text: a[1] as string,
                mode: o?.parse_mode,
                rows: rowsOf(o),
              });
            }
            return { message_id: 7 };
          },
      },
    );
    const queue = { push: (f: () => Promise<unknown>) => f() };
    return { sent, api, queue };
  };

  test("pc: title and three groups", async () => {
    const root = tmpDir("pcg-");
    mkdirSync(join(root, "proc"), { recursive: true });
    writeFileSync(
      join(root, "proc/meminfo"),
      "MemTotal: 16000000 kB\nMemAvailable: 4000000 kB\nSwapTotal: 2000000 kB\nSwapFree: 1000000 kB\n",
    );
    writeFileSync(join(root, "proc/loadavg"), "0.50 1.25 2.00 1/1 1\n");
    writeFileSync(join(root, "proc/uptime"), "93784.00 1.0\n");
    const pc = createPc({
      procRoot: join(root, "proc"),
      sysRoot: join(root, "sys"),
      sleep: async () => {},
      which: () => null,
      disk: async () => ({ free: 120e9, total: 500e9, dev: 1 }),
      vitals: async () => [],
      errors24h: () => 3,
      version: "1.2.3",
      sleepActive: () => false,
    });
    kind("pc", (await pc.render()).html);
  });

  test("stats pin on one line", () => {
    kind(
      "stats-pin",
      renderStats({ costUsd: 0.4, tokens: 12345, contextPct: 41 } as never),
    );
  });

  test("diff title above the <pre>", async () => {
    const d = tmpDir("gdiff-");
    const git = (...a: string[]) =>
      spawnSync("git", ["-C", d, ...a], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
    git("init", "-q");
    writeFileSync(join(d, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "c");
    writeFileSync(join(d, "a.txt"), "<b>&\n");
    const r = rec();
    const diff = createDiff({
      api: r.api,
      queue: r.queue,
      groupChatId: 5,
      cwdOf: () => d,
      now: () => at(10, 42),
    } as never);
    await diff.send({
      session: {
        claudePid: 1,
        threadId: 7,
        projectDir: d,
        topicName: "demo-app",
      } as never,
    });
    // the repo path is random: the golden keeps only the stable part
    expect(r.sent[0]?.mode).toBe("HTML");
    kind(
      "diff",
      (r.sent[0] as Out).text.replace(/index [0-9a-f.]+/, "index X"),
    );
  });

  test("terminal title above the <pre>", async () => {
    const r = rec();
    const s = {
      claudePid: 1001,
      projectDir: "/p",
      tmuxSocket: "/tmp/s",
      tmuxPane: "%1",
      identity: { starttime: 1 },
      conn: { id: 1, send() {}, close() {} },
      threadId: 11,
      topicName: "demo-app",
    } as unknown as Session;
    const screen = createScreen(
      { api: r.api, queue: r.queue, groupChatId: -1 } as never,
      {
        registry: { byThread: () => s, all: () => [s], isLive: () => true },
        terminal: {
          procRoot: "/nonexistent",
          isLive: () => true,
          run: async (argv: string[]) =>
            argv.includes("display-message")
              ? "1001\n"
              : "$ bun test\n<ok> & done\n",
        },
        now: () => at(10, 42),
      } as never,
    );
    await screen.post(s, 11);
    kind("screen", (r.sent[0] as Out).text);
    expect(r.sent[0]?.mode).toBe("HTML");
  });

  test("quiet: on, ask, ended, usage", async () => {
    kind("quiet-on", quietOnText(at(11, 30)));
    kind("quiet-ask", QUIET_ASK_TEXT);
    kind("quiet-ended", QUIET_ENDED_TEXT);
    kind(
      "quiet-usage",
      (await applyQuiet(
        { set() {}, off: () => false, isOn: () => false },
        "bad",
        0,
      )) ?? "",
    );
    // labels say what they do (no end time: quiet starts at the tap); callback data is the old one
    expect(QUIET_BUTTONS.flat()).toEqual([
      ["1 ora", "q:1h"],
      ["8 ore", "q:8h"],
      ["Fino alle 8:00", "q:f8"],
      ["Disattiva", "q:off"],
    ]);
  });

  test("restart: confirmation (danger button) and the topic hint", async () => {
    const r = rec();
    const restart = createRestart(
      { api: r.api, queue: r.queue, groupChatId: -1 } as never,
      {
        allowFrom: new Set(["42"]),
        state: {},
        save() {},
        pendingCount: () => 2,
        run: async () => 0,
        nonce: () => "n1",
      },
    );
    await restart.ask();
    kind("restart-ask", (r.sent[0] as Out).text);
    expect(r.sent[0]?.mode).toBe("HTML");
    kind("notice-restart-topic", RESTART_TOPIC_TEXT);
  });

  test("inbox: ask, confirm and the topic hint", async () => {
    const dir = tmpDir("gix-");
    writeFileSync(join(dir, "a.bin"), Buffer.alloc(2 * 1024 * 1024));
    const r = rec();
    const ix = createInboxCmd(
      { api: r.api, queue: r.queue, groupChatId: -1 } as never,
      {
        allowFrom: new Set(["42"]),
        dir,
        maxMB: 500,
        mono: () => 5,
        nonce: () => "n1",
      },
    );
    await ix.ask();
    // the oldest-file date follows the file's mtime: the golden drops it
    kind(
      "inbox-ask",
      (r.sent[0] as Out).text.replace(/, il più vecchio.*/, ""),
    );
    await ix.onCallback({
      id: "q",
      from: { id: 42 },
      message: { message_id: 9, chat: { id: -1 } },
      data: "ix:e",
    } as never);
    kind("inbox-confirm", (r.sent[1] as Out).text);
    expect(r.sent[1]?.rows).toEqual([["🗑 Svuota"]]);
    kind("notice-inbox-topic", INBOX_TOPIC_TEXT);
  });

  test("cost caps: chat and day, limit (🛑) and 80 % (⚠️)", async () => {
    const r = rec();
    const costs = createCosts({
      bootMs: 0,
      path: join(tmpDir("gcaps-"), "costs.json"),
    });
    const s = { claudePid: 1, threadId: 101 } as unknown as Session;
    const c = createCostCaps(
      {
        api: r.api,
        queue: r.queue,
        groupChatId: -1,
        outbox: testOutbox(r.api as never, { groupChatId: -1 }),
      } as never,
      {
        costs,
        caps: { chatUsd: 5, dayUsd: 20 },
        events: eventsOf(createDigest({ groupChatId: 1 })),
        working: () => [{ s, name: "demo-app" }],
      },
    );
    c.onDelta(s, { chatTotal: 4.1, dayTotal: 4.1, delta: 4.1 });
    c.onDelta(s, { chatTotal: 5.02, dayTotal: 16.5, delta: 0.92 });
    c.onDelta(s, { chatTotal: 5.5, dayTotal: 20.4, delta: 0.5 });
    await Bun.sleep(20);
    const by = (t: string) => r.sent.find((o) => o.text.includes(t)) as Out;
    kind("cost-cap-chat-80", by("80% del limite di spesa della chat").text);
    kind("cost-cap-chat", by("Limite di spesa della chat").text);
    kind("cost-cap-day-80", by("80% del limite di spesa del giorno").text);
    const day = by("Limite di spesa del giorno");
    kind("cost-cap-day", day.text);
    expect(day.rows).toEqual([["⏹ Ferma demo-app"]]);
    expect(by("Limite di spesa della chat").rows).toEqual([["⏹ Ferma"]]);
  });
});

// ---- Step 7 fix round: bare notices, hostile titles, cut budgets ----
describe("router look C", () => {
  afterAll(stopOutboxes);
  const HOSTILE_NAME = "<&>x</pre>".repeat(13); // 130 chars of markup
  const noLoneSurrogate = (t: string) =>
    expect(t).not.toMatch(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );

  test("bare notices are titled HTML kinds", () => {
    kind("notice-topic-only", TOPIC_ONLY_TEXT);
    kind("notice-nothing-running", NOTHING_RUNNING_TEXT);
    kind("notice-stopped", STOPPED_TEXT);
    kind("notice-already-sent", ALREADY_SENT_TEXT);
    kind("notice-raw-disabled", RAW_DISABLED_TEXT);
    kind("notice-screen-no-chats", NO_CHATS);
  });

  const screenOf = async (capture: string, topicName: string) => {
    const sent: string[] = [];
    const api = {
      sendMessage: async (_c: number, t: string) => {
        sent.push(t);
        return { message_id: 7 };
      },
      sendDocument: async () => ({ message_id: 8 }),
    };
    const s = {
      claudePid: 1001,
      projectDir: "/p",
      tmuxSocket: "/tmp/s",
      tmuxPane: "%1",
      identity: { starttime: 1 },
      conn: { id: 1, send() {}, close() {} },
      threadId: 11,
      topicName,
    } as unknown as Session;
    const screen = createScreen(
      {
        api: api as never,
        queue: { push: (f: () => Promise<unknown>) => f() } as never,
        groupChatId: -1,
      },
      {
        registry: { byThread: () => s, all: () => [s], isLive: () => true },
        terminal: {
          procRoot: "/nonexistent",
          isLive: () => true,
          run: async (argv: string[]) =>
            argv.includes("display-message") ? "1001\n" : capture,
        },
        now: () => at(10, 42),
      } as never,
    );
    await screen.post(s, 11);
    return sent[0] as string;
  };

  test("terminal title escapes the topic name once; capture + title stay within 4096", async () => {
    kind("screen-hostile-title", await screenOf("ok <b>\n", "a<&>b"));
    const long = await screenOf(`${"line <&>\n".repeat(1500)}`, HOSTILE_NAME);
    expect(visibleLength(long)).toBeLessThanOrEqual(4096);
    expect(long).not.toMatch(/<(?!\/?(b|pre)>)/);
    expect(long.endsWith("</pre>")).toBe(true);
    const huge = await screenOf("x".repeat(10000), HOSTILE_NAME);
    expect(visibleLength(huge)).toBeLessThanOrEqual(4096);
    noLoneSurrogate(huge);
  });

  test("diff title escapes the topic name once", async () => {
    const d = tmpDir("gdiffh-");
    const git = (...a: string[]) =>
      spawnSync("git", ["-C", d, ...a], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      });
    git("init", "-q");
    writeFileSync(join(d, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "c");
    writeFileSync(join(d, "a.txt"), "two\n");
    const sent: string[] = [];
    const diff = createDiff({
      api: {
        sendMessage: async (_c: number, t: string) => void sent.push(t),
      },
      queue: { push: (f: () => Promise<unknown>) => f() },
      groupChatId: 5,
      cwdOf: () => d,
      now: () => at(10, 42),
    } as never);
    await diff.send({
      session: {
        claudePid: 1,
        threadId: 7,
        projectDir: d,
        topicName: "a<&>b",
      } as never,
    });
    expect(sent[0]?.split("\n")[0]).toBe(
      "📄 <b>Diff</b> · a&lt;&amp;&gt;b · 10:42",
    );
  });

  test("digest parts, each with its «i/N» title, stay within 4096", () => {
    const d = createDigest({ now: () => 5, groupChatId: -1001234567890 });
    for (let i = 1; i <= 80; i++) {
      const s = {
        claudePid: i,
        projectDir: `/p/${i}`,
        topicName: `chat-${i}-${"é<".repeat(20)}`,
        threadId: i + 10,
        conn: { send: () => {} },
      } as unknown as Session;
      d.count(s, "final");
      d.final(s, "x".repeat(300), 9);
      for (let m = 0; m < 10; m++) d.milestone(s, "m".repeat(200), 9);
    }
    const { parts } = d.render("all");
    expect(parts.length).toBeGreaterThan(1);
    parts.forEach((p, i) => {
      expect(
        p.startsWith(`📋 <b>Riepilogo</b> · ${i + 1}/${parts.length}\n`),
      ).toBe(true);
      expect(visibleLength(p)).toBeLessThanOrEqual(4096);
    });
  });

  test("costsText cuts a name by code points, never in a surrogate pair", () => {
    const t = costsText(
      {
        today: [[`${"a".repeat(59)}😀tail`, 1]],
        todayTotal: 1,
        yesterday: 0,
        week: 0,
      },
      {},
    );
    noLoneSurrogate(t);
    expect(t).toContain(`▸ ${"a".repeat(59)} · `);
  });

  test("dashboard: the «…» and the quiet tail fit in 4096", async () => {
    const texts: string[] = [];
    const timers: (() => void)[] = [];
    const api = {
      sendMessage: async (_c: number, text: string) => {
        texts.push(text);
        return { message_id: 100 };
      },
      pinChatMessage: async () => true,
      getForumTopicIconStickers: async () => [],
      editForumTopic: async () => true,
    };
    const st = createStatus(
      {
        api: api as never,
        queue: { push: (f: () => Promise<unknown>) => f(), size: 0 } as never,
        groupChatId: -1,
        outbox: testOutbox(api, { groupChatId: -1 }),
      } as never,
      {
        state: emptyState(),
        save() {},
        now: () => 1_000_000,
        timer: {
          set: (fn: () => void) => {
            timers.push(fn);
            return timers.length as never;
          },
          clear() {},
        },
        events: eventsOf(createDigest({ groupChatId: 1 })),
        quietUntil: () => 2_000_000,
      },
    );
    for (let i = 1; i <= 300; i++)
      st.working({
        claudePid: i,
        projectDir: "/p",
        topicName: `chat-${i}-${"<&>".repeat(15)}`,
        threadId: i + 10,
        conn: { send: () => {} },
      } as unknown as Session);
    for (const fn of timers.splice(0)) fn();
    await st.settled();
    st.stop();
    const dash = texts.find((t) => t.startsWith("🗂")) ?? "";
    expect(visibleLength(dash)).toBeLessThanOrEqual(4096);
    expect(dash).toContain("\n…\n🔕 silenzio fino alle ");
  });
});

describe("mirror", () => {
  const fx = (n: string) =>
    readFileSync(join(import.meta.dir, "../../hooks/fixtures", n), "utf8");
  const parts = (html: string) => [
    { html, plain: html.replace(/<[^>]+>/g, "") },
  ];
  const kb = (rows: { text: string }[][]) =>
    `rows:\n${rows.map((r) => r.map((b) => b.text).join(" | ")).join("\n")}\n`;

  test("mirror-final-long: long prose folds per paragraph, headings and code stay visible", () => {
    const paras = fx("long-prose.html").split("\n\n"); // 413-character paragraphs; 1+2 merged exceed the threshold
    const [a, b] = [
      toMessages(
        parts(
          `${paras[0]}\n\n${paras.slice(1, 3).join(" ")}\n\n${paras[3]}\n\n• one\n• two`,
        ),
      )[0]?.html ?? "",
      toMessages(parts(fx("long-code.html")))[0]?.html ?? "",
    ];
    expect(a).toContain("<blockquote expandable>");
    expect(b).not.toContain("<blockquote");
    golden("mirror-final-long", `${a}\n--- long-code\n${b}\n`);
  });

  test("mirror-final-diff: an edited final closes with «📄 diff», no quick row", () => {
    const rows = finalRows(copyRows("run `git push`"), true);
    golden("mirror-final-diff", kb(rows));
  });

  // Cross-language copy (docs/coding-standards.md): the hook emits the glyphs, the router's collapse keys on them.
  test("hook glyphs vs router collapse: no heading or list line inside an expandable quote", () => {
    const py = readFileSync(
      join(import.meta.dir, "../../hooks/telegram-mirror.py"),
      "utf8",
    );
    const marks = /^MARKS = \(([^)]*)\)/m.exec(py)?.[1] ?? "";
    for (const g of ["•", "◦", "‣"]) expect(marks).toContain(g);
    for (const g of ["▌<b>", "▸ <b>", '"☐"', '"☑"']) expect(py).toContain(g);
    const dir = join(import.meta.dir, "../../hooks/fixtures");
    const files = readdirSync(dir).filter((n) => n.endsWith(".html"));
    expect(files.length).toBeGreaterThan(0);
    for (const n of files) {
      const html = readFileSync(join(dir, n), "utf8");
      for (const m of toMessages(parts(html))) {
        const quoted = m.html.match(
          /<blockquote expandable>[\s\S]*?<\/blockquote>/g,
        );
        for (const q of quoted ?? [])
          for (const line of q.split("\n"))
            expect(`${n}: ${line}`).not.toMatch(/(^|>)\s*([▌•◦‣☐☑]|▸ <b>)/);
      }
    }
  });

  test("mirror-copy-buttons: labels by kind, payload untouched", () => {
    const rows = copyRows("see https://a.example/x /tmp/a/b and `git push`");
    golden(
      "mirror-copy-buttons",
      kb(rows) +
        rows
          .map(
            (r) => (r[0] as { copy_text?: { text: string } }).copy_text?.text,
          )
          .join("\n") +
        "\n",
    );
  });
});
