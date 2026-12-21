// `/schermo` (R-79): a screenshot through helpers/desktop.py, sent as a silent photo, then the file the portal
// saved is deleted. The returned path is untrusted: it must be a fresh regular file inside the pictures dir.
// Neither the path nor the image is ever logged.

import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { InputFile } from "grammy";
import { home, realOrNull } from "../shared/paths.ts";
import { runCapture } from "../shared/proc.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { codeFields, log } from "./log.ts";
import { ICON, notice } from "./look.ts";

const TIMEOUT_MS = 10_000;
const MAX_AGE_MS = 10_000;

export type RunResult = { code: number; stdout: string; stderr: string };
export type Run = (argv: string[], timeoutMs: number) => Promise<RunResult>;

const defaultRun: Run = runCapture;

// xdg-user-dir answers $HOME when PICTURES is unconfigured: then only an existing ~/Pictures counts.
const defaultPictures = (): string => {
  try {
    const r = Bun.spawnSync(["xdg-user-dir", "PICTURES"], {
      timeout: 2000,
    });
    const out = r.stdout.toString().trim();
    if (r.exitCode === 0 && out.startsWith("/")) return out;
  } catch {}
  return join(home(), "Pictures");
};

const DOWN = "screenshot non disponibile";
const BY_CODE: Record<number, string> = {
  3: `${DOWN}: nessuna sessione desktop`,
  4: `${DOWN}: negato`,
  5: `${DOWN}: tempo scaduto`,
  6: `${DOWN}: risposta non valida`,
};
const BY_REASON: Record<string, string> = {
  "no-session-bus": `${DOWN}: nessuna sessione desktop`,
  "no-portal": `${DOWN}: portale non disponibile`,
  "no-gi": `${DOWN}: componenti desktop mancanti`,
};

export function createDesktop(
  d: Pick<RouterCtx, "api" | "queue" | "groupChatId"> & {
    helperPath: string;
    run?: Run;
    picturesDir?: () => string;
    read?: (file: string) => Uint8Array;
    now?: () => number;
  },
) {
  const run = d.run ?? defaultRun;
  const now = d.now ?? Date.now;
  const say = (thread: number | undefined, text: string, html = false) =>
    d.queue
      .push(() =>
        d.api.sendMessage(d.groupChatId, text, {
          ...SILENT,
          ...(html ? { parse_mode: "HTML" } : {}),
          ...(thread !== undefined ? { message_thread_id: thread } : {}),
        }),
      )
      .catch((e) => log("desktop_error", codeFields(e)));

  /** Real pictures folder; null when missing or when it is $HOME itself (xdg unconfigured). */
  function picturesRoot(): string | null {
    let root = realOrNull(d.picturesDir?.() ?? defaultPictures());
    if (root && root === realOrNull(home())) {
      root = d.picturesDir ? null : realOrNull(join(home(), "Pictures"));
    }
    return root;
  }

  /** The real path of a fresh regular file inside the pictures dir, else null. */
  function vet(out: string, root: string): string | null {
    try {
      const path = out.trim();
      if (!path.startsWith("/") || path.includes("\n")) return null;
      if (lstatSync(path).isSymbolicLink()) return null; // never delete a symlink's target
      const real = realpathSync(path);
      if (!real.startsWith(root + sep)) return null;
      const st = lstatSync(real);
      const age = now() - st.mtimeMs;
      // 1 s of skew: the file's mtime can be a fraction of a ms ahead of Date.now()
      if (!st.isFile() || age < -1000 || age > MAX_AGE_MS) return null;
      return real;
    } catch {
      return null;
    }
  }

  async function screenshot(thread: number | undefined): Promise<void> {
    const root = picturesRoot();
    if (!root) {
      log("desktop.refused", { reason: "no_pictures" });
      return void (await say(thread, `${DOWN}: cartella Immagini non trovata`));
    }
    let r: RunResult;
    try {
      r = await run(["python3", "-I", d.helperPath, "screenshot"], TIMEOUT_MS);
    } catch (e) {
      log("desktop_error", codeFields(e));
      return void (await say(thread, `${DOWN}: errore`));
    }
    if (r.code !== 0) {
      const why = r.code === -1 ? 5 : r.code;
      log("desktop.refused", { code: why });
      return void (await say(
        thread,
        (why === 3 && BY_REASON[r.stderr.trim()]) ||
          BY_CODE[why] ||
          `${DOWN}: errore`,
      ));
    }
    const file = vet(r.stdout, root);
    if (!file) {
      log("desktop.refused", { reason: "bad_path" });
      return void (await say(thread, `${DOWN}: risposta non valida`));
    }
    try {
      const buf = (d.read ?? readFileSync)(file);
      await d.queue.push(() =>
        d.api.sendPhoto(d.groupChatId, new InputFile(buf, "schermo.png"), {
          ...SILENT,
          ...(thread !== undefined ? { message_thread_id: thread } : {}),
        }),
      );
      log("desktop.sent", { bytes: buf.length });
    } catch (e) {
      log("desktop_error", codeFields(e));
      await say(
        thread,
        notice(ICON.warn, "/schermo", "invio non riuscito"),
        true,
      );
    } finally {
      try {
        unlinkSync(file);
      } catch {}
    }
  }
  return { screenshot };
}
