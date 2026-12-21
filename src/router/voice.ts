import { runBounded } from "../shared/proc.ts";

export const TRANSCRIBE_TIMEOUT_MS = 120_000;
export const ECHO_MAX = 3500;

// One transcription at a time across topics (a model process each).
let turn: Promise<unknown> = Promise.resolve();

/** Transcription of `file`, or null on empty output, non-zero exit or timeout. Never logs the text. */
export function transcribe(
  cmd: string,
  file: string,
  timeoutMs = TRANSCRIBE_TIMEOUT_MS,
): Promise<string | null> {
  const run = turn.then(async () => {
    try {
      return (await runBounded([cmd, file], timeoutMs)).trim() || null;
    } catch {
      return null;
    }
  });
  turn = run;
  return run;
}
