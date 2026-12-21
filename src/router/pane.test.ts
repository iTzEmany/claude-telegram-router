import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { canType, defaultPaneDeps, type PaneDeps, verifyPane } from "./pane.ts";
import type { Session } from "./registry.ts";

let root: string;
beforeEach(() => {
  root = tmpDir("pane-");
  // 300 (pane shell) -> 400 (claude, comm with ") (") -> 500 plugin; 900 unrelated
  for (const [pid, ppid, comm] of [
    [300, 1, "bash"],
    [400, 300, "cl) (aude"],
    [900, 1, "other"],
  ] as const) {
    mkdirSync(join(root, String(pid)));
    writeFileSync(
      join(root, String(pid), "stat"),
      `${pid} (${comm}) S ${ppid} 0 0`,
    );
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sess = (o: Partial<Session> = {}): Session => ({
  claudePid: 400,
  projectDir: "/p",
  tmuxSocket: "/tmp/s",
  tmuxPane: "%3",
  conn: { id: 1, send() {}, close() {} },
  threadId: 1,
  topicName: "t",
  startedAt: 0,
  lastActivity: 0,
  ...o,
});
const deps = (out: string | Error, argvs: string[][] = []): PaneDeps => ({
  procRoot: root,
  run: async (argv) => {
    argvs.push(argv);
    if (out instanceof Error) throw out;
    return out;
  },
});

test("canType: needs pane and live connection, with a reason", () => {
  expect(canType(sess())).toEqual({ ok: true });
  expect(canType(sess({ tmuxPane: undefined }))).toMatchObject({ ok: false });
  expect(canType(sess({ tmuxSocket: undefined }))).toMatchObject({ ok: false });
  const r = canType(sess({ conn: null }));
  expect(r.ok === false && r.reason.length > 0).toBe(true);
});

test("verifyPane: pane pid is an ancestor or the claude pid itself", async () => {
  const argvs: string[][] = [];
  expect(await verifyPane(sess(), deps("300\n", argvs))).toBe(true);
  expect(argvs[0]).toEqual([
    "tmux",
    "-S",
    "/tmp/s",
    "display-message",
    "-p",
    "-t",
    "%3",
    "#{pane_pid}",
  ]);
  expect(await verifyPane(sess(), deps("400\n"))).toBe(true);
});

test("verifyPane: unrelated pid, tmux error or garbage is false", async () => {
  expect(await verifyPane(sess(), deps("900\n"))).toBe(false);
  expect(await verifyPane(sess(), deps(new Error("timeout")))).toBe(false);
  expect(await verifyPane(sess(), deps("abc"))).toBe(false);
  expect(await verifyPane(sess({ claudePid: 777 }), deps("300"))).toBe(false);
});

test("verifyPane: no pane, or a malformed pane id, never reaches tmux", async () => {
  const argvs: string[][] = [];
  expect(
    await verifyPane(sess({ tmuxPane: undefined }), deps("300", argvs)),
  ).toBe(false);
  expect(
    await verifyPane(sess({ tmuxPane: "%3; rm" }), deps("300", argvs)),
  ).toBe(false);
  expect(await verifyPane(sess({ tmuxPane: "-t" }), deps("300", argvs))).toBe(
    false,
  );
  expect(argvs).toEqual([]);
});

test("canType is false without a connection even when verifyPane would pass", async () => {
  const s = sess({ conn: null });
  expect(canType(s).ok).toBe(false);
  expect(await verifyPane(s, deps("300"))).toBe(false);
});

test("verifyPane: multi-line or trailing junk output is false; pid <= 1 never matches", async () => {
  expect(await verifyPane(sess(), deps("300\n400\n"))).toBe(false);
  expect(await verifyPane(sess(), deps("300 x"))).toBe(false);
  expect(await verifyPane(sess({ claudePid: 1 }), deps("1"))).toBe(false);
});

test("verifyPane: ancestor walk is capped", async () => {
  // chain 2000 -> 2001 -> ... -> 2070 (70 hops); pane pid is the far end
  for (let i = 2000; i < 2070; i++) {
    mkdirSync(join(root, String(i)));
    writeFileSync(join(root, String(i), "stat"), `${i} (x) S ${i + 1} 0`);
  }
  expect(await verifyPane(sess({ claudePid: 2000 }), deps("2069"))).toBe(false);
  expect(await verifyPane(sess({ claudePid: 2000 }), deps("2010"))).toBe(true);
});

test("defaultPaneDeps.run: output, non-zero exit throws, hung child settles at the deadline", async () => {
  expect(await defaultPaneDeps.run(["echo", "hi"], 1000)).toBe("hi\n");
  expect(defaultPaneDeps.run(["false"], 1000)).rejects.toThrow();
  for (const argv of [
    ["sleep", "5"],
    ["sh", "-c", "sleep 5 & wait"],
  ]) {
    const t = Date.now();
    await expect(defaultPaneDeps.run(argv, 200)).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(500);
  }
});
