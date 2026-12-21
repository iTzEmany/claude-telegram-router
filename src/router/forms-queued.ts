import type { RouterCtx } from "./context.ts";
import type { Form, Q } from "./forms-native.ts";
import type { Out } from "./forms-out.ts";
import { open_, renderQ } from "./forms-render.ts";

type QueuedDeps = {
  forms: Map<string, unknown>;
  now: () => number;
  end: (f: Form, why: string) => void;
  persist: () => unknown;
  schedule: (f: Form) => void;
};

/** Questions whose post sits in the outbox: restored ones settle, ended forms drop or close them. */
export function createQueued(
  ctx: Pick<RouterCtx, "outbox">,
  out: Out,
  d: QueuedDeps,
) {
  return {
    // A post restored from forms.json that the outbox replays: the question gets its mid when it lands, or the form
    // ends when the post was dropped (expired, rejected, topic gone).
    settle(f: Form, q: Q, seq: number) {
      void ctx.outbox
        .settled(seq, { pid: f.session.claudePid, kind: "form" })
        .then((r) => {
          if (!d.forms.has(f.id)) return; // the form ended meanwhile: end() queued the edit that closes the message
          q.seq = undefined;
          if (!r.ok || r.mid === undefined) {
            if (q.mid === undefined) d.end(f, "domande annullate");
            else d.persist(); // a move copy that never landed: the old message stays
            return;
          }
          const old = q.mid; // a move copy: it replaces the old message
          q.mid = r.mid;
          q.at = d.now();
          if (old !== undefined) void out.del(f.session, old);
          d.persist();
          if (open_(f).some((i) => f.qs[i]?.mid === undefined)) d.schedule(f); // a question still unposted
        });
    },
    // The form ended with the question's post still queued: drop it if no call started, else close the message when it lands.
    drop(f: Form, qi: number, why: string) {
      const q = f.qs[qi];
      const seq = q?.seq;
      if (!q || seq === undefined) return;
      q.seq = undefined;
      if (ctx.outbox.cancel(seq, f.session.claudePid)) return;
      out.edit(f.session, { ref: seq }, renderQ(f, qi, why)); // durable: closes the message wherever it lands, a restart included
    },
  };
}
