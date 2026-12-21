import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "../shared/paths.ts";
import { tmpDir } from "../test/setup.ts";
import { loadAccess, loadRouterConfig, loadToken } from "./config.ts";
import * as logMod from "./log.ts";
import { redact, resetSecrets } from "./log.ts";

const TOKEN = `123456789:${"B".repeat(35)}`;
const tmp = () => tmpDir("cfg-");
afterEach(resetSecrets);

test("loadToken", () => {
  const d = tmp();
  expect(() => loadToken(d)).toThrow();
  const p = join(d, ".env");
  writeFileSync(p, `# c\n\nTELEGRAM_BOT_TOKEN="${TOKEN}"\n`);
  chmodSync(p, 0o644);
  try {
    loadToken(d);
    throw new Error("should refuse");
  } catch (e) {
    expect(String(e)).toContain("chmod 600");
    expect(String(e)).not.toContain(TOKEN);
  }
  chmodSync(p, 0o600);
  expect(loadToken(d)).toBe(TOKEN);
  writeFileSync(p, "TELEGRAM_BOT_TOKEN=bad-token\n");
  expect(() => loadToken(d)).toThrow(/valid/);
  writeFileSync(p, "TELEGRAM_BOT_TOKEN=\n");
  expect(() => loadToken(d)).toThrow(/missing/);
});

test("loadAccess and loadRouterConfig", () => {
  const d = tmp();
  expect(loadAccess(d)).toBeNull();
  expect(loadRouterConfig(d)).toBeNull();
  writeFileSync(
    join(d, "access.json"),
    JSON.stringify({ dmPolicy: "x", allowFrom: [1, "2"], groups: {} }),
  );
  expect(loadAccess(d)).toEqual({ allowFrom: ["1", "2"] });
  writeFileSync(join(d, "router.json"), JSON.stringify({ groupChatId: -100 }));
  expect(loadRouterConfig(d)).toMatchObject({
    groupChatId: -100,
    allowRawInput: true,
  });
  writeFileSync(join(d, "router.json"), "{}");
  expect(() => loadRouterConfig(d)).toThrow();
});

function tokenIn(content: string, mode = 0o600) {
  const d = tmp();
  const p = join(d, ".env");
  writeFileSync(p, content);
  chmodSync(p, mode);
  return () => loadToken(d);
}

test("loadToken modes and formats", () => {
  expect(tokenIn(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`, 0o640)).toThrow(/chmod/);
  expect(tokenIn(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`, 0o604)).toThrow(/chmod/);
  for (const bad of [
    `123456789:${"B".repeat(29)}`,
    `x123456789:${"B".repeat(35)}`,
    `${TOKEN}!junk`,
    `123456789:${"B".repeat(101)}`,
  ])
    expect(tokenIn(`TELEGRAM_BOT_TOKEN=${bad}\n`)).toThrow();
  for (const ok of [`'${TOKEN}'`, `"${TOKEN}"`, `  ${TOKEN}  `, TOKEN])
    expect(tokenIn(`TELEGRAM_BOT_TOKEN=${ok}\r\n`)()).toBe(TOKEN);
  const other = `987654321:${"C".repeat(35)}`;
  expect(
    tokenIn(`TELEGRAM_BOT_TOKEN=${other}\nTELEGRAM_BOT_TOKEN=${TOKEN}\n`)(),
  ).toBe(TOKEN);
});

test("loadToken redacts the secret part and never leaks values or reads a directory", () => {
  tokenIn(`TELEGRAM_BOT_TOKEN=${TOKEN}\n`)();
  expect(redact("B".repeat(35))).toBe("[REDACTED]");
  const bad = `123456789:${"B".repeat(29)}`;
  try {
    tokenIn(`TELEGRAM_BOT_TOKEN=${bad}\n`)();
  } catch (e) {
    expect(String(e)).not.toContain("B".repeat(29));
  }
  const d = tmp();
  mkdirSync(join(d, ".env"));
  expect(() => loadToken(d)).toThrow(/EISDIR|cannot read/);
});

test("json configs strict", () => {
  const d = tmp();
  const w = (n: string, c: string) => writeFileSync(join(d, n), c);
  w("access.json", "null");
  expect(() => loadAccess(d)).toThrow();
  w("router.json", "null");
  expect(() => loadRouterConfig(d)).toThrow();
  w("access.json", "{oops");
  expect(() => loadAccess(d)).toThrow();
  w("access.json", '{"allowFrom":["abc"]}');
  expect(() => loadAccess(d)).toThrow();
  w("router.json", '{"groupChatId":-5.5}');
  expect(() => loadRouterConfig(d)).toThrow();
  w("router.json", '{"groupChatId":5}');
  expect(() => loadRouterConfig(d)).toThrow();
  const d2 = tmp();
  mkdirSync(join(d2, "access.json"));
  expect(() => loadAccess(d2)).toThrow(/EISDIR/);
});

test("router.json: transcribeCmd default and override; a legacy usage key is ignored with one warning", () => {
  const d = tmp();
  const w = (c: string) => writeFileSync(join(d, "router.json"), c);
  w('{"groupChatId":-5}');
  expect(loadRouterConfig(d)?.transcribeCmd).toBe(
    `${home()}/.local/share/trascrivi/trascrivi.sh`,
  );
  const spy = spyOn(logMod, "log");
  w('{"groupChatId":-5,"transcribeCmd":"/bin/t","usage":{"windows":{"a":0}}}');
  const o = loadRouterConfig(d);
  expect(o?.transcribeCmd).toBe("/bin/t");
  expect(o).not.toHaveProperty("usage");
  expect(
    spy.mock.calls.filter((c) => c[0] === "router.config_usage_ignored"),
  ).toHaveLength(1);
  spy.mockRestore();
  w('{"groupChatId":5}');
  expect(() => loadRouterConfig(d)).toThrow();
});

test("router.json: cost caps are optional positive numbers", () => {
  const d = tmp();
  const w = (s: string) => writeFileSync(join(d, "router.json"), s);
  w('{"groupChatId":-5}');
  expect(loadRouterConfig(d)?.costCapChatUsd).toBeUndefined();
  w('{"groupChatId":-5,"costCapChatUsd":5,"costCapDayUsd":12.5}');
  expect(loadRouterConfig(d)).toMatchObject({
    costCapChatUsd: 5,
    costCapDayUsd: 12.5,
  });
  for (const bad of ["0", "-1", '"5"', "null", "1e999", '"NaN"']) {
    w(`{"groupChatId":-5,"costCapDayUsd":${bad}}`);
    expect(() => loadRouterConfig(d)).toThrow(/invalid/);
  }
});

test("router.json: fileRoots default empty, ~ expanded, relative rejected", () => {
  const d = tmp();
  const w = (s: string) => writeFileSync(join(d, "router.json"), s);
  w('{"groupChatId":-5}');
  expect(loadRouterConfig(d)?.fileRoots).toEqual([]);
  w('{"groupChatId":-5,"fileRoots":["~/Documents","/srv/x"]}');
  expect(loadRouterConfig(d)?.fileRoots).toEqual([
    `${home()}/Documents`,
    "/srv/x",
  ]);
  w('{"groupChatId":-5,"fileRoots":["docs"]}');
  expect(() => loadRouterConfig(d)).toThrow(/invalid/);
});

test("router.json: presenceMinutes default 5, bounds 0-60, old file loads", () => {
  const d = tmp();
  const w = (s: string) => writeFileSync(join(d, "router.json"), s);
  w('{"groupChatId":-5}');
  expect(loadRouterConfig(d)?.presenceMinutes).toBe(5);
  w('{"groupChatId":-5,"presenceMinutes":0}');
  expect(loadRouterConfig(d)?.presenceMinutes).toBe(0);
  w('{"groupChatId":-5,"presenceMinutes":60}');
  expect(loadRouterConfig(d)?.presenceMinutes).toBe(60);
  for (const bad of ["-1", "61", "2.5", '"5"']) {
    w(`{"groupChatId":-5,"presenceMinutes":${bad}}`);
    expect(() => loadRouterConfig(d)).toThrow(/invalid/);
  }
});

test("router.json: inboxMaxMB default 500, bounds 10..10000 integer", () => {
  const d = tmpDir("cfg-");
  const w = (s: string) => writeFileSync(join(d, "router.json"), s);
  w('{"groupChatId":-5}');
  expect(loadRouterConfig(d)?.inboxMaxMB).toBe(500);
  w('{"groupChatId":-5,"inboxMaxMB":10}');
  expect(loadRouterConfig(d)?.inboxMaxMB).toBe(10);
  w('{"groupChatId":-5,"inboxMaxMB":10000}');
  expect(loadRouterConfig(d)?.inboxMaxMB).toBe(10000);
  for (const v of ["9", "10001", "50.5", '"5"']) {
    w(`{"groupChatId":-5,"inboxMaxMB":${v}}`);
    expect(() => loadRouterConfig(d)).toThrow();
  }
});
