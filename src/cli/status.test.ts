import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLineDecoder, encode } from "../shared/protocol.ts";
import { startHarness } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { findClaudePid, runStatus } from "./status.ts";

/** Fake /proc: pid -> [ppid, cmdline]. */
function fakeProc(tree: Record<number, [number, string]>): string {
  const root = tmpDir("proc-");
  for (const [pid, [ppid, cmd]] of Object.entries(tree)) {
    mkdirSync(join(root, pid));
    writeFileSync(join(root, pid, "stat"), `${pid} (a) b) S ${ppid} 1 1`);
    writeFileSync(join(root, pid, "cmdline"), cmd.replaceAll(" ", "\0"));
  }
  return root;
}
const PROC = () =>
  fakeProc({
    50: [40, "bash -c hook"],
    40: [30, "claude --channels plugin:tgrouter@inline"],
    30: [1, "tmux"],
  });
const run = async (socket: string, procRoot: string) => {
  const lines: string[] = [];
  const code = await runStatus({
    socket,
    out: (l) => lines.push(l),
    from: 50,
    procRoot,
  });
  return { code, lines };
};

test("findClaudePid finds the nearest marker ancestor, null without one", () => {
  expect(findClaudePid(50, PROC())).toBe(40);
  expect(findClaudePid(30, PROC())).toBeNull();
  expect(findClaudePid(999, PROC())).toBeNull();
});

test("marker must be a whole argv element or --flag=marker", () => {
  const t = (cmd: string) =>
    findClaudePid(50, fakeProc({ 50: [40, "bash"], 40: [1, cmd] }));
  expect(t("bash -c grep-plugin:tgrouter@inline")).toBeNull();
  expect(
    t("claude --dangerously-load-development-channels plugin:tgrouter@inline"),
  ).toBe(40);
  expect(t("claude --channels=plugin:tgrouter@inline")).toBe(40);
});

test("comma-separated channel lists match, look-alikes do not", () => {
  const t = (cmd: string) =>
    findClaudePid(50, fakeProc({ 50: [40, "bash"], 40: [1, cmd] }));
  expect(t("claude --channels plugin:a,plugin:tgrouter@inline")).toBe(40);
  expect(t("claude --channels=plugin:tgrouter@inline,plugin:b")).toBe(40);
  expect(t("claude --channels plugin:tgrouter@inline-evil")).toBeNull();
});

test("topic name is one clean line, capped at 128 chars", async () => {
  const sock = join(tmpDir("st-"), "s.sock");
  const srv = Bun.listen({
    unix: sock,
    socket: {
      data(s) {
        s.write(
          encode({
            type: "status_result",
            topicName: `a\nb\x1b[31mc${"x".repeat(300)}`,
          }),
        );
      },
    },
  });
  const r = await run(sock, PROC());
  srv.stop(true);
  expect(r.lines).toHaveLength(1);
  expect(r.lines[0]).toBe(
    `📡 Telegram: attivo · argomento ab[31mc${"x".repeat(121)}`,
  );
});

test("router answers null twice then goes silent: total <= 2.5 s, never servizio giù", async () => {
  const sock = join(tmpDir("st-"), "s.sock");
  let n = 0;
  const srv = Bun.listen({
    unix: sock,
    socket: {
      data(s) {
        if (++n <= 2)
          setTimeout(
            () => s.write(encode({ type: "status_result", topicName: null })),
            620,
          );
      },
    },
  });
  const t = Date.now();
  const r = await run(sock, PROC());
  const took = Date.now() - t;
  srv.stop(true);
  expect(r.lines).toEqual(["📡 Telegram: attivo (argomento in creazione)"]);
  expect(took).toBeGreaterThan(2300); // the deadline is really used
  expect(took).toBeLessThan(2650);
});

test("not a tgrouter chat: exit 1, no output", async () => {
  const r = await runStatus({
    socket: "/nonexistent/s",
    out: () => {},
    from: 30,
    procRoot: PROC(),
  });
  expect(r).toBe(1);
});

test("no router: servizio giù", async () => {
  const r = await run(join(tmpDir("st-"), "x.sock"), PROC());
  expect(r).toEqual({
    code: 0,
    lines: ["📡 Telegram: non collegato (servizio giù)"],
  });
});

test("peer that never answers: servizio giù within ~1 s", async () => {
  const sock = join(tmpDir("st-"), "s.sock");
  const srv = Bun.listen({ unix: sock, socket: { data() {} } });
  const t = Date.now();
  const r = await run(sock, PROC());
  srv.stop(true);
  expect(r.lines).toEqual(["📡 Telegram: non collegato (servizio giù)"]);
  expect(Date.now() - t).toBeLessThan(1600);
});

test("known pid without topic after retries: in creazione; with topic: attivo", async () => {
  const sock = join(tmpDir("st-"), "s.sock");
  let name: string | null = null;
  const srv = Bun.listen({
    unix: sock,
    socket: {
      data(s, chunk) {
        for (const m of createLineDecoder(() => {})(chunk) as {
          type: string;
        }[])
          if (m.type === "status")
            s.write(encode({ type: "status_result", topicName: name }));
      },
    },
  });
  const slow = run(sock, PROC());
  setTimeout(() => {
    name = "proj";
  }, 600); // hello trails: the retry picks it up
  expect((await slow).lines).toEqual(["📡 Telegram: attivo · argomento proj"]);
  name = null;
  expect((await run(sock, PROC())).lines).toEqual([
    "📡 Telegram: attivo (argomento in creazione)",
  ]);
  srv.stop(true);
});

test("real router: status works without hello; known pid gets its topic, unknown gets null", async () => {
  const h = await startHarness();
  try {
    const { name } = await h.join(40, h.project("demo"));
    const q = async (pid: number) => {
      const c = await h.connect(pid + 1000, "/x", false);
      c.send({ type: "status", v: 1, claudePid: pid });
      return (await c.next("status_result")).topicName;
    };
    expect(await q(40)).toBe(name);
    expect(await q(41)).toBeNull();
    expect((await run(h.socketPath, PROC())).lines).toEqual([
      `📡 Telegram: attivo · argomento ${name}`,
    ]);
  } finally {
    await h.stop();
  }
});
