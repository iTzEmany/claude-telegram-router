// Chat control from the phone (R-80–R-84): /modello, /effort, /compatta. A choice types the native Claude Code
// command through the guarded typing path (typeLine); while the chat is working it waits in one queue slot per
// chat and is typed 2 s after the turn's final, again through every guard (K-28). Memory only.

import type { CallbackQuery } from "grammy/types";
import { buttonKit, INACTIVE } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { isOwnerInGroup } from "./gate.ts";
import { errorFields, log } from "./log.ts";
import type { Registry, Session } from "./registry.ts";
import {
  captureScreen,
  paneState,
  type TerminalDeps,
  type TypeResult,
  typeLine,
} from "./terminal.ts";

export const EFFORT_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "auto",
] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];
export const MULTILINE_TEXT =
  "i comandi devono stare su una riga: niente è stato scritto";

const REFUSALS: Record<string, string> = {
  not_ready: "chat non pronta per i comandi: riprova tra qualche secondo",
  vim_mode:
    "modalità vim attiva: i comandi da Telegram sono disattivati per questa chat",
  draft:
    "nel terminale c'è un testo non inviato: invialo o cancellalo, poi riprova",
  not_echoed:
    "il testo è rimasto nel terminale, non inviato: controlla la chat",
  shell_mode: "il terminale è in modalità shell (!): premi Esc e riprova",
  no_identity:
    "questa chat non accetta comandi da Telegram (identità non verificata): riavviala con ctg",
  bad_text: "testo non valido per il terminale (caratteri di controllo)",
  multiline: MULTILINE_TEXT,
  too_long: "comando troppo lungo (max 700 caratteri): niente è stato scritto",
};
const NO_TERMINAL = "non riesco a scrivere nel terminale di questa chat";

export function refusalText(r: Extract<TypeResult, { ok: false }>): string {
  if (r.reason === "dialog") {
    const head = r.leftInInput
      ? "c'è un dialogo aperto: il testo è rimasto nel terminale, non inviato"
      : "c'è un dialogo aperto: rispondi prima a quello";
    return r.dialog ? `${head}\n${r.dialog}` : head;
  }
  return REFUSALS[r.reason] ?? NO_TERMINAL;
}

const MODELS = [
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "opusplan",
  "default",
] as const;
const HAIKU_WARNING = "⚠️ haiku è meno capace degli altri modelli";
const QUEUED = "⏳ in coda: lo scrivo a fine turno";
const SAVED = "diventa il predefinito anche per le nuove chat";

type Slot = {
  line: string;
  ok: string;
  thread: number;
  mid?: number;
  pending?: Promise<unknown>; // the «in coda» message still being sent
};
const midOf = async (slot: Slot) => {
  await slot.pending;
  return slot.mid;
};

/** The alias a status-line model id belongs to (`opusplan` before `opus`), if any. */
export const aliasOf = (id: string | undefined) =>
  [...MODELS]
    .reverse() // opusplan before opus
    .find((m) => m !== "default" && id?.toLowerCase().includes(m));

export function createControl(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId">,
  d: {
    registry: Pick<Registry, "byThread" | "isLive" | "touch">;
    terminal: TerminalDeps;
    allowFrom: Set<string>;
    isActive(s: Session): boolean; // a turn is running (presence)
    model(s: Session): string | undefined; // last status-line model id
    afterFinalMs?: number;
  },
) {
  const afterFinalMs = d.afterFinalMs ?? 2000;
  const { keyboard, edit, answer } = buttonKit(ctx);
  const slots = new Map<number, Slot>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const inflight = new Map<number, string>(); // pids with an act or a typed slot in progress: a double tap types once
  const typing = new Set<number>();
  // presence/status say running, or the pane shows «esc to interrupt» (a restart, a long tool)
  const busy = async (s: Session): Promise<boolean> => {
    if (d.isActive(s)) return true;
    const r = await captureScreen(s, d.terminal);
    return r.ok && paneState(r.text).running;
  };

  const send = async (
    thread: number,
    text: string,
    rows?: [string, string][][],
  ): Promise<number | undefined> => {
    try {
      const m = await ctx.queue.push(
        () =>
          ctx.api.sendMessage(ctx.groupChatId, text, {
            ...SILENT,
            message_thread_id: thread,
            ...(rows ? { reply_markup: keyboard(rows) } : {}),
          }),
        { priority: true },
      );
      return m.message_id;
    } catch (e) {
      log("control.send_error", errorFields(e));
    }
  };
  // No reply_markup on an edit removes the buttons.
  const show = (mid: number, text: string, rows?: [string, string][][]) =>
    edit(() =>
      ctx.api.editMessageText(ctx.groupChatId, mid, text, {
        ...(rows ? { reply_markup: keyboard(rows) } : {}),
      }),
    );

  async function run(s: Session, slot: Slot) {
    const mid = await midOf(slot);
    typing.add(s.claudePid);
    try {
      if (mid !== undefined) await show(mid, "…"); // strips the buttons before typing
      const r = await typeLine(s, slot.line, d.terminal);
      if (r.ok) d.registry.touch(s.claudePid);
      if (mid !== undefined) await show(mid, r.ok ? slot.ok : refusalText(r));
    } finally {
      typing.delete(s.claudePid);
    }
  }

  /** Type now, or queue when a turn is running. `mid`: the buttons message to edit, absent for a typed `/effort <level>`. */
  type Act = [Session, number, number | undefined, string, string];
  const latest = new Map<number, Act>(); // a tap during an act in flight: applied after it, the last one wins
  async function act(...a: Act) {
    const pid = a[0].claudePid;
    if (inflight.has(pid)) {
      if ((latest.get(pid)?.[3] ?? inflight.get(pid)) === a[3]) return; // a double tap of the same choice
      const prev = latest.get(pid);
      latest.set(pid, a);
      if (prev?.[2] !== undefined) void show(prev[2], "sostituito");
      return;
    }
    await doAct(...a);
    const next = latest.get(pid);
    latest.delete(pid);
    if (next && d.registry.isLive(next[0])) await act(...next);
  }
  async function doAct(
    s: Session,
    thread: number,
    mid: number | undefined,
    line: string,
    ok: string,
  ) {
    const pid = s.claudePid;
    inflight.set(pid, line);
    try {
      // The slot is set before any await: a final during the pane read must still flush it.
      const slot: Slot = { line, ok, thread, mid };
      const old = slots.get(pid);
      slots.set(pid, slot);
      if (old) void midOf(old).then((m) => m && show(m, "sostituito")); // the owner's last choice wins
      const queued = await busy(s);
      if (slots.get(pid) !== slot) return; // dropped or cancelled while the pane was read
      if (!queued) {
        slots.delete(pid);
        slot.mid ??= await send(thread, "…");
        if (slot.mid === undefined) return;
        return await run(s, slot);
      }
      if (mid === undefined)
        slot.pending = send(thread, QUEUED).then((id) => {
          slot.mid = id;
          if (id === undefined && slots.get(pid) === slot) slots.delete(pid);
        });
      const m = await midOf(slot);
      if (m !== undefined)
        await show(m, QUEUED, [[["✖ annulla", `c:x:${pid}`]]]);
    } finally {
      inflight.delete(pid);
    }
  }

  const modelRows = (s: Session): [string, string][][] => {
    const cur = aliasOf(d.model(s));
    const b = (m: string): [string, string] => [
      m === cur ? `✓ ${m}` : m,
      `c:m:${m}:${s.claudePid}`,
    ];
    return [MODELS.slice(0, 3).map(b), MODELS.slice(3).map(b)];
  };

  return {
    /** `/modello`, `/effort`, `/compatta` in a topic (a valid `/effort <level>` acts at once). */
    async post(
      c: { kind: "model" | "effort" | "compact"; level?: EffortLevel },
      s: Session,
      thread: number,
    ): Promise<void> {
      if (c.kind === "model")
        await send(
          thread,
          `Scegli il modello (${SAVED})\n${HAIKU_WARNING}`,
          modelRows(s),
        );
      else if (c.kind === "compact")
        await send(thread, "Compattare la conversazione?", [
          [
            ["✅ Compatta", `c:k:y:${s.claudePid}`],
            ["✖ Annulla", `c:k:n:${s.claudePid}`],
          ],
        ]);
      else if (c.level)
        await act(
          s,
          thread,
          undefined,
          `/effort ${c.level}`,
          effortOk(c.level),
        );
      else
        await send(
          thread,
          "Scegli l'effort (max vale solo per questa sessione)",
          [
            EFFORT_LEVELS.slice(0, 3).map((l) => [
              l,
              `c:e:${l}:${s.claudePid}`,
            ]),
            EFFORT_LEVELS.slice(3).map((l) => [l, `c:e:${l}:${s.claudePid}`]),
          ] as [string, string][][],
        );
    },

    /** `c:<m|e|k|x>:<arg>:<pid>`; the session is the registry's for the message's topic, never the button's. */
    async onCallback(q: CallbackQuery): Promise<void> {
      const chat = q.message?.chat.id;
      const mid = q.message?.message_id;
      if (
        !isOwnerInGroup(chat, q.from.id, {
          allowFrom: d.allowFrom,
          groupChatId: ctx.groupChatId,
        })
      )
        return void (await answer(q.id));
      const parts = (q.data ?? "").split(":");
      const thread = q.message?.message_thread_id;
      const s = thread === undefined ? undefined : d.registry.byThread(thread);
      const pid = parts[parts[1] === "x" ? 2 : 3];
      if (
        mid === undefined ||
        thread === undefined ||
        !s ||
        !d.registry.isLive(s) ||
        pid !== String(s.claudePid)
      )
        return void (await answer(q.id, INACTIVE));
      const arg = parts[2];
      if (parts[1] === "x") {
        if (typing.has(s.claudePid))
          return void (await answer(q.id, "già in corso"));
        await answer(q.id);
        if (slots.get(s.claudePid)?.mid !== mid) return;
        slots.delete(s.claudePid);
        return void show(mid, "annullato");
      }
      await answer(q.id);
      if (parts[1] === "k")
        return arg === "y"
          ? act(s, thread, mid, "/compact", "✅ compattazione avviata")
          : void show(mid, "annullato");
      if (parts[1] === "m" && MODELS.some((m) => m === arg))
        return act(
          s,
          thread,
          mid,
          `/model ${arg}`,
          `✅ modello: ${arg} · ${SAVED}${arg === "haiku" ? `\n${HAIKU_WARNING}` : ""}`,
        );
      if (parts[1] === "e" && EFFORT_LEVELS.some((l) => l === arg))
        return act(s, thread, mid, `/effort ${arg}`, effortOk(arg as string));
    },

    /** After a final: the queued choice is typed once the turn is really over (a new turn keeps it waiting). */
    turnEnded(s: Session): void {
      const slot = slots.get(s.claudePid);
      if (!slot) return;
      clearTimeout(timers.get(s.claudePid));
      const t = setTimeout(async () => {
        timers.delete(s.claudePid);
        if (slots.get(s.claudePid) !== slot || (await busy(s))) return;
        if (slots.get(s.claudePid) !== slot) return; // cancelled while the pane was read
        slots.delete(s.claudePid);
        typing.add(s.claudePid); // «annulla» is already too late
        run(s, slot).catch((e) => log("control.run_error", errorFields(e)));
      }, afterFinalMs);
      t.unref?.();
      timers.set(s.claudePid, t);
    },

    /** The chat ended: a queued choice is dropped and its message says so. */
    drop(s: Session): void {
      clearTimeout(timers.get(s.claudePid));
      timers.delete(s.claudePid);
      latest.delete(s.claudePid);
      const slot = slots.get(s.claudePid);
      slots.delete(s.claudePid);
      if (slot) void midOf(slot).then((m) => m && show(m, "chat chiusa"));
    },

    stop(): void {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      latest.clear();
    },
  };
}

const effortOk = (l: string) =>
  `✅ effort: ${l}${l === "max" ? " (vale solo per questa sessione)" : ""}`;
