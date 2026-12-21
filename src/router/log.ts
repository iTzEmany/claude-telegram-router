import { cut } from "../shared/text.ts";

const secrets = new Set<string>();
const GENERIC_TOKEN = /\d{5,}(?::|%3A)[A-Za-z0-9_-]{30,}/gi;

export function addSecret(s: string): void {
  if (s.length < 8) return;
  secrets.add(s);
  secrets.add(encodeURIComponent(s));
  const i = s.indexOf(":");
  if (i >= 0 && s.length - i - 1 >= 8) secrets.add(s.slice(i + 1));
}

/** Test only. */
export function resetSecrets(): void {
  secrets.clear();
}

export function redact(s: string): string {
  let out = s;
  for (const secret of secrets) out = out.split(secret).join("[REDACTED]");
  return out.replace(GENERIC_TOKEN, "[REDACTED]");
}

type LogFields = Record<string, string | number | boolean | null | undefined>;

const SAFE_NAME = /^[\w.-]+$/;
const name = (s: string) => (SAFE_NAME.test(s) ? s : JSON.stringify(s));

const MAX_ERRORS = 10;
const errors: { ts: number; event: string }[] = [];
/** Last error events (name + time only), for `telegram-router status`. */
export function recentErrors(): { ts: number; event: string }[] {
  return [...errors];
}
const DAY = 86_400_000;
let stamps: number[] = [];
/** Error-level events in the last 24 h (timestamps only, pruned on read and write). */
export function errorsLast24h(now = Date.now()): number {
  stamps = stamps.filter((t) => now - t < DAY);
  return stamps.length;
}
/** Test only. */
export function resetErrors(): void {
  errors.length = 0;
  stamps = [];
}

// Never log message text: callers pass ids and counts only.
export function log(event: string, fields: LogFields = {}): void {
  if (event.endsWith("_error")) {
    errors.push({ ts: Date.now(), event: cut(event, 100) });
    stamps.push(Date.now());
    if (stamps.length > 10_000) stamps.shift();
    if (errors.length > MAX_ERRORS) errors.shift();
  }
  const parts = [name(event)];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    const s = String(v);
    parts.push(
      `${name(k)}=${/[\s"=\p{Cc}]/u.test(s) || s === "" ? JSON.stringify(s) : s}`,
    );
  }
  process.stderr.write(`${redact(parts.join(" "))}\n`);
}

export function errorFields(err: unknown): { error: string } {
  let m: string;
  try {
    m = err instanceof Error ? err.message : String(err);
  } catch {
    m = "unprintable error";
  }
  return { error: redact(m).slice(0, 300) };
}

/** fs and spawn errors carry paths in their messages: log the code and the class name only, never the message. */
export function codeFields(e: unknown): { code: string; name: string } {
  const x = e as { name?: unknown } | null;
  return {
    code: String(errCode(e) ?? "error").slice(0, 40),
    name: String(x?.name ?? "").slice(0, 40),
  };
}

/** The `.code` of an fs/spawn error, if any. */
export function errCode(e: unknown): string | undefined {
  return (e as { code?: string } | null)?.code;
}
