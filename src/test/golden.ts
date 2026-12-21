// Golden files: a builder's output compared literally with src/router/fixtures/golden/<name>.html.
// UPDATE_GOLDEN=1 writes (or rewrites) the file; a missing file without it fails with the way to create it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const GOLDEN_DIR = join(
  import.meta.dir,
  "..",
  "router",
  "fixtures",
  "golden",
);

export function golden(name: string, text: string, dir = GOLDEN_DIR): void {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`golden: bad name ${name}`);
  const file = join(dir, `${name}.html`);
  if (process.env.UPDATE_GOLDEN === "1") {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return;
  }
  let want: string;
  try {
    want = readFileSync(file, "utf8");
  } catch {
    throw new Error(
      `golden "${name}" is missing (${file}): run with UPDATE_GOLDEN=1 to record it`,
    );
  }
  if (want !== text)
    throw new Error(
      `golden "${name}" differs from ${file}\n--- expected\n${want}\n--- actual\n${text}\n(UPDATE_GOLDEN=1 rewrites it)`,
    );
}
