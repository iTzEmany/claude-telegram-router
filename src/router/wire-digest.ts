import type { createCallbacks } from "./callbacks.ts";
import type { createForms } from "./forms.ts";
import type { createStatus } from "./status.ts";

export type DigestSources = {
  forms: ReturnType<typeof createForms>;
  cbs: ReturnType<typeof createCallbacks>;
  status: ReturnType<typeof createStatus>;
};

// What the digest reads live from forms, permission buttons and status (late-bound: they are made after the digest).
export const digestFeeds = (src: () => DigestSources) => ({
  openItems: (s: Parameters<DigestSources["forms"]["openMids"]>[0]) => [
    ...src()
      .forms.openMids(s)
      .map(({ mid, n }) => ({
        kind: "form" as const,
        messageId: mid,
        count: n,
      })),
    ...src()
      .cbs.pendingFor(s)
      .flatMap((p) =>
        p.messageId === undefined
          ? []
          : [{ kind: "permission" as const, messageId: p.messageId }],
      ),
  ],
  state: (pid: number) => src().status.stateOf(pid),
});
