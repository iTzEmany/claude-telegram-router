// Bun runs every test file in one process: restore spies and env after each test so files cannot leak into each other.
import { afterAll, afterEach, mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const envBefore = { ...process.env };
afterEach(() => {
  mock.restore();
  for (const k of Object.keys(process.env))
    if (!(k in envBefore)) delete process.env[k];
  Object.assign(process.env, envBefore);
});

// Every test directory comes from here: under os.tmpdir(), removed after the whole run (a preload afterAll
// is global), even when a test dies before its teardown. Short prefixes: sockets inside must stay under 108 bytes.
const made = new Set<string>();
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
export function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.add(d);
  return d;
}

// Same, under /tmp/claude-$UID (0700): for unix sockets when os.tmpdir() may be too long for the 108-byte limit.
export function shortTmpDir(prefix: string): string {
  const base = `/tmp/claude-${process.getuid?.() ?? 0}`;
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const d = mkdtempSync(join(base, prefix));
  made.add(d);
  return d;
}
