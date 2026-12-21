import { basename, join } from "node:path";
import { InputFile } from "grammy";
import { realOrNull } from "../shared/paths.ts";
import { runCapture } from "../shared/proc.ts";
import { UPLOAD_MAX_BYTES } from "../shared/protocol.ts";
import { cut, escapeHtml } from "../shared/text.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { isProtected, procCwd, realHome } from "./files.ts";
import { codeFields, log } from "./log.ts";
import { clock, head, ICON, notice } from "./look.ts";
import type { Session } from "./registry.ts";

const GIT_DEADLINE_MS = 10_000;
const MAX_BYTES = UPLOAD_MAX_BYTES; // D-195
const INLINE_MAX = 3000;
export const NO_REPO_TEXT = "nessuna modifica (non è un repo git)";
export const CLEAN_TEXT = "nessuna modifica";
export const TOO_LARGE_TEXT = "diff troppo grande";
export const TOO_MANY_TEXT = "troppi file protetti nel repo per /diff";
const MAX_EXCLUDED = 2000; // argv size: one pathspec per denied tracked file

type GitOut = { code: number; stdout: string };
/** Runs `git <args>` in cwd; code -1 = deadline, -2 = output over the cap. Injectable for tests. */
export type GitRun = (cwd: string, args: string[]) => Promise<GitOut>;

const runGit =
  (maxBytes: number): GitRun =>
  (cwd, args) =>
    runCapture(
      // no fsmonitor/textconv/ext-diff: a repo's own config must not run programs
      [
        "git",
        "-C",
        cwd,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        ...args,
      ],
      GIT_DEADLINE_MS,
      "ignore",
      { env: { GIT_OPTIONAL_LOCKS: "0" }, maxBytes },
    );

export type DiffResult =
  | { kind: "text"; text: string } // nothing to send as a diff: the answer itself
  | { kind: "diff"; summary: string; text: string };

type Deps = {
  cwdOf?: (pid: number) => string | null;
  run?: GitRun;
  maxBytes?: number;
};

const NUL = "\0";
const names = (z: string) => z.split(NUL).filter(Boolean);
const fail = (code: number): DiffResult => {
  log("diff_error", { code });
  return { kind: "text", text: "diff non riuscito" };
};

/**
 * Uncommitted changes of the chat's repo against HEAD (or the empty tree). Paths are listed first (-z), the deny rule
 * decides per path, and denied paths are excluded by pathspec: their content is never produced, never parsed out of text.
 * Limit: repo config `filter.*` programs are blanked with -c; if blanking is not possible (odd names) /diff refuses.
 */
export function createDiffer(d: Deps = {}) {
  const run = d.run ?? runGit(d.maxBytes ?? MAX_BYTES);
  const cwdOf = d.cwdOf ?? procCwd;
  return async function diffFor(pid: number): Promise<DiffResult> {
    const cwd = cwdOf(pid);
    if (!cwd) return { kind: "text", text: NO_REPO_TEXT };
    const top = await run(cwd, ["rev-parse", "--show-toplevel"]);
    const root = realOrNull(top.stdout.trim());
    if (top.code !== 0 || !root) return { kind: "text", text: NO_REPO_TEXT };
    // filter.<n>.clean/process run a program on every worktree file git hashes: blank each configured one
    const cfg = await run(root, [
      "config",
      "--name-only",
      "--get-regexp",
      "^filter\\.",
    ]);
    if (cfg.code !== 0 && cfg.code !== 1) return fail(cfg.code);
    const blank: string[] = [];
    for (const key of cfg.stdout.split("\n").filter(Boolean)) {
      const n = key.slice("filter.".length, key.lastIndexOf("."));
      if (!n || n.includes("=") || /[\0\n]/.test(n)) {
        log("diff_error", { code: "filter_name" });
        return {
          kind: "text",
          text: "diff non eseguito: filtri git non neutralizzabili",
        };
      }
      for (const v of ["clean", "smudge", "process"])
        blank.push("-c", `filter.${n}.${v}=`);
      blank.push("-c", `filter.${n}.required=false`);
    }
    const git = (...a: string[]) => run(root, [...blank, ...a]);
    const head = await git("rev-parse", "--verify", "-q", "HEAD");
    let base = "HEAD";
    if (head.code !== 0) {
      const empty = await git("hash-object", "-t", "tree", "/dev/null");
      base = empty.stdout.trim();
      if (empty.code !== 0 || !base)
        return { kind: "text", text: NO_REPO_TEXT };
    }
    const opts = [
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    ];
    const [changed, other, tracked] = await Promise.all([
      git("diff", base, "--name-only", "-z", ...opts, "--"),
      git("ls-files", "--others", "--exclude-standard", "-z"),
      git("ls-files", "-z"),
    ]);
    if ([changed, other, tracked].some((r) => r.code === -2))
      return { kind: "text", text: TOO_LARGE_TEXT };
    if (changed.code !== 0 || other.code !== 0 || tracked.code !== 0)
      return fail(changed.code || other.code || tracked.code);
    const homeReal = realHome();
    const denied = (p: string) => isProtected(root, join(root, p), homeReal);
    const changedNames = names(changed.stdout);
    const untracked = names(other.stdout);
    // exclusion = every denied tracked path, so it does not depend on what changed between the calls
    const exclude = new Set([
      ...names(tracked.stdout).filter(denied),
      ...changedNames.filter(denied),
    ]);
    if (exclude.size > MAX_EXCLUDED)
      return { kind: "text", text: TOO_MANY_TEXT };
    const omitted = [
      ...changedNames.filter((p) => exclude.has(p)),
      ...untracked.filter(denied),
    ];
    const shown = untracked.filter((p) => !denied(p));
    if (!changedNames.length && !untracked.length)
      return { kind: "text", text: CLEAN_TEXT };
    const spec = [".", ...[...exclude].map((p) => `:(exclude,literal)${p}`)];
    const [full, num, again] = await Promise.all([
      git("diff", base, ...opts, "--", ...spec),
      git("diff", base, ...opts, "--numstat", "-z", "--", ...spec),
      git("diff", base, "--name-only", "-z", ...opts, "--"),
    ]);
    if ([full, num, again].some((r) => r.code === -2))
      return { kind: "text", text: TOO_LARGE_TEXT };
    if (full.code !== 0 || num.code !== 0 || again.code !== 0)
      return fail(full.code || num.code || again.code);
    // a denied path that became tracked/changed after the exclusion was built: refuse, send nothing
    if (names(again.stdout).some((p) => denied(p) && !exclude.has(p)))
      return fail(-3); // -3 = race
    let add = 0;
    let del = 0;
    const entries = names(num.stdout);
    for (const e of entries) {
      const [x, y] = e.split("\t");
      add += Number(x) || 0; // "-" = binary
      del += Number(y) || 0;
    }
    const summary = `${entries.length} file · +${add} −${del}`;
    const extra = [
      shown.length ? `non tracciati: ${shown.join(", ")}` : "",
      omitted.length ? `omesso: ${omitted.join(", ")}` : "",
    ].filter(Boolean);
    return {
      kind: "diff",
      summary,
      text: [summary, ...extra, "", full.stdout].join("\n"),
    };
  };
}

/** `/diff` in a topic: inline `<pre>` when short, else a `.diff` document, both through the paced queue. */
export function createDiff(
  d: Deps &
    Pick<RouterCtx, "api" | "queue" | "groupChatId"> & {
      inlineMax?: number;
      now?: () => number;
    },
) {
  const diffFor = createDiffer(d);
  const silentHTML = (thread: number | undefined) => ({
    ...SILENT,
    parse_mode: "HTML" as const,
    ...(thread !== undefined ? { message_thread_id: thread } : {}),
  });
  // F-34: `📄 Diff · chat · 10:42` above the <pre> (the title adds ~60 visible characters to the 3000 of the text)
  const titleOf = (s: Session) =>
    head(
      ICON.diff,
      "Diff",
      `${s.topicName ?? (basename(s.projectDir) || "chat")} · ${clock((d.now ?? Date.now)())}`,
    );
  const busy = new Set<number>(); // claudePid with a /diff running
  async function send(t: { session: Session }): Promise<void> {
    const thread = t.session.threadId ?? undefined;
    if (busy.has(t.session.claudePid))
      return void (await d.queue.push(() =>
        d.api.sendMessage(
          d.groupChatId,
          notice(ICON.info, "/diff", "già in corso"),
          silentHTML(thread),
        ),
      ));
    busy.add(t.session.claudePid);
    try {
      const r = await diffFor(t.session.claudePid);
      if (r.kind === "text")
        return void (await d.queue.push(() =>
          d.api.sendMessage(
            d.groupChatId,
            notice(ICON.info, "/diff", r.text),
            silentHTML(thread),
          ),
        ));
      if (r.text.length <= (d.inlineMax ?? INLINE_MAX))
        return void (await d.queue.push(() =>
          d.api.sendMessage(
            d.groupChatId,
            `${titleOf(t.session)}\n<pre>${escapeHtml(r.text)}</pre>`,
            silentHTML(thread),
          ),
        ));
      await d.queue.push(() =>
        d.api.sendDocument(
          d.groupChatId,
          new InputFile(
            Buffer.from(r.text),
            `${basename(t.session.projectDir) || "chat"}.diff`,
          ),
          { caption: cut(r.summary, 1024), ...silentHTML(thread) },
        ),
      );
    } catch (e) {
      log("diff_error", codeFields(e));
      await d.queue
        .push(() =>
          d.api.sendMessage(
            d.groupChatId,
            notice(ICON.warn, "/diff", "invio non riuscito"),
            silentHTML(thread),
          ),
        )
        .catch(() => {});
    } finally {
      busy.delete(t.session.claudePid);
    }
  }
  return { send, diffFor };
}
