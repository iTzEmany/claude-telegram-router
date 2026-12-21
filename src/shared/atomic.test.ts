import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { _resetForTest, writeFileAtomic } from "./atomic.ts";

test("writeFileAtomic", () => {
  const dir = tmpDir("atomic-");
  const p = join(dir, "f.json");
  writeFileAtomic(p, "one");
  expect(readFileSync(p, "utf8")).toBe("one");
  expect(statSync(p).mode & 0o777).toBe(0o600);
  writeFileAtomic(p, "two");
  expect(readFileSync(p, "utf8")).toBe("two");
  expect(readdirSync(dir)).toEqual(["f.json"]);
});

test("writeFileAtomic failures leave no tmp and keep the old file", () => {
  const dir = tmpDir("atomic-");
  expect(() => writeFileAtomic(join(dir, "nope", "f"), "x")).toThrow();
  const target = join(dir, "d");
  mkdirSync(target);
  expect(() => writeFileAtomic(target, "x")).toThrow();
  expect(readdirSync(dir)).toEqual(["d"]);
  const f = join(dir, "f");
  writeFileAtomic(f, "old");
  expect(() => writeFileAtomic(join(f, "x"), "new")).toThrow();
  expect(readFileSync(f, "utf8")).toBe("old");
});

test("a failing directory fsync after the rename does not throw: the new file is in place", () => {
  const dir = tmpDir("atomic-");
  const p = join(dir, "f");
  const real = fs.fsyncSync;
  spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error("EINVAL");
    return real(fd);
  }) as typeof real);
  _resetForTest();
  const err = spyOn(process.stderr, "write").mockImplementation(
    (() => true) as never,
  );
  let lines: string[];
  try {
    writeFileAtomic(p, "new");
    writeFileAtomic(p, "newer");
    lines = err.mock.calls.map((c) => String(c[0]));
  } finally {
    err.mockRestore();
  }
  expect(readFileSync(p, "utf8")).toBe("newer");
  expect(readdirSync(dir)).toEqual(["f"]);
  expect(lines).toEqual(["atomic.dirsync_error code=unknown\n"]); // once, code only
});
