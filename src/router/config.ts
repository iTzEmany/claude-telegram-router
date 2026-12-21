import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { home, statePaths } from "../shared/paths.ts";
import { addSecret, errCode, log } from "./log.ts";

const TOKEN_RE = /^\d+:[A-Za-z0-9_-]{30,100}$/;
const code = (e: unknown) => errCode(e) ?? "unknown error";

// Error messages never contain the token value.
export function loadToken(stateDir: string): string {
  const path = statePaths(stateDir).env;
  let mode: number;
  let text: string;
  try {
    mode = statSync(path).mode;
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (code(e) === "ENOENT")
      throw new Error(
        `${path} not found: create it with TELEGRAM_BOT_TOKEN=<token> and chmod 600`,
      );
    throw new Error(`cannot read ${path}: ${code(e)}`);
  }
  if (mode & 0o077)
    throw new Error(`${path} is accessible by others: chmod 600 ${path}`);
  let token = "";
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^TELEGRAM_BOT_TOKEN=(.*)$/);
    if (m?.[1] !== undefined)
      token = m[1].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  if (!token) throw new Error(`TELEGRAM_BOT_TOKEN missing or empty in ${path}`);
  if (!TOKEN_RE.test(token))
    throw new Error(`TELEGRAM_BOT_TOKEN in ${path} is not a valid bot token`);
  addSecret(token);
  return token;
}

// undefined = file missing; JSON null is a real (invalid) value.
function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (code(e) === "ENOENT") return undefined;
    throw new Error(`cannot read ${path}: ${code(e)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
}

const accessSchema = z.object({
  allowFrom: z.array(
    z
      .union([z.string(), z.number().int()])
      .transform(String)
      .pipe(z.string().regex(/^\d+$/)),
  ),
});

export function loadAccess(stateDir: string): { allowFrom: string[] } | null {
  const path = statePaths(stateDir).access;
  const j = readJson(path);
  if (j === undefined) return null;
  const r = accessSchema.safeParse(j);
  if (!r.success) throw new Error(`${path} invalid: ${r.error.message}`);
  return { allowFrom: r.data.allowFrom };
}

export const DEFAULT_TRANSCRIBE_CMD = `${home()}/.local/share/trascrivi/trascrivi.sh`;

export type RouterConfig = {
  groupChatId: number;
  allowRawInput: boolean;
  transcribeCmd?: string; // `~` already expanded by loadRouterConfig
  presenceMinutes?: number; // R-91: how long a terminal prompt silences that chat's finals (0 = off)
  costCapChatUsd?: number; // R-118: spending caps in list-price dollars, none by default
  costCapDayUsd?: number;
  inboxMaxMB?: number; // R-114: inbox size cap
  fileRoots?: string[]; // absolute, `~` expanded; extra folders `/file` may read (default none)
};

const routerSchema = z.object({
  groupChatId: z.number().int().negative(),
  allowRawInput: z.boolean().default(true),
  transcribeCmd: z.string().min(1).default(DEFAULT_TRANSCRIBE_CMD),
  presenceMinutes: z.number().int().min(0).max(60).default(5),
  costCapChatUsd: z.number().positive().finite().optional(),
  costCapDayUsd: z.number().positive().finite().optional(),
  inboxMaxMB: z.number().int().min(10).max(10_000).default(500),
  fileRoots: z
    .array(
      z
        .string()
        .transform((p) => p.replace(/^~(?=\/|$)/, home()))
        .pipe(z.string().startsWith("/")),
    )
    .default([]),
});

export function loadRouterConfig(stateDir: string): RouterConfig | null {
  const path = statePaths(stateDir).routerConfig;
  const j = readJson(path);
  if (j === undefined) return null;
  if (typeof j === "object" && j !== null && "usage" in j)
    log("router.config_usage_ignored", { path }); // the per-turn usage line is gone (stats message)
  const r = routerSchema.safeParse(j);
  if (!r.success) throw new Error(`${path} invalid: ${r.error.message}`);
  const { transcribeCmd, ...rest } = r.data;
  return {
    ...rest,
    transcribeCmd: transcribeCmd.replace(/^~(?=\/|$)/, home()),
  };
}
