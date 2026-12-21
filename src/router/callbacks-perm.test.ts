import { describe, expect, test } from "bun:test";
import { dialogIsMine } from "./callbacks-perm.ts";
import type { Session } from "./registry.ts";

const s = {} as Session;
const mine = ["rm -rf build"];
const other = ["ls /tmp"];

describe("dialogIsMine", () => {
  test("own set shown, other pending sets not: mine", async () => {
    const r = await dialogIsMine(async () => [true, false], s, [mine], [other]);
    expect(r).toEqual([true]);
  });
  test("a pending request's set shown: not mine", async () => {
    const r = await dialogIsMine(async () => [true, true], s, [mine], [other]);
    expect(r).toEqual([false]);
  });
  test("empty needles, no reader or a rejecting read: not mine", async () => {
    let reads = 0;
    const count = async () => {
      reads++;
      return [true];
    };
    expect(await dialogIsMine(count, s, [[]], [])).toEqual([false]);
    expect(reads).toBe(0); // all-empty needles: no pane read
    expect(await dialogIsMine(undefined, s, [mine], [])).toEqual([false]);
    const boom = () => Promise.reject(new Error("x"));
    expect(await dialogIsMine(boom, s, [mine], [other])).toEqual([false]);
  });
  test("several candidates: one read, each judged by its own set", async () => {
    let reads = 0;
    const r = await dialogIsMine(
      async () => {
        reads++;
        return [false, true, false];
      },
      s,
      [mine, other],
      [["x y z"]],
    );
    expect(r).toEqual([false, true]);
    expect(reads).toBe(1);
  });
});
