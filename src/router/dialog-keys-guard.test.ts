import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// R-134: only press.ts may send keys or text into a dialog. Static parse of the import/export statements from
// terminal.ts (named, `import *` and `export *` forms), like import-cycles.test.ts: comments do not count.
test("only press.ts imports sendDialogKey / sendDialogText from terminal.ts", () => {
  const dir = import.meta.dir;
  const users = readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .filter((f) => f !== "terminal.ts")
    .filter((f) => {
      const src = readFileSync(join(dir, f), "utf8");
      for (const m of src.matchAll(
        /^\s*(?:import|export)\b([^;]*?)\bfrom\s+"\.\/terminal\.ts"/gm,
      )) {
        const names = m[1] as string;
        if (/\*/.test(names) || /\bsendDialog(Key|Text)\b/.test(names))
          return true;
      }
      return false;
    });
  expect(users).toEqual(["press.ts"]);
});
