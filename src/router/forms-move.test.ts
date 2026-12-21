// A move that throws after the switch leaves no stale tap id on the question.
import { expect, test } from "bun:test";
import { createMove } from "./forms-move.ts";
import type { Form, Q } from "./forms-native.ts";
import { ownsMid, tapAdd } from "./forms-store.ts";
import type { Session } from "./registry.ts";

test("an exception after the switch: a later move does not keep the leftover old id", async () => {
  const s = { claudePid: 1, threadId: 5 } as Session;
  const f: Form = {
    id: "a1",
    session: s,
    seq: 0,
    last: 0,
    qs: [
      {
        def: { question: "D", options: ["a"] },
        chosen: new Set(),
        mid: 10,
        at: 1,
      },
    ],
  };
  const forms = new Map([[f.id, f]]);
  let mid = 20;
  let boom = true;
  const move = createMove({
    ctx: {
      queue: { push: (fn: () => unknown) => Promise.resolve(fn()), size: 0 },
      groupChatId: -1001,
    } as never,
    d: {
      isLive: () => true,
    } as never,
    events: { rings: () => false } as never,
    out: {
      post: () => ({
        seq: 1,
        done: Promise.resolve({ ok: true, mid: ++mid }),
      }),
      del: async () => false,
      clear() {},
      edit() {},
    } as never,
    forms,
    now: () => 1_000,
    stopped: () => false,
    persist: () => true,
    renderQ: () => "t",
    markupQ: () => ({}) as never,
    refreshQ: () => {
      if (boom) {
        boom = false;
        throw new Error("x");
      }
    },
    end: () => {},
    commit: () => true,
    record: () => {},
    lastOpen: () => 0,
  });
  const q0 = f.qs[0] as Q;
  tapAdd(q0, 99); // a leftover of an earlier failed move
  await move.bump(f, true); // 10 -> 21; the delete fails, refreshQ is not reached when sig is unchanged
  q0.chosen.add(0); // changes the signature during the next move
  await move.bump(f, true);
  expect(ownsMid(f.qs[0], 99)).toBe(false);
  expect(ownsMid(f.qs[0], q0.mid as number)).toBe(true);
});
