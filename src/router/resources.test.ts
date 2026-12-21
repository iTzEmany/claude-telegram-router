import { expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import type { Session } from "./registry.ts";
import { createResources, NONE_TEXT } from "./resources.ts";

const GROUP = -1001234567890;
const NOW = 1_800_000_000_000;
const SID = "sess-4f1e9c2a";
const LIVE = new Set([0, 1, 111, 222, 333, 444, 555, 4194305]);
const chat: Session = {
  claudePid: 111,
  projectDir: "/p/proj",
  conn: null,
  threadId: 42,
  topicName: "telegram-router",
  startedAt: 0,
  lastActivity: 0,
};
const untitled: Session = {
  ...chat,
  claudePid: 444,
  projectDir: "/p/other",
  threadId: null,
  topicName: "",
};

function setup() {
  const dir = tmpDir("res-");
  const holder = (name: string, body: string, ageMin: number) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    const t = (NOW - ageMin * 60_000) / 1000;
    utimesSync(p, t, t);
  };
  const res = createResources({
    groupChatId: GROUP,
    lockDir: dir,
    byPid: (pid) => (pid === 111 ? chat : pid === 444 ? untitled : undefined),
    isAlive: (pid) => LIVE.has(pid),
    now: () => NOW,
  });
  return { dir, holder, res };
}

test("a live holder shows the serial, the chat with its link, since, the package", async () => {
  const { holder, res } = setup();
  holder("0a1b2c3d.holder", `111 ${SID} com.example.app\n`, 75);
  const t = await res.text();
  const lines = t.split("\n");
  expect(lines[0]).toBe("🔒 Risorse in uso");
  expect(lines[1]).toMatch(
    /^📱 0a1b2c3d · telegram-router \(https:\/\/t\.me\/c\/1234567890\/42\) · da \d\d:\d\d \(1 h 15 min\) · com\.example\.app$/,
  );
  expect(t).not.toContain(SID);
});

test("an unknown pid is «chat sconosciuta»; sorted by serial; no pkg, no trailer", async () => {
  const { holder, res } = setup();
  holder("zz.holder", `222 ${SID}`, 5);
  holder("aa.holder", `111 ${SID}`, 0);
  const lines = (await res.text()).split("\n");
  expect(lines[1]).toStartWith("📱 aa · telegram-router");
  expect(lines[2]).toMatch(
    /^📱 zz · chat sconosciuta · da \d\d:\d\d \(5 min\)$/,
  );
});

test("dead pids are free; empty and missing dirs say none", async () => {
  const { dir, holder, res } = setup();
  expect(await res.text()).toBe(NONE_TEXT);
  holder("x.holder", `999 ${SID}`, 1);
  expect(await res.text()).toBe(NONE_TEXT);
  const gone = createResources({
    groupChatId: GROUP,
    lockDir: join(dir, "missing"),
    byPid: () => undefined,
  });
  expect(await gone.text()).toBe(NONE_TEXT);
});

test("a holder past the TTL is «scaduto»", async () => {
  const { holder, res } = setup();
  holder("s.holder", `333 ${SID} pkg`, 121);
  expect(await res.text()).toEndWith("(2 h 1 min) · pkg · scaduto");
});

test("holder size boundary: exactly 4096 bytes accepted, 4097 refused", async () => {
  const { holder, res } = setup();
  const head = `111 ${SID} pkg`;
  holder("edge.holder", head + "x".repeat(4096 - head.length), 1);
  holder("over.holder", `222 ${SID} ${"x".repeat(4097 - SID.length - 5)}`, 1);
  const t = await res.text();
  expect(t).toContain("📱 edge ·");
  expect(t).not.toContain("over");
});

test("symlinks, oversized, malformed, bad names and .lock files are skipped", async () => {
  const { dir, holder, res } = setup();
  const outside = join(tmpDir("res-o-"), "target");
  writeFileSync(outside, `111 ${SID} pkg`);
  symlinkSync(outside, join(dir, "link.holder"));
  holder("big.holder", `111 ${SID} pkg${" ".repeat(4100)}`, 1); // valid once trimmed
  holder("nopid.holder", `x ${SID}`, 1);
  holder("nosess.holder", "111", 1);
  holder("pid0.holder", `0 ${SID}`, 1);
  holder("pid1.holder", `1 ${SID}`, 1);
  holder("pidbig.holder", `4194305 ${SID}`, 1);
  holder("bad name.holder", `111 ${SID}`, 1);
  holder("0a1b2c3d.lock", `111 ${SID}`, 1);
  holder("ok.holder", `111 ${SID}`, 1);
  const t = await res.text();
  expect(t.split("\n")).toHaveLength(2);
  expect(t).toContain("📱 ok ·");
  expect(t).not.toContain(SID);
});

test("parsed like device.sh's `read -r pid sess`: a held device is never shown free", async () => {
  const { holder, res } = setup();
  holder("a1.holder", `111  ${SID}\tpkg.one`, 1); // runs of whitespace
  holder("a2.holder", `111 ${SID} pkg.two extra words`, 1); // pkg with a space: field 3
  holder("a3.holder", `111 ${"s".repeat(300)} pkg.three`, 1); // long session
  holder("a4.holder", `111 ${SID} \u202Epkg\u0007`, 1); // unsafe pkg: line without it
  holder("a5.holder", `  111 ${SID}\n222 x pkg.second`, 1); // first line only
  const t = await res.text();
  const lines = t.split("\n");
  expect(lines).toHaveLength(6);
  expect(lines[1]).toEndWith(" · pkg.one");
  expect(lines[2]).toEndWith(" · pkg.two");
  expect(lines[3]).toEndWith(" · pkg.three");
  expect(lines[4]).toMatch(/^📱 a4 · .*\(1 min\)$/);
  expect(lines[5]).toMatch(/^📱 a5 · telegram-router .*\(1 min\)$/);
  expect(t).not.toContain("\u202E");
  expect(t).not.toContain(SID);
  expect(t).not.toContain("sss");
});

test("an empty topic name shows the project folder; no thread means no link", async () => {
  const { holder, res } = setup();
  holder("u.holder", `444 ${SID}`, 1);
  expect((await res.text()).split("\n")[1]).toMatch(/^📱 u · other · da /);
});

test("sorted by serial whatever the creation order", async () => {
  const { holder, res } = setup();
  for (const n of ["c", "a", "b"]) holder(`${n}.holder`, `222 ${SID}`, 1);
  const lines = (await res.text()).split("\n").slice(1);
  expect(lines.map((l) => l.split(" ")[1])).toEqual(["a", "b", "c"]);
});

test("an unreadable or hard-linked holder is skipped, the others still list", async () => {
  const { dir, holder, res } = setup();
  holder("locked.holder", `111 ${SID}`, 1);
  chmodSync(join(dir, "locked.holder"), 0o000);
  holder("hl.holder", `111 ${SID}`, 1);
  linkSync(join(dir, "hl.holder"), join(dir, "hl2.holder"));
  holder("ok.holder", `222 ${SID}`, 1);
  const lines = (await res.text()).split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toStartWith("📱 ok ·");
});

test("the whole text is capped at 4000 characters", async () => {
  const { holder, res } = setup();
  for (let i = 0; i < 60; i++)
    holder(
      `${String(i).padStart(2, "0")}${"x".repeat(60)}.holder`,
      `555 ${SID}`,
      1,
    );
  expect((await res.text()).length).toBeLessThanOrEqual(4000);
});

test("a topic name with newline or bidi characters cannot fake a line", async () => {
  const { holder, dir } = setup();
  holder("0a1b2c3d.holder", `111 ${SID}\n`, 1);
  const res = createResources({
    groupChatId: GROUP,
    lockDir: dir,
    byPid: () => ({ ...chat, topicName: "a\n📱 fake‮b 👨‍👩‍👧" }),
    isAlive: () => true,
    now: () => NOW,
  });
  const t = await res.text();
  expect(t.split("\n")).toHaveLength(2);
  expect(t).not.toContain("‮");
  expect(t).toContain("👨\u200d👩\u200d👧"); // ZWJ emoji sequences survive
});

test("default liveness is device.sh's kill -0: a pid we may not signal (EPERM) is not held", async () => {
  const dir = tmpDir("res-");
  writeFileSync(join(dir, "s.holder"), `1 ${SID}\n`); // pid 1 exists; unprivileged kill -0 gives EPERM
  writeFileSync(join(dir, "t.holder"), `${process.pid} ${SID}\n`);
  const res = createResources({
    groupChatId: GROUP,
    lockDir: dir,
    byPid: () => undefined,
  });
  const t = await res.text();
  expect(t).toContain("📱 t ");
  if (process.getuid?.() !== 0) expect(t).not.toContain("📱 s ");
});
