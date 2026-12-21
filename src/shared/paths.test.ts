import { afterEach, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { tmpDir } from "../test/setup.ts";
import { home, realOrNull, socketPath, stateDir, statePaths } from "./paths.ts";

test("uses XDG_RUNTIME_DIR", () => {
  expect(socketPath({ XDG_RUNTIME_DIR: "/x" })).toBe("/x/telegram-router.sock");
});

test("falls back to /run/user/<uid>", () => {
  expect(socketPath({})).toBe(
    `/run/user/${process.getuid?.() ?? 0}/telegram-router.sock`,
  );
});

test("stateDir and statePaths", () => {
  expect(stateDir({ TELEGRAM_ROUTER_STATE_DIR: "/s", HOME: "/h" })).toBe("/s");
  expect(stateDir({ HOME: "/h" })).toBe("/h/.claude/channels/telegram");
  expect(() => stateDir({})).toThrow();
  expect(statePaths("/d")).toEqual({
    env: "/d/.env",
    access: "/d/access.json",
    routerConfig: "/d/router.json",
    state: "/d/state.json",
    inbox: "/d/inbox",
  });
});

test("hostile env", () => {
  const fb = `/run/user/${process.getuid?.() ?? 0}/telegram-router.sock`;
  expect(socketPath({ XDG_RUNTIME_DIR: "" })).toBe(fb);
  expect(socketPath({ XDG_RUNTIME_DIR: "rel" })).toBe(fb);
  expect(stateDir({ TELEGRAM_ROUTER_STATE_DIR: "", HOME: "/h" })).toBe(
    "/h/.claude/channels/telegram",
  );
  expect(() => stateDir({ TELEGRAM_ROUTER_STATE_DIR: "rel" })).toThrow(
    /absolute/,
  );
  expect(() => stateDir({ TELEGRAM_ROUTER_STATE_DIR: "~/x" })).toThrow(
    /absolute/,
  );
  expect(() => stateDir({ HOME: "" })).toThrow();
});

const HOME = process.env.HOME;
afterEach(() => {
  if (HOME === undefined) delete process.env.HOME;
  else process.env.HOME = HOME;
});

test("home honours $HOME, falls back when unset", () => {
  process.env.HOME = "/h";
  expect(home()).toBe("/h");
  delete process.env.HOME;
  expect(home()).toBe(homedir());
});

test("realOrNull", () => {
  const d = tmpDir("paths-");
  expect(realOrNull(`${d}/missing`)).toBeNull();
  symlinkSync(d, `${d}/ln`);
  expect(realOrNull(`${d}/ln`)).toBe(realOrNull(d) as string);
});
