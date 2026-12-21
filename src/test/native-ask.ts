import type { Client } from "./router-harness.ts";

let n = 0;
/** Opens a native AskUserQuestion form through the hook's `question` message (option strings become labels). */
export function openQuestion(
  c: Client,
  questions: {
    question: string;
    header?: string;
    options: string[];
    multiSelect?: boolean;
  }[],
  toolUseId = `tu${++n}`,
) {
  c.send({
    type: "question",
    v: 1,
    claudePid: c.pid,
    toolUseId,
    questions: questions.map((q) => ({
      question: q.question,
      header: q.header ?? "",
      multiSelect: q.multiSelect ?? false,
      options: q.options.map((label) => ({ label })),
    })),
  } as never);
  return toolUseId;
}
