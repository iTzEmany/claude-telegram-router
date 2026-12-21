import { expect, test } from "bun:test";

const run = (...args: string[]) =>
  Bun.spawnSync(
    [process.execPath, new URL("./main.ts", import.meta.url).pathname, ...args],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );

test("help prints usage and exits 0", () => {
  for (const args of [[], ["help"]]) {
    const r = run(...args);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("Usage: telegram-router");
  }
});

test("unknown command prints usage on stderr and exits 2", () => {
  const r = run("nope");
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain("Usage: telegram-router");
});

test("status with no router running says the service is down and exits 1", () => {
  const r = Bun.spawnSync(
    [
      process.execPath,
      new URL("./main.ts", import.meta.url).pathname,
      "status",
    ],
    {
      stdout: "pipe",
      env: { ...process.env, XDG_RUNTIME_DIR: "/tmp/claude-none" },
    },
  );
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain(
    "systemctl --user status telegram-router",
  );
});

test("logs prints the journalctl command with -n", () => {
  const r = run("logs", "-n", "7");
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain(
    "journalctl --user -u telegram-router -n 7 --no-pager",
  );
});

test("logs with a bad -n exits 2 with usage on stderr", () => {
  for (const n of ["abc", "0", "-3"]) {
    const r = run("logs", "-n", n);
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("Usage");
  }
});

test("logs with extra args and status with an unknown flag exit 2", () => {
  expect(run("logs", "-n", "5", "x").exitCode).toBe(2);
  expect(run("logs", "foo").exitCode).toBe(2);
  expect(run("status", "--bogus").exitCode).toBe(2);
  expect(run("status", "--line", "x").exitCode).toBe(2);
});

test("restart with extra args exits 2 with usage (never runs systemctl)", () => {
  const r = run("restart", "now");
  expect(r.exitCode).toBe(2);
  expect(r.stderr.toString()).toContain("Usage: telegram-router restart");
});
