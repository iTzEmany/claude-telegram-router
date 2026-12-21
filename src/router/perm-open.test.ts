import { expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { createPermOpen } from "./perm-open.ts";

const e = (mid: number) => ({ pid: 1, thread: 2, mid, html: "x" });

test("v1 round-trip", async () => {
  const f = join(tmpDir("po-"), "perm-open.json");
  const a = createPermOpen(f);
  a.add(e(1));
  await Promise.resolve();
  expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ v: 1, open: [e(1)] });
  expect(createPermOpen(f).earlier).toEqual([e(1)]);
});

test("the bare array of the previous version still loads", () => {
  const f = join(tmpDir("po-"), "perm-open.json");
  writeFileSync(f, JSON.stringify([e(1), { bad: 1 }]));
  expect(createPermOpen(f).earlier).toEqual([e(1)]);
});

test("a corrupt file logs once without content and starts empty", () => {
  const f = join(tmpDir("po-"), "perm-open.json");
  writeFileSync(f, JSON.stringify({ v: 2, secret: "zzz" }));
  const err = spyOn(process.stderr, "write").mockImplementation(
    (() => true) as never,
  );
  const p = createPermOpen(f);
  const lines = err.mock.calls.map((c) => String(c[0]));
  err.mockRestore();
  expect(p.earlier).toEqual([]);
  expect(
    lines.filter((l) => l.startsWith("router.perm_open_corrupt")),
  ).toHaveLength(1);
  expect(lines.join("")).not.toContain("zzz");
});

test("mutations of one tick share one write; remove is lazy and the next set writes it out", async () => {
  const writes: string[] = [];
  const p = createPermOpen("/x/f.json", (_f, d) => void writes.push(d));
  for (let i = 1; i <= 5; i++) p.add(e(i));
  await Promise.resolve();
  expect(writes).toHaveLength(1);
  for (let i = 1; i <= 4; i++) p.remove(i);
  await Promise.resolve();
  expect(writes).toHaveLength(1); // removes alone write nothing
  p.set(5, "done");
  p.flush();
  expect(JSON.parse(writes.at(-1) ?? "")).toEqual({
    v: 1,
    open: [{ ...e(5), html: "done" }],
  });
  expect(writes).toHaveLength(2);
});

test("an unparseable file logs the same corrupt event", () => {
  const f = join(tmpDir("po-"), "perm-open.json");
  writeFileSync(f, "{not json");
  const err = spyOn(process.stderr, "write").mockImplementation(
    (() => true) as never,
  );
  try {
    expect(createPermOpen(f).earlier).toEqual([]);
    expect(err.mock.calls.map((c) => String(c[0]))).toEqual([
      "router.perm_open_corrupt\n",
    ]);
  } finally {
    err.mockRestore();
  }
});
