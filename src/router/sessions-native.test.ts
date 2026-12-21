// Dispatch of the hook's `question` / `question_end` (Phase 34): session from the registry, never from the message.
import { expect, test } from "bun:test";
import type { Conn } from "./conn.ts";
import type { Session } from "./registry.ts";
import { createSessions } from "./sessions.ts";

const q = {
  question: "q",
  header: "h",
  multiSelect: false,
  options: [{ label: "a" }, { label: "b" }],
};
function setup(
  sessions: Record<number, Partial<Session>>,
  known: string[] = [],
) {
  const calls: string[] = [];
  const dispatch = createSessions({
    registry: { byPid: (p: number) => sessions[p] } as never,
    topicSend: {} as never,
    forms: {
      openNative: (s: Session, id: string) =>
        void calls.push(`open:${s.claudePid}:${id}`),
      hasNative: (pid: number, id: string) => known.includes(`${pid}:${id}`),
      closeNative: (id: string, r: object) =>
        void calls.push(`close:${id}:${Object.keys(r)[0]}`),
    } as never,
  } as never).dispatch;
  const conn = {} as Conn;
  return { calls, send: (m: object) => dispatch(conn, m as never) };
}
const base = { v: 1, claudePid: 7, toolUseId: "t1" };

test("question opens a form for the registry session only", () => {
  const t = setup({
    7: { claudePid: 7, threadId: 5 },
    8: { claudePid: 8, threadId: null },
  });
  t.send({ type: "question", ...base, questions: [q] });
  t.send({ type: "question", ...base, claudePid: 9, questions: [q] }); // unknown pid
  t.send({ type: "question", ...base, claudePid: 8, questions: [q] }); // no topic yet
  expect(t.calls).toEqual(["open:7:t1"]);
});

test("question_end: answers or rejected for the owner's pid; other pid and unknown id do nothing", () => {
  const t = setup({}, ["7:t1"]);
  t.send({ type: "question_end", ...base, answers: { q: "a" } });
  t.send({ type: "question_end", ...base, rejected: true });
  t.send({ type: "question_end", ...base, claudePid: 8, rejected: true }); // another chat's pid, real id
  t.send({ type: "question_end", ...base, toolUseId: "nope", rejected: true });
  expect(t.calls).toEqual(["close:t1:answers", "close:t1:rejected"]);
});
