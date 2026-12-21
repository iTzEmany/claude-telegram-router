import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { InputFile } from "grammy";
import { OpenRegularError, openRegular } from "../shared/open-regular.ts";
import { home, realOrNull } from "../shared/paths.ts";
import { UPLOAD_MAX_BYTES } from "../shared/protocol.ts";
import { cut } from "../shared/text.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { codeFields, log } from "./log.ts";
import { ICON, notice } from "./look.ts";
import type { Session } from "./registry.ts";
import { readCapped, refuseSystemOrState, SendRefusal } from "./sendable.ts";

const OPEN_WHY = {
  "not-found": "not-found",
  links: "links",
  "too-large": "large",
  symlink: "unreadable",
  "not-regular": "unreadable",
  owner: "unreadable",
  unreadable: "unreadable",
} as const;

// The paced queue is serial: an upload holds it (and the pre-suspend alert) for its whole duration, so the cap is low (K-21).
const MAX_BYTES = UPLOAD_MAX_BYTES;
const MAX_ENTRIES = 50;
const LIST_MAX = 4096;
const SECRET =
  /^(\.env.*|.*\.pem|.*\.key|id_.*|.*credentials.*|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.bash_history|\.zsh_history|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.password-store|\.claude\.json|\.gitconfig|.*\.p12|.*\.pfx|.*\.kdbx|token.*\.json)$/i;
const GH = /(^|\/)(\.config\/gh(\/|$)|\.git\/config$)/i;
// Under $HOME, beyond the name list: the whole ~/.claude, keyrings and browser profiles.
const HOME_DENY = [
  ".claude",
  ".config/gh",
  ".local/share/keyrings",
  ".mozilla",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
];
// The hello's projectDir is self-reported: trust it only when it is the cwd of the chat's claude process.
export const procCwd = (pid: number): string | null =>
  realOrNull(`/proc/${pid}/cwd`);

export const realHome = () => realOrNull(home()) ?? home();

/** The one deny rule of /file and /diff: `rp` (a real path under the real `root`) must never be sent. */
export function isProtected(
  root: string,
  rp: string,
  homeReal = realHome(),
): boolean {
  const denied = [...HOME_DENY, ".claude.json"].map((x) => join(homeReal, x));
  const rel = relative(root, rp);
  return (
    denied.some((x) => inside(rp, x)) ||
    secretIn(join(basename(root), rel)) ||
    // a root that holds $HOME (or is it): every dot-component is private
    (inside(homeReal, root) &&
      rel.split(sep).some((c) => c.startsWith(".") && c !== ".github"))
  );
}

const mb = (n: number) =>
  n >= 1024 * 1024
    ? `${Math.round(n / 1024 / 1024)} MB`
    : `${Math.max(1, Math.round(n / 1024))} KB`;
const inside = (p: string, root: string) =>
  p === root || p.startsWith(root === sep ? root : root + sep);
const secretIn = (rel: string) =>
  GH.test(rel) || rel.split(sep).some((c) => SECRET.test(c));

type Deps = Pick<RouterCtx, "api" | "queue" | "groupChatId" | "stateDir"> & {
  fileRoots?: string[];
  cwdOf?: (pid: number) => string | null; // injectable for tests
};

/** `/file <path>`: topic = session project + fileRoots; General (no session) = absolute paths in fileRoots only. */
export function createFiles(d: Deps) {
  const say = async (
    thread: number | undefined,
    text: string,
    html = false, // `text` is already HTML (a notice); the listing stays plain: its names are not ours to mark up
  ): Promise<void> => {
    await d.queue
      .push(() =>
        d.api.sendMessage(d.groupChatId, text, {
          ...SILENT,
          ...(html ? { parse_mode: "HTML" } : {}),
          ...(thread !== undefined ? { message_thread_id: thread } : {}),
        }),
      )
      .catch((e) => log("files_error", codeFields(e)));
  };

  async function send(
    target: { session?: Session; threadId?: number },
    arg: string,
  ): Promise<void> {
    const thread = target.threadId ?? target.session?.threadId ?? undefined;
    const refuse = async (reason: string, text: string): Promise<void> => {
      log("files.refused", { reason }); // never the path
      await say(thread, notice(ICON.warn, "/file", text), true);
    };
    const pd = target.session ? realOrNull(target.session.projectDir) : null;
    const trusted =
      !!target.session &&
      pd !== null &&
      pd === (d.cwdOf ?? procCwd)(target.session.claudePid);
    const outsideText =
      target.session && !trusted
        ? "fuori dalle cartelle consentite (la cartella del progetto non è verificata: solo le cartelle di router.json)"
        : "fuori dalle cartelle consentite";
    const roots = [
      ...(trusted && target.session ? [target.session.projectDir] : []),
      ...(d.fileRoots ?? []),
    ]
      .map(realOrNull)
      .filter((r): r is string => r !== null);
    let a = arg.trim();
    if (!a) return refuse("empty", "uso: /file <percorso>");
    a = a.replace(/^~(?=\/|$)/, home());
    if (!isAbsolute(a)) {
      if (!target.session)
        return refuse(
          "relative_in_general",
          d.fileRoots?.length
            ? "in General servono percorsi assoluti dentro le cartelle consentite"
            : 'nessuna cartella consentita: aggiungi "fileRoots": ["~/Documents"] a router.json, oppure usa /file nel topic di una chat',
        );
      a = resolve(target.session.projectDir, a);
    } else a = resolve(a);
    if (!target.session && !roots.length)
      return refuse(
        "no_roots",
        'nessuna cartella consentita: aggiungi "fileRoots": ["~/Documents"] a router.json',
      );
    const r = realOrNull(a);
    if (!r) return refuse("not_found", "non trovato");
    const homeReal = realOrNull(home()) ?? home();
    // null = allowed. Applied to the real path before opening and again to the open fd's real path.
    const judge = (rp: string): { reason: string; text: string } | null => {
      const root = roots.find((x) => inside(rp, x));
      if (!root) return { reason: "outside", text: outsideText };
      if (isProtected(root, rp))
        return { reason: "protected", text: "file protetto" };
      return null;
    };
    const lexRoot = [...roots, ...(d.fileRoots ?? [])].find((x) =>
      inside(a, x),
    );
    const bad =
      judge(r) ??
      (secretIn(lexRoot ? relative(lexRoot, a) : basename(a))
        ? { reason: "protected", text: "file protetto" }
        : null);
    if (bad) return refuse(bad.reason, bad.text);
    const root = roots.find((x) => inside(r, x)) as string;
    const name = relative(root, r) || basename(r);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(r);
    } catch {
      return refuse("not_found", "non trovato");
    }
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(r)
          .filter((n) => !isProtected(root, join(r, n), homeReal))
          .sort();
      } catch {
        return refuse("unreadable", "non leggibile");
      }
      if (realOrNull(a) !== r) return refuse("outside", outsideText);
      const stat = (n: string) => {
        try {
          return statSync(join(r, n), { throwIfNoEntry: false });
        } catch {
          return undefined; // EACCES etc.
        }
      };
      const lines: string[] = [];
      let used = cut(`${name}/`, 200).length + 1;
      for (const n of names.slice(0, MAX_ENTRIES)) {
        const s = stat(n);
        const line = cut(
          s?.isDirectory() ? `${n}/` : s ? `${n} · ${mb(s.size)}` : n,
          200,
        );
        if (used + line.length + 1 > LIST_MAX - 30) break;
        lines.push(line);
        used += line.length + 1;
      }
      if (lines.length < names.length)
        lines.push(`… e altri ${names.length - lines.length}`);
      log("files.listed", { entries: names.length });
      return say(
        thread,
        `${cut(`${name}/`, 200)}\n${lines.join("\n") || "(vuota)"}`,
      );
    }
    if (st.size > MAX_BYTES)
      return refuse(
        "too_large",
        `troppo grande (${(st.size / 1e6).toFixed(1)} MB, massimo 50 MB)`,
      );
    let buf: Buffer;
    let realOpen = r;
    try {
      // Everything is decided on the fd that is read, so a symlink swapped after the checks above changes nothing.
      const fh = await openRegular(r, { maxBytes: MAX_BYTES });
      try {
        realOpen = realpathSync(`/proc/self/fd/${fh.fd}`);
        const j = judge(realOpen);
        if (j) throw new SendRefusal(j.reason as "outside" | "protected");
        refuseSystemOrState(realOpen, await fh.stat(), d.stateDir);
        buf = readCapped(fh.fd, MAX_BYTES);
      } finally {
        await fh.close().catch(() => {});
      }
    } catch (e) {
      const why =
        e instanceof SendRefusal
          ? e.reason
          : e instanceof OpenRegularError
            ? OPEN_WHY[e.reason]
            : "unreadable";
      return why === "outside"
        ? refuse("outside", outsideText)
        : why === "protected" || why === "state" || why === "system"
          ? refuse("protected", "file protetto")
          : why === "links"
            ? refuse("links", "file protetto: collegamento")
            : why === "large"
              ? refuse("too_large", "troppo grande (massimo 50 MB)")
              : why === "not-found"
                ? refuse("not_found", "non trovato")
                : refuse("unreadable", "non leggibile");
    }
    const shown =
      relative(roots.find((x) => inside(realOpen, x)) ?? root, realOpen) ||
      name;
    try {
      await d.queue.push(() =>
        d.api.sendDocument(
          d.groupChatId,
          new InputFile(buf, basename(realOpen)),
          {
            caption: cut(`${shown} · ${mb(buf.length)}`, 1024),
            ...SILENT,
            ...(thread !== undefined ? { message_thread_id: thread } : {}),
          },
        ),
      );
      log("files.sent", { bytes: buf.length });
    } catch (e) {
      log("files_error", codeFields(e));
      await say(thread, notice(ICON.warn, "/file", "invio non riuscito"), true);
    }
  }
  return { send };
}
