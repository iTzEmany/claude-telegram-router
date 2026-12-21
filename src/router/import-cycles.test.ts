import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// D-175: no import cycle in src/router, type-only imports included (static parse of import/export-from lines).
test("src/router has no import cycle", () => {
  const dir = import.meta.dir;
  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );
  const deps = new Map<string, string[]>();
  for (const f of files) {
    const src = readFileSync(join(dir, f), "utf8");
    const out: string[] = [];
    for (const m of src.matchAll(
      /^\s*(?:import|export)\b[^;]*?\bfrom\s+"\.\/([^"/]+\.ts)"|^\s*import\s+"\.\/([^"/]+\.ts)"/gm,
    ))
      out.push((m[1] ?? m[2]) as string);
    deps.set(f, out);
  }
  const cycles: string[] = [];
  const state = new Map<string, 1 | 2>(); // 1 on the stack, 2 done
  const visit = (f: string, path: string[]) => {
    if (state.get(f) === 2) return;
    if (state.get(f) === 1) {
      cycles.push([...path.slice(path.indexOf(f)), f].join(" -> "));
      return;
    }
    state.set(f, 1);
    for (const d of deps.get(f) ?? []) visit(d, [...path, f]);
    state.set(f, 2);
  };
  for (const f of files) visit(f, []);
  expect(cycles).toEqual([]);
});
