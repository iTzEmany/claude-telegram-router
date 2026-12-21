import { expect, test } from "bun:test";
import { createLineDecoder, encode } from "../shared/protocol.ts";
import { tmpDir } from "../test/setup.ts";
import { runAdminStatus, runLogs, runRestart } from "./admin.ts";

test("runAdminStatus prints sessions and error names from a fake router", async () => {
  const path = `${tmpDir("adm-")}/r.sock`;
  let got: unknown[] = [];
  const server = Bun.listen({
    unix: path,
    socket: {
      data(s, chunk) {
        got = createLineDecoder(() => {})(chunk);
        s.write(
          encode({
            type: "admin_status_result",
            state: "running",
            startedAt: 1_700_000_000_000,
            version: "9.9.9",
            sessions: [
              {
                topicName: "proj-a",
                project: "proj",
                claudePid: 77,
                startedAt: 1,
                lastActivity: 2,
                live: true,
              },
            ],
            lastErrors: [{ ts: 3, event: "router.mirror_error" }],
          }),
        );
      },
    },
  });
  const lines: string[] = [];
  const code = await runAdminStatus({
    socket: path,
    out: (l) => lines.push(l),
  });
  server.stop(true);
  expect(code).toBe(0);
  expect(got).toEqual([{ type: "admin_status", v: 1 }]);
  const all = lines.join("\n");
  expect(all).toContain("versione 9.9.9");
  expect(all).toContain("Chat collegate: 1");
  expect(all).toContain("proj-a · progetto proj · pid 77 · attiva");
  expect(all).toContain("router.mirror_error");
});

test("runLogs rejects a bad N with usage and exit 2", () => {
  for (const n of [Number("abc"), 0, -3]) {
    const err: string[] = [];
    expect(runLogs({ n, out: () => {}, err: (l) => err.push(l) })).toBe(2);
    expect(err[0]).toContain("Usage");
  }
});

test.each([
  ["unconfigured", "non configurato: esegui telegram-router setup"],
  ["starting", "servizio in avvio"],
])(
  "runAdminStatus with a %s router prints the state, not «giù»",
  async (state, text) => {
    const path = `${tmpDir("adm-")}/r.sock`;
    const server = Bun.listen({
      unix: path,
      socket: {
        data(s) {
          s.write(
            encode({
              type: "admin_status_result",
              state: state as never,
              startedAt: 1,
              version: "1",
              sessions: [],
              lastErrors: [],
            }),
          );
        },
      },
    });
    const lines: string[] = [];
    const code = await runAdminStatus({
      socket: path,
      out: (l) => lines.push(l),
    });
    server.stop(true);
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain(text);
    expect(lines.join("\n")).not.toContain("giù");
  },
);

test("runLogs rejects N above 10000", () => {
  expect(runLogs({ n: 10001, out: () => {}, err: () => {} })).toBe(2);
  expect(runLogs({ n: 10000, out: () => {} })).toBe(0);
});

test("runRestart runs the exact argv, prints status, propagates the exit code", async () => {
  for (const code of [0, 5]) {
    let argv: string[] = [];
    let statusCalls = 0;
    const r = await runRestart({
      out: () => {},
      err: () => {},
      status: async () => {
        statusCalls++;
        return 0;
      },
      run: async (a) => {
        argv = a;
        return { code, stdout: "", stderr: "" };
      },
    });
    expect(argv).toEqual(["systemctl", "--user", "restart", "telegram-router"]);
    expect(r).toBe(code);
    expect(statusCalls).toBe(1);
  }
});

test("runRestart on timeout exits non-zero with a message and skips status", async () => {
  const errs: string[] = [];
  let statusCalls = 0;
  const r = await runRestart({
    out: () => {},
    err: (l) => errs.push(l),
    status: async () => {
      statusCalls++;
      return 0;
    },
    run: async () => ({ code: -1, stdout: "", stderr: "" }),
  });
  expect(r).toBe(1);
  expect(errs.join()).toContain("timed out");
  expect(statusCalls).toBe(0);
});

test("runRestart retries while the status says «non collegato», then prints only the last line", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const out: string[] = [];
  const r = await runRestart({
    out: (l) => out.push(l),
    err: () => {},
    status: async (o) => {
      o(
        ++calls < 3
          ? "📡 Telegram: non collegato (servizio giù)"
          : "📡 Telegram: attivo · argomento x",
      );
      return 0;
    },
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    sleep: async (ms) => void sleeps.push(ms),
  });
  expect(r).toBe(0);
  expect(calls).toBe(3);
  expect(sleeps).toEqual([500, 500]);
  expect(out).toEqual(["riavviato", "📡 Telegram: attivo · argomento x"]);
});

test("runRestart gives up after about 3 s of «non collegato»", async () => {
  let calls = 0;
  let slept = 0;
  await runRestart({
    out: () => {},
    err: () => {},
    status: async (o) => {
      calls++;
      o("📡 Telegram: non collegato (servizio giù)");
      return 0;
    },
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    sleep: async (ms) => {
      slept += ms;
    },
  });
  expect(calls).toBe(6);
  expect(slept).toBeLessThanOrEqual(3000);
});

test("runRestart outside a ctg chat (no status line) asks once", async () => {
  let calls = 0;
  await runRestart({
    out: () => {},
    err: () => {},
    status: async () => {
      calls++;
      return 1;
    },
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    sleep: async () => {},
  });
  expect(calls).toBe(1);
});
