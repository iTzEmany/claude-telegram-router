import { bound, buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import type { Costs } from "./costs.ts";
import { type Events, notify } from "./events.ts";
import { errorFields, log } from "./log.ts";
import { card, ICON, plain } from "./look.ts";
import type { Session } from "./registry.ts";
import { usd } from "./stats.ts";

const WARN_AT = 0.8;
const LABEL_MAX = 24;
const MAX_STOPS = 200;
const EPS = 1e-9; // float noise in sums of status-line values

/** Spending caps (R-118): a silent notice at 80 %, a ringing one at 100 %, with «⏹ stop» buttons; never an automatic stop. */
export function createCostCaps(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox">,
  d: {
    costs: Pick<Costs, "flagDay" | "unflagDay">;
    caps: { chatUsd?: number; dayUsd?: number };
    events: Events;
    working: () => { s: Session; name: string }[]; // live chats with a turn running
  },
) {
  const { keyboard } = buttonKit(ctx);
  const seen = new Map<number, { w: boolean; c: boolean }>(); // pid -> chat-cap notices sent (memory only)
  // «⏹ stop» buttons carry a router-made nonce, never a pid: a tap finds exactly the session the notice was about.
  let seq = 0;
  const stops = new Map<number, Session>();
  const stopData = (s: Session) => {
    stops.set(++seq, s);
    bound(stops, MAX_STOPS);
    return `cs:${seq}`;
  };
  const fail = (e: unknown) => log("costcaps.send_error", errorFields(e));
  // F-23: icon + bold title, the numbers in <code>, the consequence on its own line
  const capMsg = (
    icon: string,
    title: string,
    scope: string,
    total: number,
    cap: number,
    tail: string,
  ) =>
    card(
      icon,
      title,
      `▸ ${scope}: <code>${usd(total)}</code> su <code>${usd(cap)}</code>\n▸ ${tail}`,
    );
  const level = (total: number, cap: number) =>
    total >= cap - EPS ? 100 : total >= cap * WARN_AT - EPS ? 80 : 0;
  const label = (n: string) => `⏹ Ferma ${[...n].slice(0, LABEL_MAX).join("")}`;

  return {
    /** The live-checked session behind a `cs:<nonce>` button; the caller checks it is still the registry's. */
    session: (nonce: string) => {
      if (!/^\d{1,9}$/.test(nonce)) return undefined;
      const s = stops.get(Number(nonce));
      stops.delete(Number(nonce)); // single use
      return s;
    },
    /** After a positive `delta` of `s`'s chat. A failed send frees the flag, so the next delta retries. */
    onDelta(
      s: Session,
      r: { chatTotal: number; dayTotal: number; delta: number },
    ) {
      const { chatUsd, dayUsd } = d.caps;
      if (chatUsd !== undefined) {
        let f = seen.get(s.claudePid);
        if (!f) {
          // first sight (also after a router restart): what was already past a threshold is not announced again
          const before = level(r.chatTotal - r.delta, chatUsd);
          f = { w: before >= 80, c: before === 100 };
          seen.set(s.claudePid, f);
        }
        const flags = f;
        const l = level(r.chatTotal, chatUsd);
        const send = (
          key: "w" | "c",
          html: string,
          kind: "cost_warning" | "cost_cap",
        ) => {
          if (s.threadId === null) return; // no topic yet: stay unflagged so the first delta with a topic announces it
          flags[key] = true;
          const rings = d.events.rings(kind, s);
          // a durable notice (outbox); the «⏹ stop» nonce is memory only: after a router restart the button finds no chat
          void ctx.outbox
            .put({
              pid: s.claudePid,
              thread: s.threadId,
              kind: "notice",
              op: {
                m: "send",
                text: plain(html),
                html,
                ...(kind === "cost_cap"
                  ? {
                      extra: {
                        reply_markup: keyboard([
                          [["⏹ Ferma", stopData(s), "danger"]],
                        ]),
                      },
                    }
                  : {}),
              },
              silent: !rings,
            })
            .done.then((r) => {
              if (r.ok) {
                d.events.emit(kind, s);
                if (kind === "cost_cap") flags.w = true;
              } else {
                flags[key] = false;
                fail(r.error ?? new Error(r.why));
              }
            });
        };
        if (l === 100 && !f.c)
          send(
            "c",
            capMsg(
              ICON.limit,
              "Limite di spesa della chat",
              "spesa",
              r.chatTotal,
              chatUsd,
              "la chat continua finché non la fermi",
            ),
            "cost_cap",
          );
        else if (l === 80 && !f.w)
          send(
            "w",
            capMsg(
              ICON.warn,
              "80% del limite di spesa della chat",
              "spesa",
              r.chatTotal,
              chatUsd,
              "nessun blocco automatico",
            ),
            "cost_warning",
          );
      }
      if (dayUsd === undefined) return;
      const l = level(r.dayTotal, dayUsd);
      if (l === 0) return;
      // flag names carry the cap they were raised for: another configured cap is not flagged
      const n80 = `cap80:${dayUsd}`;
      const n100 = `cap100:${dayUsd}`;
      const name = l === 100 ? n100 : n80;
      if (!d.costs.flagDay(name)) return;
      if (l === 100) d.costs.flagDay(n80); // a jump past 100 % skips the 80 % notice
      const kind = l === 100 ? "cost_cap" : "cost_warning";
      const rings = d.events.rings(kind, s);
      const who = l === 100 ? d.working() : [];
      void ctx.queue
        .push(() =>
          ctx.api.sendMessage(
            ctx.groupChatId,
            l === 100
              ? capMsg(
                  ICON.limit,
                  "Limite di spesa del giorno",
                  "oggi",
                  r.dayTotal,
                  dayUsd,
                  "le chat continuano finché non le fermi",
                )
              : capMsg(
                  ICON.warn,
                  "80% del limite di spesa del giorno",
                  "oggi",
                  r.dayTotal,
                  dayUsd,
                  "nessun blocco automatico",
                ),
            {
              ...notify(rings),
              parse_mode: "HTML",
              ...(who.length
                ? {
                    reply_markup: keyboard(
                      who.map(({ s: x, name: n }) => [
                        [label(n), stopData(x), "danger"],
                      ]),
                    ),
                  }
                : {}),
            },
          ),
        )
        .then(() => void d.events.emit(kind, s))
        .catch((e) => {
          d.costs.unflagDay(name);
          fail(e);
        });
    },
    drop(s: Session) {
      seen.delete(s.claudePid);
      for (const [k, v] of stops) if (v === s) stops.delete(k);
    },
  };
}
