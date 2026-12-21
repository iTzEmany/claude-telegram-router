import { escapeHtml, cut as sharedCut, visibleLength } from "../shared/text.ts";
import { card, head as titleOf } from "./look.ts";
import type { Session } from "./registry.ts";

type DigestKind =
  | "final"
  | "form"
  | "permission"
  | "reminder"
  | "stuck"
  | "alert"
  | "milestone";
type DigestScope = { session?: Session } | "all";
export type Digest = {
  /** Last final line only; the final itself is counted with `count(s, "final")`. */
  final(s: Session, line: string, messageId?: number): void;
  /** `rang`: it would have rung outside quiet; only those count for `activitySince`. */
  count(s: Session, kind: DigestKind, rang?: boolean): void;
  milestone(s: Session, text: string, messageId?: number): void;
  /** Adds a positive spend delta (costs.onStats) to the chat's line. */
  cost(s: Session, delta: number): void;
  ended(s: Session): void;
  drop(s: Session): void;
  render(scope: DigestScope): {
    parts: string[];
    empty: boolean;
    commit(): void;
  };
  /** `ringing`: only the events that would have rung outside quiet. */
  activitySince(t: number, ringing?: boolean): number;
};

const MAX_SESSIONS = 50;
const MAX_MILESTONES = 20;
const MAX_LINE = 100;
const MAX_MILESTONE_TEXT = 200;
const MAX_PART = 4096 - 80; // room for the title line each part starts with
const DIGEST_ICON = "📋";
const MAX_EVENTS = 200;
/** Events that ring (R-100); the others only count. */
const RINGABLE: ReadonlySet<DigestKind> = new Set([
  "final",
  "form",
  "permission",
  "milestone",
  "alert",
]);

type Entry = {
  s: Session; // latest object for the pid: /resume replaces it
  counts: Partial<Record<DigestKind, number>>;
  last?: { line: string; messageId?: number };
  cost: number;
  milestones: { text: string; messageId?: number }[];
  events: { at: number; rang: boolean }[];
  ended: boolean;
  touchedAt: number;
};

/** First line of a final, as the digest and its ring line take it. */
export const firstLine = (text: string): string =>
  text.trimStart().split("\n", 1)[0] ?? "";

const esc = escapeHtml;
const cut = (s: string, n: number) =>
  sharedCut(s.replace(/\s+/g, " ").trim(), n, "…");
const visLen = visibleLength; // UTF-16 units, as Telegram counts
const STATE_EMOJI = { working: "⚡", waiting: "❓", idle: "☕", stuck: "⚠️" };
const STATE_WORD = {
  working: "al lavoro",
  waiting: "aspetta",
  idle: "libera",
  stuck: "bloccata",
};
/** F-28/F-29: the one chat row of the dashboard and the digest: emoji, bold name (HTML, already escaped), state word, detail. */
export function stateRow(
  st: keyof typeof STATE_EMOJI | undefined,
  nameHtml: string,
  detail = "",
): string {
  return `${st ? `${STATE_EMOJI[st]} ` : ""}<b>${nameHtml}</b>${st ? ` · ${STATE_WORD[st]}${detail ? ` ${detail}` : ""}` : ""}`;
}

export function createDigest(deps: {
  now?: () => number;
  groupChatId: number;
  topicLink?: (threadId: number, messageId?: number) => string;
  /** Open forms and pending permission requests of a chat (R-101); live data, not kept here. */
  openItems?: (
    s: Session,
  ) => { kind: "form" | "permission"; messageId: number; count?: number }[];
  /** Current state of a chat (R-101). */
  state?: (pid: number) => "working" | "waiting" | "idle" | "stuck" | undefined;
}): Digest {
  const now = deps.now ?? Date.now;
  const internalId = String(deps.groupChatId).replace(/^-100/, "");
  const link =
    deps.topicLink ??
    ((t: number, m?: number) =>
      `https://t.me/c/${internalId}/${t}${m === undefined ? "" : `/${m}`}`);
  const entries = new Map<number, Entry>(); // by claudePid

  function get(s: Session): Entry {
    let e = entries.get(s.claudePid);
    if (e) e.s = s;
    else {
      if (entries.size >= MAX_SESSIONS) evict();
      e = {
        s,
        counts: {},
        cost: 0,
        milestones: [],
        events: [],
        ended: false,
        touchedAt: 0,
      };
      entries.set(s.claudePid, e);
    }
    e.touchedAt = now();
    return e;
  }

  // Oldest ended first, else oldest touched.
  function evict(): void {
    let victim: number | undefined;
    let best: Entry | undefined;
    for (const [pid, e] of entries) {
      if (
        !best ||
        (e.ended && !best.ended) ||
        (e.ended === best.ended && e.touchedAt < best.touchedAt)
      ) {
        victim = pid;
        best = e;
      }
    }
    if (victim !== undefined) entries.delete(victim);
  }

  const changed = (e: Entry) =>
    e.ended ||
    e.last !== undefined ||
    e.milestones.length > 0 ||
    e.cost > 0 ||
    Object.values(e.counts).some((n) => (n ?? 0) > 0);

  function addEvent(e: Entry, rang: boolean): void {
    // shortcut: >200 silent events after a ringing one in one quiet window drop it; widen if it matters
    e.events.push({ at: now(), rang });
    if (e.events.length > MAX_EVENTS) e.events.shift();
  }

  function lines(s: Session, e: Entry): string[] {
    const name = esc(
      cut(
        s.topicName ?? s.projectDir.split("/").filter(Boolean).pop() ?? "chat",
        60,
      ),
    );
    const head =
      s.threadId != null
        ? `<a href="${esc(link(s.threadId))}">${name}</a>`
        : name;
    const st = e.ended ? undefined : deps.state?.(s.claudePid);
    const out = [`${stateRow(st, head)}${e.ended ? " · chiusa" : ""}`];
    if (s.threadId != null && !e.ended)
      for (const it of deps.openItems?.(s) ?? [])
        out.push(
          `<a href="${esc(link(s.threadId, it.messageId))}">${it.kind === "form" ? (it.count && it.count > 1 ? `❓ ${it.count} domande aperte` : "❓ domanda aperta") : "🔐 permesso in attesa"}</a>`,
        );
    const c = e.counts;
    const bits: string[] = [];
    if (c.final)
      bits.push(`${c.final} ${c.final === 1 ? "risposta" : "risposte"}`);
    if (c.form) bits.push(`${c.form} ${c.form === 1 ? "domanda" : "domande"}`);
    if (c.permission)
      bits.push(
        `${c.permission} ${c.permission === 1 ? "permesso" : "permessi"}`,
      );
    if (c.reminder)
      bits.push(
        `${c.reminder} ${c.reminder === 1 ? "promemoria" : "promemoria"}`,
      );
    if (c.stuck)
      bits.push(`${c.stuck} ${c.stuck === 1 ? "blocco" : "blocchi"}`);
    if (c.alert) bits.push(`${c.alert} ${c.alert === 1 ? "avviso" : "avvisi"}`);
    if (bits.length) out.push(bits.join(" · "));
    if (e.last) {
      const t = esc(e.last.line);
      out.push(
        `↳ ${s.threadId != null && e.last.messageId !== undefined ? `<a href="${esc(link(s.threadId, e.last.messageId))}">${t}</a>` : t}`,
      );
    }
    if (e.cost > 0) out.push(`💲 +${e.cost.toFixed(2)}`);
    for (const m of e.milestones) {
      const t = esc(m.text);
      out.push(
        `🏁 ${s.threadId != null && m.messageId !== undefined ? `<a href="${esc(link(s.threadId, m.messageId))}">${t}</a>` : t}`,
      );
    }
    return out;
  }

  return {
    final(s, line, messageId) {
      get(s).last = { line: cut(line, MAX_LINE), messageId };
    },
    count(s, kind, rang = true) {
      const e = get(s);
      e.counts[kind] = (e.counts[kind] ?? 0) + 1;
      if (RINGABLE.has(kind)) addEvent(e, rang);
    },
    milestone(s, text, messageId) {
      const e = get(s);
      e.milestones.push({ text: cut(text, MAX_MILESTONE_TEXT), messageId });
      if (e.milestones.length > MAX_MILESTONES) e.milestones.shift();
    },
    cost(s, delta) {
      if (delta > 0) get(s).cost += delta;
    },
    ended(s) {
      get(s).ended = true;
    },
    drop(s) {
      entries.delete(s.claudePid);
    },
    render(scope) {
      const covered: Entry[] =
        scope === "all"
          ? [...entries.values()]
          : scope.session
            ? [entries.get(scope.session.claudePid)].filter(
                (e): e is Entry => e !== undefined,
              )
            : [];
      const blocks = covered.filter(changed).map((e) => lines(e.s, e));
      // Baselines move on commit (after the post landed).
      const commit = () => {
        for (const e of covered) {
          if (e.ended) entries.delete(e.s.claudePid);
          else {
            e.counts = {};
            e.last = undefined;
            e.milestones = [];
            e.cost = 0;
          }
        }
      };
      if (!blocks.length)
        return {
          parts: [card(DIGEST_ICON, "Riepilogo", "niente di nuovo")],
          empty: true,
          commit,
        };
      // A block too long for one message splits on its lines and each piece repeats the chat head.
      const chunks: string[] = [];
      for (const block of blocks) {
        if (visLen(block.join("\n")) <= MAX_PART) {
          chunks.push(block.join("\n"));
          continue;
        }
        const head = block[0] as string;
        let cur = [head];
        for (const line of block.slice(1)) {
          if (cur.length > 1 && visLen([...cur, line].join("\n")) > MAX_PART) {
            chunks.push(cur.join("\n"));
            cur = [head];
          }
          cur.push(line);
        }
        chunks.push(cur.join("\n"));
      }
      const parts: string[] = [];
      let cur = "";
      for (const c of chunks) {
        if (cur && visLen(`${cur}\n\n${c}`) > MAX_PART) {
          parts.push(cur);
          cur = c;
        } else cur = cur ? `${cur}\n\n${c}` : c;
      }
      if (cur) parts.push(cur);
      // every part starts with the title (F-29); a long digest numbers them
      const titled = parts.map(
        (p, i) =>
          `${titleOf(DIGEST_ICON, "Riepilogo", parts.length > 1 ? `${i + 1}/${parts.length}` : undefined)}\n${p}`,
      );
      return { parts: titled, empty: false, commit };
    },
    activitySince(t, ringing = false) {
      let n = 0;
      for (const e of entries.values())
        for (const v of e.events) if (v.at >= t && (!ringing || v.rang)) n++;
      return n;
    },
  };
}
