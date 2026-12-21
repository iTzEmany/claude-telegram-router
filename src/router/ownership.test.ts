import { expect, test } from "bun:test";
import { Ownership } from "./ownership.ts";

const S = () => ({});

test("per-session isolation, 2000 bound with oldest evicted, drop", () => {
  const [s1, s2, s3] = [S(), S(), S()];
  const o = new Ownership();
  o.addMessage(s1, 10);
  o.addFile(s1, "f");
  expect(o.hasMessage(s1, 10)).toBe(true);
  expect(o.hasMessage(s2, 10)).toBe(false);
  expect(o.hasFile(s1, "f")).toBe(true);
  expect(o.hasFile(s2, "f")).toBe(false);

  for (let i = 1; i <= 2000; i++) {
    o.addMessage(s3, i);
    o.addFile(s3, `f${i}`);
  }
  o.addMessage(s3, 2001);
  o.addFile(s3, "f2001");
  expect(o.hasMessage(s3, 1)).toBe(false);
  expect(o.hasMessage(s3, 2)).toBe(true);
  expect(o.hasMessage(s3, 2001)).toBe(true);
  expect(o.hasFile(s3, "f1")).toBe(false);
  expect(o.hasFile(s3, "f2001")).toBe(true);

  o.drop(s1);
  expect(o.hasMessage(s1, 10)).toBe(false);
  expect(o.hasFile(s1, "f")).toBe(false);
  expect(o.hasMessage(s3, 2)).toBe(true);
});

test("re-adding an id refreshes its recency (survives eviction)", () => {
  const s = S();
  const o = new Ownership();
  for (let i = 1; i <= 2000; i++) {
    o.addMessage(s, i);
    o.addFile(s, `f${i}`);
  }
  o.addMessage(s, 1); // refresh the oldest
  o.addFile(s, "f1");
  o.addMessage(s, 2001);
  o.addFile(s, "f2001");
  expect(o.hasMessage(s, 1)).toBe(true);
  expect(o.hasMessage(s, 2)).toBe(false);
  expect(o.hasFile(s, "f1")).toBe(true);
  expect(o.hasFile(s, "f2")).toBe(false);
});

test("a dropped session never gets ids again", () => {
  const s = S();
  const o = new Ownership();
  o.drop(s);
  o.addMessage(s, 1);
  o.addFile(s, "f");
  expect(o.hasMessage(s, 1)).toBe(false);
  expect(o.hasFile(s, "f")).toBe(false);
});
