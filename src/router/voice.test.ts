import { expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { transcribe } from "./voice.ts";

function stub(body: string) {
  const p = join(tmpDir("voice-"), "t.sh");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

test("stdout trimmed, file path is the only argument", async () => {
  expect(await transcribe(stub('echo "  ciao $1 $#  "'), "/f.ogg")).toBe(
    "ciao /f.ogg 1",
  );
});
test("empty output, failure and timeout give null", async () => {
  expect(await transcribe(stub("echo"), "/f")).toBeNull();
  expect(await transcribe(stub("echo x; exit 3"), "/f")).toBeNull();
  expect(await transcribe(stub("sleep 5"), "/f", 100)).toBeNull();
  expect(await transcribe("/nonexistent/cmd", "/f")).toBeNull();
});

test("transcriptions run one at a time across callers", async () => {
  const dir = tmpDir("voice-");
  const log = join(dir, "log");
  const p = stub(`echo start >> ${log}; sleep 0.2; echo end >> ${log}; echo x`);
  await Promise.all([
    transcribe(p, "/a"),
    transcribe(p, "/b"),
    transcribe(p, "/c"),
  ]);
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
    "start",
    "end",
    "start",
    "end",
    "start",
    "end",
  ]);
});
