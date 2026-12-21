import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { ApiClientOptions } from "grammy";
import { statePaths } from "../shared/paths.ts";
import {
  createFakeTelegram,
  type FakeTelegram,
} from "../test/fake-telegram.ts";
import { tmpDir } from "../test/setup.ts";
import { loadAccess, loadRouterConfig } from "./config.ts";
import { resetSecrets } from "./log.ts";
import { runSetup } from "./setup.ts";

const CHAT = -1001234;
const OWNER = 4242;
let dir: string;
let tg: FakeTelegram;
let lines: string[];
let stderr: ReturnType<typeof spyOn>;
const p = () => statePaths(dir);

beforeEach(() => {
  dir = tmpDir("setup-test-");
  tg = createFakeTelegram();
  lines = [];
  stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  stderr.mockClear();
  writeFileSync(p().env, `TELEGRAM_BOT_TOKEN=${tg.token}\n`, { mode: 0o600 });
});
afterEach(() => {
  tg.stop();
  mock.restore();
  resetSecrets();
  rmSync(dir, { recursive: true, force: true });
});

type Opts = {
  waitMs?: number;
  running?: boolean;
  confirm?: () => Promise<boolean>;
  client?: ApiClientOptions;
  probe?: boolean; // use the default socket probe
  socketPath?: string;
};
const setup = (o: Opts = {}) =>
  runSetup({
    stateDir: dir,
    socketPath: o.socketPath ?? `${dir}/none.sock`,
    out: (l) => lines.push(l),
    client: o.client ?? tg.clientOptions,
    botInfo: tg.botInfo as never,
    waitMs: o.waitMs ?? 5000,
    confirm: o.confirm ?? (async () => true),
    ...(o.probe ? {} : { routerRunning: async () => o.running ?? false }),
  });
const say = (
  text: string,
  fromId = OWNER,
  chatType?: "private" | "group",
  extra: Record<string, unknown> = {},
) => tg.message({ chatId: CHAT, fromId, text, chatType, ...extra });
const mode = (f: string) => statSync(f).mode & 0o777;
const written = () => [p().access, p().routerConfig].filter(existsSync);
const half = () => tg.token.split(":")[1] as string;
// Everything the user or a log could see: output lines and stderr.
const seen = () =>
  [...lines, ...stderr.mock.calls.map((c: unknown[]) => String(c[0]))].join(
    "\n",
  );
const noToken = () => {
  expect(seen()).not.toContain(tg.token);
  expect(seen()).not.toContain(half());
};
const pending = async () =>
  (
    await (
      await tg.fetch(`https://api.telegram.org/bot${tg.token}/getUpdates`, {
        method: "POST",
        body: "{}",
      })
    ).json()
  ).result as { message?: { text?: string } }[];

test("happy path: writes access.json and router.json, confirms the offset", async () => {
  say("/setup");
  expect(await setup()).toBe(0);
  expect(JSON.parse(readFileSync(p().access, "utf8"))).toEqual({
    allowFrom: [String(OWNER)],
  });
  expect(JSON.parse(readFileSync(p().routerConfig, "utf8"))).toEqual({
    groupChatId: CHAT,
    allowRawInput: true,
  });
  expect(mode(p().access)).toBe(0o600);
  expect(mode(p().routerConfig)).toBe(0o600);
  expect(lines.join("\n")).toContain("tutto pronto");
  expect(lines).toContain("Bot: @fake_bot");
  expect(lines).toContain(`Gruppo: Fake group (id ${CHAT})`);
  // /setup consumed: the queue is empty after the confirming getUpdates
  expect(await pending()).toEqual([]);
});

test("files written load back with the router's loaders", async () => {
  say("/setup");
  expect(await setup()).toBe(0);
  expect(loadAccess(dir)).toEqual({ allowFrom: [String(OWNER)] });
  expect(loadRouterConfig(dir)).toMatchObject({
    groupChatId: CHAT,
    allowRawInput: true,
  });
});

test("not a forum and bot not admin: both fix lines, nothing written", async () => {
  tg.setChat({ is_forum: false });
  tg.setBotMember({ status: "member" });
  say("/setup");
  expect(await setup()).toBe(1);
  const all = lines.join("\n");
  expect(all).toContain("Attiva gli Argomenti (Topics)");
  expect(all).toContain('permesso "Gestisci argomenti"');
  expect(written()).toEqual([]);
});

test("a plain group must be upgraded; admin without can_manage_topics is a problem", async () => {
  tg.setChat({ type: "group" });
  tg.setBotMember({ can_manage_topics: false });
  say("/setup", OWNER, "group");
  expect(await setup()).toBe(1);
  expect(lines.join("\n")).toContain("supergruppo");
  expect(lines.join("\n")).toContain('permesso "Gestisci argomenti"');
  expect(written()).toEqual([]);
});

test("only /setup and /setup@ourbot in a group are accepted", async () => {
  tg.message({ chatId: 5, fromId: 1, text: "/setup", chatType: "private" });
  say("hello", 2);
  say("/setup@otherbot", 3);
  say("/setup@fake_bot", 4);
  expect(await setup()).toBe(0);
  expect(loadAccess(dir)).toEqual({ allowFrom: ["4"] });
});

test("no /setup within waitMs: exit 1", async () => {
  say("hello");
  expect(await setup({ waitMs: 150 })).toBe(1);
  expect(lines).toContain("Nessun /setup ricevuto.");
  expect(written()).toEqual([]);
});

test("router running: exit 1 before any Telegram call", async () => {
  say("/setup");
  expect(await setup({ running: true })).toBe(1);
  expect(lines.join("\n")).toContain("systemctl --user stop telegram-router");
  expect(tg.calls).toEqual([]);
});

test("existing router.json with allowRawInput false is kept", async () => {
  writeFileSync(
    p().routerConfig,
    JSON.stringify({ groupChatId: -5, allowRawInput: false }),
  );
  say("/setup");
  expect(await setup()).toBe(0);
  expect(loadRouterConfig(dir)).toMatchObject({
    groupChatId: CHAT,
    allowRawInput: false,
  });
});

test("rerun keeps the other router.json keys", async () => {
  const kept = { fileRoots: ["~/x"], costCapDayUsd: 5, transcribeCmd: "t" };
  writeFileSync(
    p().routerConfig,
    JSON.stringify({ groupChatId: -5, allowRawInput: false, ...kept }),
  );
  say("/setup");
  expect(await setup()).toBe(0);
  expect(JSON.parse(readFileSync(p().routerConfig, "utf8"))).toEqual({
    ...kept,
    groupChatId: CHAT,
    allowRawInput: false,
  });
});

test("loose .env mode: exit 1, the token is never printed", async () => {
  chmodSync(p().env, 0o644);
  expect(await setup()).toBe(1);
  expect(lines.join("\n")).toContain("chmod 600");
  expect(seen().length).toBeGreaterThan(0);
  noToken();
  expect(tg.calls).toEqual([]);
});

test("invalid token (401): clear line, token not printed", async () => {
  tg.failNext("getMe", { error_code: 401, description: "Unauthorized" });
  expect(await setup()).toBe(1);
  expect(lines).toContain("Token non valido.");
  noToken();
});

test("getMe other error or network error: getMe fallito, token not printed", async () => {
  tg.failNext("getMe", { error_code: 409, description: "Conflict" });
  expect(await setup()).toBe(1);
  expect(lines.join("\n")).toContain("getMe fallito:");
  lines.length = 0;
  const failing = {
    fetch: async (url: string) => {
      throw new Error(`connect failed ${url}`);
    },
  } as never;
  expect(await setup({ client: failing })).toBe(1);
  expect(lines.join("\n")).toContain("getMe fallito:");
  noToken();
});

test("getChat failing with the token in its description: nothing leaks", async () => {
  tg.failNext("getChat", {
    error_code: 400,
    description: `Bad Request: ${tg.token}`,
  });
  say("/setup");
  expect(await setup()).toBe(1);
  expect(lines.join("\n")).toContain("Errore:");
  noToken();
  expect(written()).toEqual([]);
});

test("invalid router.json: exit 1, access.json not written", async () => {
  for (const bad of ['{"groupChatId":5}', "{not json"]) {
    writeFileSync(p().routerConfig, bad);
    lines.length = 0;
    say("/setup");
    expect(await setup()).toBe(1);
    expect(lines.join("\n")).toContain(
      `router.json non valido in ${p().routerConfig}: correggilo o cancellalo`,
    );
    expect(existsSync(p().access)).toBe(false);
    expect(readFileSync(p().routerConfig, "utf8")).toBe(bad);
  }
});

test("a failing check writes nothing (access.json missing)", async () => {
  tg.setBotMember({ status: "member" });
  say("/setup");
  expect(await setup()).toBe(1);
  expect(written()).toEqual([]);
});

test("getChat error (group upgraded): /setup consumed, rerun in the new chat works", async () => {
  tg.failNext("getChat", {
    error_code: 400,
    description: "Bad Request: group chat was upgraded to a supergroup chat",
  });
  say("/setup");
  expect(await setup()).toBe(1);
  expect(written()).toEqual([]);
  tg.message({ chatId: -1009, fromId: OWNER, text: "/setup" });
  lines.length = 0;
  expect(await setup()).toBe(0);
  expect(loadRouterConfig(dir)?.groupChatId).toBe(-1009);
});

test("only the /setup is confirmed: a later update in the batch survives", async () => {
  say("/setup");
  say("later");
  expect(await setup()).toBe(0);
  expect((await pending()).map((u) => u.message?.text)).toEqual(["later"]);
});

test("a failing confirm does not turn success into exit 1", async () => {
  say("/setup");
  const real = tg.clientOptions.fetch as (
    u: string,
    i: RequestInit,
  ) => Promise<Response>;
  const client = {
    fetch: async (u: string, i: RequestInit) =>
      u.endsWith("/getUpdates") && String(i.body).includes('"timeout":0')
        ? Response.json({ ok: false, error_code: 400, description: "boom" })
        : real(u, i),
  } as never;
  expect(await setup({ client })).toBe(0);
  expect(existsSync(p().routerConfig)).toBe(true);
});

test("old /setup (before the start) is ignored", async () => {
  say("/setup", OWNER, undefined, {
    date: Math.floor(Date.now() / 1000) - 600,
  });
  expect(await setup({ waitMs: 150 })).toBe(1);
  expect(lines).toContain("Nessun /setup ricevuto.");
  expect(written()).toEqual([]);
});

test("confirm refused: nothing written, exit 1, /setup consumed", async () => {
  say("/setup");
  expect(await setup({ confirm: async () => false })).toBe(1);
  expect(lines).toContain("Confermi? [s/N]");
  expect(lines).toContain("Annullato: nessun file scritto.");
  expect(written()).toEqual([]);
  expect(await pending()).toEqual([]);
});

test("owner line carries name and group before the question", async () => {
  say("/setup");
  expect(await setup()).toBe(0);
  expect(lines).toContain(
    `Proprietario: User (id ${OWNER}) · Gruppo: Fake group (id ${CHAT})`,
  );
});

test("access.json present: a stranger is skipped, the owner's later /setup is taken", async () => {
  writeFileSync(p().access, JSON.stringify({ allowFrom: [String(OWNER)] }));
  say("/setup", 999);
  say("/setup", OWNER);
  expect(await setup()).toBe(0);
  expect(lines).toContain(
    "Ignorato /setup da un utente non autorizzato (id 999).",
  );
  expect(loadRouterConfig(dir)?.groupChatId).toBe(CHAT);
});

test("access.json present, only a stranger: waits, then no /setup", async () => {
  writeFileSync(p().access, JSON.stringify({ allowFrom: [String(OWNER)] }));
  say("/setup", 999);
  expect(await setup({ waitMs: 150 })).toBe(1);
  expect(written()).toEqual([p().access]);
});

test("anonymous admin (GroupAnonymousBot) is never the owner", async () => {
  say("/setup", 1087968824, undefined, {
    isBot: true,
    senderChat: { id: CHAT, type: "supergroup", title: "Fake group" },
  });
  expect(await setup({ waitMs: 150 })).toBe(1);
  expect(lines).toContain(
    '/setup inviato in forma anonima o come canale: disattiva "Resta anonimo" e riscrivi /setup.',
  );
  expect(written()).toEqual([]);
});

test("control characters in name and title are stripped", async () => {
  tg.setChat({ title: "Gr\u001b[31mup\u0007" });
  say("/setup", OWNER, undefined, { firstName: "Ev\u001b[2Jil\n" });
  expect(await setup()).toBe(0);
  expect(seen()).not.toContain("\u001b");
  expect(lines).toContain(
    `Proprietario: Ev[2Jil (id ${OWNER}) · Gruppo: Gr[31mup (id ${CHAT})`,
  );
});

test("existing access.json with the sender plus other ids stays byte-identical", async () => {
  const text = `{"allowFrom":[7,"${OWNER}",  "9"]}`;
  writeFileSync(p().access, text);
  say("/setup");
  expect(await setup()).toBe(0);
  expect(readFileSync(p().access, "utf8")).toBe(text);
});

test("offset advances across batches; /setup arriving during the second poll", async () => {
  const junk = say("junk");
  setTimeout(() => say("/setup"), 60);
  expect(await setup()).toBe(0);
  const waits = tg.polls.filter((q) => Number(q.timeout) > 0);
  expect(waits.length).toBeGreaterThanOrEqual(2);
  expect(waits[1]?.offset).toBe(junk.update_id + 1);
});

test("getUpdates params: long-poll <= 30 s, only messages", async () => {
  say("/setup");
  await setup();
  const first = tg.polls[0] as Record<string, unknown>;
  expect(Number(first.timeout)).toBeGreaterThan(0);
  expect(Number(first.timeout)).toBeLessThanOrEqual(30);
  expect(first.allowed_updates).toEqual(["message"]);
});

test("grammar: «1 minuto»; waitMs <= 0 does not poll", async () => {
  say("/setup");
  expect(await setup({ waitMs: 60_000 })).toBe(0);
  expect(lines).toContain(
    "Scrivi /setup nel gruppo (argomento Generale) entro 1 minuto…",
  );
  tg.polls.length = 0;
  lines.length = 0;
  expect(await setup({ waitMs: 0 })).toBe(1);
  expect(lines).toContain("Nessun /setup ricevuto.");
  expect(tg.polls).toEqual([]);
});

test("default socket probe: live socket = running; stale or regular file = not", async () => {
  const sock = `${dir}/r.sock`;
  const srv = Bun.listen({ unix: sock, socket: { data() {}, open() {} } });
  expect(await setup({ probe: true, socketPath: sock })).toBe(1);
  expect(lines.join("\n")).toContain("Il router è attivo");
  expect(tg.calls).toEqual([]);
  srv.stop(true);
  writeFileSync(`${dir}/plain`, "x");
  for (const path of [sock, `${dir}/plain`]) {
    lines.length = 0;
    expect(await setup({ probe: true, socketPath: path, waitMs: 100 })).toBe(1);
    expect(lines.join("\n")).not.toContain("Il router è attivo");
    expect(lines).toContain("Nessun /setup ricevuto.");
  }
});
