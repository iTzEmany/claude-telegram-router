import type { WireQuestions } from "../shared/protocol.ts";
import { cut } from "../shared/text.ts";
import { type AskWait, sameQuestions } from "./ask-wait.ts";
import { bound } from "./buttons.ts";
import type { Events } from "./events.ts";
import type { Form } from "./forms-native.ts";
import type { Session } from "./registry.ts";

const MAX_FORMS = 100;
const CLOSED_NATIVE_MAX = 200;

/** Opening and closing of native AskUserQuestion forms by the hook (`question`, `question_end`). */
export function createOpen(h: {
  forms: Map<string, Form>;
  d: {
    asks?: AskWait;
    status?: {
      hold(s: Session, k: string): void;
      release(s: Session, k: string): void;
    };
  };
  events: Events;
  bootId: string;
  bump: (f: Form, direct?: boolean) => Promise<void>;
  end: (f: Form, why: string, only?: number[]) => void;
  close: (f: Form, tap: string) => void;
  refreshQ: (f: Form, qi: number, why?: string) => void;
}) {
  const { forms, d, events, bootId, bump, end, close, refreshQ } = h;
  let counter = 0;
  const closedNative = new Set<string>(); // last CLOSED_NATIVE_MAX ids: a late `question` must not reopen a dialog that ended
  const newId = () => {
    let id: string;
    do id = `${bootId}${(++counter).toString(36)}`;
    while (forms.has(id));
    return id;
  };

  /** A native AskUserQuestion dialog opened (hook `question`): its own form, whatever else is open. Duplicate id: ignored. */
  function openNative(s: Session, toolUseId: string, qs: WireQuestions) {
    if (
      closedNative.has(toolUseId) ||
      [...forms.values()].some(
        (x) =>
          x.toolUseId === toolUseId ||
          // already opened from the waiting hook (router was down when the dialog opened)
          (x.pane && sameQuestions(x, s.claudePid, qs)),
      )
    )
      return;
    const f: Form = {
      id: newId(),
      session: s,
      seq: 0,
      last: 0,
      toolUseId,
      qs: qs.map((q) => ({
        chosen: new Set<number>(),
        def: {
          question: q.question,
          header: q.header,
          multiSelect: q.multiSelect,
          options: q.options.map((o) => o.label),
          descriptions: q.options.map((o) => o.description ?? ""),
        },
      })),
    };
    forms.set(f.id, f);
    d.status?.hold(s, `f:${f.id}`);
    bound(forms, MAX_FORMS, (_, v) =>
      d.status?.release(v.session, `f:${v.id}`),
    );
    f.notify = true;
    events.emit("form", s);
    void bump(f, true);
  }

  // a form built from the pane has no tool id: any question_end of its chat closes it
  // `late` (a question_end the hook found in the transcript after the fact): a pane form whose hook still waits is
  // another, still open dialog; only an exact id closes it
  const findNative = (toolUseId: string, pid?: number, late?: boolean) =>
    [...forms.values()].find((x) => x.toolUseId === toolUseId) ??
    [...forms.values()].find(
      (x) =>
        x.pane &&
        pid !== undefined &&
        x.session.claudePid === pid &&
        !(late && d.asks?.of(x)),
    );

  /** The dialog ended in the terminal (hook `question_end`): answered (`answers` by question text) or rejected. */
  function closeNative(
    toolUseId: string,
    result: { answers: Record<string, string> } | { rejected: true },
    pid?: number,
    late?: boolean,
  ) {
    const f = findNative(toolUseId, pid, late);
    if (!f) return;
    const answers = "answers" in result ? result.answers : undefined;
    f.late = late; // a late end comes from the dead dialog's own hook: it must not close another one's waiter
    closedNative.add(toolUseId);
    if (closedNative.size > CLOSED_NATIVE_MAX)
      closedNative.delete(closedNative.values().next().value as string);
    end(f, answers ? "risposto nel terminale" : "annullata nel terminale", []);
    close(f, answers ? "già risposto" : "annullata nel terminale");
    // R-137: the terminal's answers for every question; one missing from `answers` was answered without text
    for (const [qi, q] of f.qs.entries()) {
      const a =
        answers && Object.hasOwn(answers, q.def.question)
          ? answers[q.def.question]
          : undefined;
      const why = !answers
        ? "annullata nel terminale"
        : a === undefined
          ? "risposto nel terminale"
          : `risposto nel terminale: ${q.def.header || `domanda ${qi + 1}`}: ${cut(a, 300, "…")}`;
      if (q.answer === undefined) refreshQ(f, qi, why);
      else {
        // answered on Telegram first: show the terminal's answer instead (clears the keyboard too)
        q.answer = undefined;
        q.shown = undefined;
        q.gone = undefined;
        refreshQ(f, qi, why);
      }
    }
  }

  return { openNative, closeNative, newId, findNative };
}
