import { expect, test } from "bun:test";
import { cut } from "./text.ts";

test("cut never splits a surrogate pair and counts the suffix", () => {
  expect(cut("abc", 5)).toBe("abc");
  expect(cut("abcdef", 3)).toBe("abc");
  expect(cut("ab😀cd", 3)).toBe("ab"); // boundary inside the emoji
  expect(cut("ab😀cd", 4)).toBe("ab😀");
  expect(cut("abcdef", 4, "…")).toBe("abc…");
  expect(cut("ab😀cd", 4, "…")).toBe("ab…");
});
