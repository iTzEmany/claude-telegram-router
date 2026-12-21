// The tap set (one set of message ids whose taps count on a question) and the persisted forms.json shape.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tmpDir } from "../test/setup.ts";
import type { Form, Q } from "./forms-native.ts";
import {
  loadForms,
  ownsMid,
  snapshot,
  tapAdd,
  tapDel,
  writeForms,
} from "./forms-store.ts";

const q = (mid?: number): Q => ({
  def: { question: "D", options: ["a", "b"] },
  chosen: new Set(),
  mid,
});
const never = () => false;

test("a move in flight: the current message, the copy and the old one count; after the move only the new one", () => {
  const x = q(10);
  expect(ownsMid(x, 10)).toBe(true);
  expect(ownsMid(x, 11)).toBe(false);
  tapAdd(x, 11); // copy sent
  expect(ownsMid(x, 11)).toBe(true);
  // switch: the old one stays tappable until its delete lands
  tapAdd(x, 10);
  tapDel(x, 11);
  x.mid = 11;
  expect(ownsMid(x, 10) && ownsMid(x, 11)).toBe(true);
  tapDel(x, 10); // delete landed
  expect(ownsMid(x, 10)).toBe(false);
  expect(ownsMid(x, 11)).toBe(true);
  expect(ownsMid(undefined, 11)).toBe(false);
});

test("a file written with next/prev loads; what is written has no in-flight ids and keeps the old reader's keys", () => {
  const dir = tmpDir("forms-store");
  const file = join(dir, "forms.json");
  const old = {
    v: 1,
    forms: [
      {
        id: "a1",
        pid: 7,
        threadId: 5,
        toolUseId: "tu1",
        mid: 50,
        at: 9,
        qs: [
          {
            def: { question: "D", options: ["a", "b"] },
            chosen: [],
            mid: 50,
            next: 51,
            prev: 49,
            at: 9,
          },
        ],
      },
    ],
    pending: [],
    applied: ["c1"],
  };
  writeFileSync(file, JSON.stringify(old));
  const r = loadForms(file, {
    isAlive: () => true,
    stale: never,
    now: () => 1,
  });
  expect(r?.forms[0]?.qs[0]?.mid).toBe(50);
  expect(r?.forms[0]?.qs[0]?.mids).toBeUndefined();
  expect(r?.applied).toEqual(["c1"]);

  const f = r?.forms[0] as Form;
  tapAdd(f.qs[0] as Q, 77);
  expect(
    writeForms(
      file,
      snapshot([f], () => undefined, ["c1"]),
      false,
    ),
  ).toBe(true);
  const out = JSON.parse(readFileSync(file, "utf8"));
  expect(out.pending).toEqual([]);
  expect(out.forms[0].mid).toBe(50);
  expect(out.forms[0].at).toBe(9);
  expect(JSON.stringify(out)).not.toMatch(/"(next|prev|mids)"/);
  expect(
    loadForms(file, { isAlive: () => true, stale: never, now: () => 1 })?.forms
      .length,
  ).toBe(1);
});

// b4c576b's forms.json schema, copied literally (src/router/forms.ts at that commit).
const oldQ = z.object({
  def: z.object({
    question: z.string(),
    header: z.string().optional(),
    options: z.array(z.string()).max(8),
    multiSelect: z.boolean().optional(),
    descriptions: z.array(z.string()).max(8).optional(),
  }),
  chosen: z.array(z.number().int().nonnegative()),
  gone: z.boolean().optional(),
  answer: z.string().optional(),
  shown: z.string().optional(),
  mid: z.number().int().positive().optional(),
  at: z.number().optional(),
  other: z.boolean().optional(),
});
const oldFile = z.object({
  v: z.literal(1),
  forms: z.array(
    z.object({
      id: z.string().regex(/^[0-9a-z]{1,24}$/),
      pid: z.number().int().positive(),
      sid: z.string().optional(),
      threadId: z.number().int().nullable(),
      toolUseId: z.string().max(128).optional(),
      qs: z.array(oldQ).min(1),
      mid: z.number().int().positive().optional(),
      at: z.number().optional(),
      rem: z.object({ mid: z.number().int(), at: z.number() }).optional(),
      since: z.number().optional(),
    }),
  ),
  applied: z.array(z.string()).optional(),
});

test("the previous reader loads what is written now: a queued question has no mid (it posts it), never a foreign one", () => {
  const form = (qs: Q[]): Form =>
    ({
      id: "a1",
      session: { claudePid: 7, threadId: 5 },
      qs,
      toolUseId: "tu1",
    }) as never;
  const posted = { ...q(50), at: 9 };
  const queued = { ...q(), seq: 3 };
  const landed = { ...q(60), at: 9, copy: 61 }; // a move whose copy landed
  const out = JSON.parse(
    JSON.stringify(
      snapshot(
        [form([posted, queued]), form([landed]), form([{ ...q(), seq: 4 }])],
        () => undefined,
        [],
      ),
    ),
  );
  const old = oldFile.parse(out); // unknown keys (seq, copy) are stripped, as before
  const [mixed, moved, onlyQueued] = old.forms;
  expect(mixed?.qs.map((x) => x.mid)).toEqual([50, undefined]); // the old reader posts the mid-less one
  expect(moved?.qs[0]?.mid).toBe(60); // its own message, not the copy
  expect(onlyQueued?.mid).toBe(2147483647); // a placeholder no message has
  expect(onlyQueued?.qs[0]?.mid).toBeUndefined();
});
