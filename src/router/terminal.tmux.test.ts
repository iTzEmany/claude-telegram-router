import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStat } from "../shared/proc.ts";
import { tmpDir } from "../test/setup.ts";
import { defaultPaneDeps } from "./pane.ts";
import type { Session } from "./registry.ts";
import { typeLine } from "./terminal.ts";

const hasTmux = Bun.which("tmux") !== null;
if (!hasTmux) console.warn("SKIP terminal.tmux.test.ts: tmux is not installed");

let dir: string;
let sock: string;
beforeEach(() => {
  dir = tmpDir("tt-");
  sock = join(dir, "s");
});
afterEach(async () => {
  if (hasTmux)
    await Bun.spawn(["tmux", "-S", sock, "kill-server"], { stderr: "ignore" })
      .exited;
});
const tmux = async (...a: string[]) => {
  const p = Bun.spawn(["tmux", "-S", sock, ...a], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return (await new Response(p.stdout).text()).trim();
};

// A pane that looks like Claude Code's input box and appends every line it reads to a file.
async function boxPane(): Promise<Session> {
  const out = join(dir, "out");
  const rule = "─".repeat(30);
  const script = join(dir, "box.sh");
  // redraws the box on every key, so typed text shows in it; Enter appends the buffer to the out file
  writeFileSync(
    script,
    `export LC_ALL=C.UTF-8; stty -echo -icanon min 1; b=''; draw(){ printf '\\033[H\\033[2J'; printf '%s\\n' '${rule}' "❯ $b" '${rule}' '  footer'; }; draw; while IFS= read -r -N1 c; do if [ "$c" = $'\\n' ] || [ "$c" = $'\\r' ]; then printf '%s\\n' "$b" >> ${out}; b=''; else b="$b$c"; fi; draw; done\n`,
  );
  await tmux(
    "new-session",
    "-d",
    "-x",
    "120",
    "-y",
    "20",
    "-s",
    "t",
    `bash ${script}`,
  );
  await Bun.sleep(300);
  const pane = await tmux("display-message", "-p", "-t", "t", "#{pane_id}");
  const pid = Number(
    await tmux("display-message", "-p", "-t", "t", "#{pane_pid}"),
  );
  return {
    claudePid: pid,
    projectDir: "/p",
    tmuxSocket: sock,
    tmuxPane: pane,
    identity: { starttime: readStat(pid)?.starttime ?? -1 },
    conn: { id: 1, send() {}, close() {} },
    threadId: 1,
    topicName: "t",
    startedAt: 0,
    lastActivity: 0,
  };
}
const deps = { ...defaultPaneDeps, isLive: () => true };
const lines = () =>
  readFileSync(join(dir, "out"), "utf8").split("\n").slice(0, -1);

test.skipIf(!hasTmux)(
  "typeLine types exactly the text into a real pane",
  async () => {
    const s = await boxPane();
    const text = `-x ; "q" 'z' $(echo no) \`id\` ciao è 🙂`;
    expect(await typeLine(s, text, deps)).toEqual({ ok: true });
    await Bun.sleep(300);
    expect(lines()).toEqual([text]);
  },
);

test.skipIf(!hasTmux)(
  "6 concurrent calls arrive as 6 separate lines, in order",
  async () => {
    const s = await boxPane();
    const texts = [0, 1, 2, 3, 4, 5].map((i) => `MSG${i} ciao`);
    const rs = await Promise.all(texts.map((t) => typeLine(s, t, deps)));
    expect(rs.map((r) => r.ok)).toEqual(texts.map(() => true));
    await Bun.sleep(300);
    expect(lines()).toEqual(texts);
  },
);

test.skipIf(!hasTmux)(
  "a trailing ; is not a tmux separator: ;-edged texts arrive exactly",
  async () => {
    const s = await boxPane();
    const texts = ["abc;", "a;b;", "\\;", ";", ";;", "x \\;"];
    for (const t of texts)
      expect(await typeLine(s, t, deps)).toEqual({ ok: true });
    await Bun.sleep(300);
    expect(lines()).toEqual(texts);
  },
);
