import type { RouterMessage, WireQuestions } from "../shared/protocol.ts";
import type { Conn } from "./conn.ts";

// Waiting PermissionRequest hooks of native AskUserQuestion dialogs (D-334): one open connection per claude pid. The
// router answers through it (question_answer / question_deny) instead of pressing keys; the key presser is the fallback.

const MAX_WAITERS = 16; // of the 64 connections: waiting hooks cannot starve the plugins

export type Waiter = {
  conn: Conn;
  pid: number;
  questions: WireQuestions;
  ack?: (taken: boolean) => void; // an answer/deny is waiting for question_taken
};
/** The part of a Form that identifies its dialog. */
export type FormView = {
  session: { claudePid: number };
  qs: {
    def: {
      question: string;
      header?: string;
      multiSelect?: boolean;
      options: string[];
    };
  }[];
};

/** Same pid and same questions (text, header, multiSelect, option labels, in order). */
export function sameQuestions(
  f: FormView,
  pid: number,
  qs: WireQuestions,
): boolean {
  return (
    f.session.claudePid === pid &&
    f.qs.length === qs.length &&
    f.qs.every((q, i) => {
      const w = qs[i];
      return (
        w !== undefined &&
        q.def.question === w.question &&
        (q.def.header ?? "") === w.header &&
        (q.def.multiSelect ?? false) === w.multiSelect &&
        q.def.options.length === w.options.length &&
        q.def.options.every((o, j) => o === w.options[j]?.label)
      );
    })
  );
}

export function createAskWait() {
  const waiters = new Map<number, Waiter>(); // by claudePid
  const watchers = new Set<() => void>();

  function close(w: Waiter) {
    if (waiters.get(w.pid) === w) waiters.delete(w.pid);
    w.conn.send({ type: "question_close" });
    w.ack?.(false);
    w.ack = undefined;
  }

  return {
    /** A hook connected. A newer wait of the same pid replaces the older (which is closed). False: refused. */
    add(conn: Conn, pid: number, questions: WireQuestions): Waiter | null {
      const old = waiters.get(pid);
      if (!old && waiters.size >= MAX_WAITERS) {
        conn.close();
        return null;
      }
      if (old) close(old);
      const w: Waiter = { conn, pid, questions };
      waiters.set(pid, w);
      for (const fn of [...watchers]) fn();
      return w;
    },
    forPid: (pid: number) => waiters.get(pid),
    /** The waiter of this form's dialog, if any. */
    of(f: FormView): Waiter | undefined {
      const w = waiters.get(f.session.claudePid);
      return w && sameQuestions(f, w.pid, w.questions) ? w : undefined;
    },
    /** Sends the decision; true = the hook wrote it (question_taken). False = the connection or waiter went away. */
    send(
      w: Waiter,
      msg: Extract<
        RouterMessage,
        { type: "question_deny" | "question_answer" }
      >,
    ): Promise<boolean> {
      return new Promise((ok) => {
        w.ack = ok;
        w.conn.send(msg);
      });
    },
    /** question_taken: the waiter is spent (the hook exits). */
    taken(conn: Conn) {
      for (const w of waiters.values())
        if (w.conn === conn) {
          waiters.delete(w.pid);
          w.ack?.(true);
          w.ack = undefined;
        }
    },
    close,
    /** The dialog of this form ended: the hook must stop (a terminal answer does not stop it by itself). */
    closeFor(f: FormView) {
      const w = this.of(f);
      if (w) close(w);
    },
    /** The connection ended. */
    closed(conn: Conn) {
      for (const w of [...waiters.values()])
        if (w.conn === conn) {
          waiters.delete(w.pid);
          w.ack?.(false);
          w.ack = undefined;
        }
    },
    /** Resolves when a waiter of this form is there (now or when it connects); `until` resolving first gives undefined. */
    appears(f: FormView, until: Promise<unknown>): Promise<Waiter | undefined> {
      const now = this.of(f);
      if (now) return Promise.resolve(now);
      return new Promise((ok) => {
        const fn = () => {
          const w = this.of(f);
          if (!w) return;
          watchers.delete(fn);
          ok(w);
        };
        watchers.add(fn);
        void until.then(() => {
          watchers.delete(fn);
          ok(undefined);
        });
      });
    },
  };
}
export type AskWait = ReturnType<typeof createAskWait>;
