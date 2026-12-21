import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { golden } from "./golden.ts";
import { tmpDir } from "./setup.ts";

test("equal text passes, different text fails and shows both", () => {
  const dir = tmpDir("gold-");
  writeFileSync(join(dir, "a.html"), "<b>x</b>\n");
  golden("a", "<b>x</b>\n", dir);
  expect(() => golden("a", "<b>y</b>\n", dir)).toThrow(
    /differs[\s\S]*<b>x<[\s\S]*<b>y</,
  );
});

test("a missing file fails with the way to record it; nothing is written", () => {
  const dir = tmpDir("gold-");
  expect(() => golden("nope", "t", dir)).toThrow(/missing.*UPDATE_GOLDEN=1/);
  expect(() => readFileSync(join(dir, "nope.html"))).toThrow();
});

test("UPDATE_GOLDEN=1 writes and rewrites", () => {
  const dir = tmpDir("gold-");
  process.env.UPDATE_GOLDEN = "1"; // setup.ts restores the env after the test
  golden("w", "one", dir);
  expect(readFileSync(join(dir, "w.html"), "utf8")).toBe("one");
  golden("w", "two", dir);
  expect(readFileSync(join(dir, "w.html"), "utf8")).toBe("two");
  delete process.env.UPDATE_GOLDEN;
  golden("w", "two", dir);
});

test("a name cannot leave the golden dir", () => {
  expect(() => golden("../x", "t", tmpDir("gold-"))).toThrow(/bad name/);
});
