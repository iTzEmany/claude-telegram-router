// Cross-language contract: bin/ctg and packaging/tray.py repeat rules that live in src/shared (paths, NDJSON messages).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promptText } from "../src/router/export";
import { pct, tokens, usd } from "../src/router/stats";
import { topicName } from "../src/router/topics";
import { socketPath, stateDir } from "../src/shared/paths";
import {
  adminStatusResultSchema,
  adminStatusSchema,
  pluginMessageSchema,
} from "../src/shared/protocol";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
type Env = Record<string, string>;
const sh = (cmd: string[], env: Env) => {
  const r = Bun.spawnSync(cmd, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  return r.stdout.toString();
};
const py = (code: string, env: Env) =>
  sh(["python3", "-c", code], { PYTHONPATH: "packaging", ...env });

const RUNTIME: Env[] = [
  { XDG_RUNTIME_DIR: "/run/user/4242" },
  { XDG_RUNTIME_DIR: "relative/dir" },
  { XDG_RUNTIME_DIR: "" },
  {},
];
const STATE: Env[] = [
  { HOME: "/home/x" },
  { HOME: "/home/x", TELEGRAM_ROUTER_STATE_DIR: "/tmp/st" },
  { HOME: "/home/x", TELEGRAM_ROUTER_STATE_DIR: "rel/st" },
  { TELEGRAM_ROUTER_STATE_DIR: "" },
];

describe("socket path", () => {
  test.each(RUNTIME)("ctg and tray.py match socketPath() for %j", (env) => {
    const want = socketPath(env);
    expect(
      sh(
        ["bash", "-c", "CTG_SOURCE_ONLY=1 source bin/ctg; ctg_socket_path"],
        env,
      ),
    ).toBe(want);
    expect(
      py("import tray,os; print(tray.socket_path(os.environ))", env).trim(),
    ).toBe(want);
  });
});

const SL = "hooks/tgrouter-statusline.py";
const slPy = (code: string, env: Env) =>
  py(
    `import importlib.machinery as m,importlib.util as u\nl=m.SourceFileLoader('sl','${SL}')\nsl=u.module_from_spec(u.spec_from_loader('sl',l));l.exec_module(sl)\n${code}`,
    env,
  );

describe("status line script", () => {
  test.each(RUNTIME)("socket_path matches socketPath() for %j", (env) => {
    expect(
      slPy("import os; print(sl.socket_path(os.environ))", env).trim(),
    ).toBe(socketPath(env));
  });

  // The real run() in a fake /proc whose Claude ancestor carries the tgrouter marker, talking to a temp socket.
  const sent = (cost: number, pct: number | null, win: number | null) =>
    slPy(
      "import os,io,json,socket,tempfile,threading\n" +
        "d=tempfile.mkdtemp(dir='/tmp');p=d+'/telegram-router.sock'\n" +
        "l=socket.socket(socket.AF_UNIX);l.bind(p);l.listen(1)\n" +
        "pp=os.getppid();os.makedirs(f'{d}/proc/{pp}');os.makedirs(f'{d}/proc/7')\n" +
        "open(f'{d}/proc/{pp}/cmdline','wb').write(b'claude\\0plugin:tgrouter@inline\\0')\n" +
        "open(f'{d}/proc/{pp}/stat','w').write(f'{pp} (c) S 1 0')\n" +
        "def go():\n c,_=l.accept();print(c.recv(65536).decode(),end='');c.close()\n" +
        "t=threading.Thread(target=go);t.start()\n" +
        `sl.run(json.dumps({'cost':{'total_cost_usd':${cost}},'context_window':{'used_percentage':${pct === null ? "None" : pct},'context_window_size':${win === null ? "None" : win}}}),{'XDG_RUNTIME_DIR':d},d+'/proc',io.StringIO())\n` +
        "t.join()\n",
      {},
    );
  test.each([
    [0, null, null],
    [123456.789, 37.5, 1000000],
    [1.5, 100.4, 200000],
  ])(
    "the stats line (cost %p, pct %p, window %p) parses and ends with a newline",
    (cost, pct, win) => {
      const out = sent(cost, pct, win);
      expect(out.endsWith("\n")).toBe(true);
      const r = pluginMessageSchema.safeParse(JSON.parse(out));
      expect(r.success).toBe(true);
      const m = JSON.parse(out);
      expect(m.type).toBe("stats");
      expect(m.contextPct).toBe(pct === null ? null : Math.min(pct, 100));
      expect(m.windowSize).toBe(win);
    },
  );
});

describe("state dir", () => {
  test.each(STATE)("tray.py matches stateDir() for %j", (env) => {
    let want: string | null;
    try {
      want = stateDir(env);
    } catch {
      want = null;
    }
    expect(
      py("import tray,os; print(tray.state_dir(os.environ))", env).trim(),
    ).toBe(want === null ? "None" : want);
  });
});

describe("admin_status messages", () => {
  test("the request tray.py sends parses with the plugin-message schema", () => {
    const out = py(
      "import tray,socket,os,tempfile,threading\n" +
        "p=tempfile.mkdtemp(dir='/tmp')+'/s'\n" +
        "l=socket.socket(socket.AF_UNIX);l.bind(p);l.listen(1)\n" +
        "def go():\n c,_=l.accept();print(c.recv(4096).decode(),end='');c.close()\n" +
        "t=threading.Thread(target=go);t.start();tray.admin_status(p,1);t.join()\n",
      {},
    );
    expect(out.endsWith("\n")).toBe(true);
    const msg = JSON.parse(out);
    expect(pluginMessageSchema.safeParse(msg).success).toBe(true);
    expect(adminStatusSchema.safeParse(msg).success).toBe(true);
  });

  test("a schema-valid admin_status_result is accepted by live_chats", () => {
    const s = (live: boolean) => ({
      topicName: null,
      project: "p",
      claudePid: 1,
      startedAt: 1,
      lastActivity: 1,
      live,
    });
    const res = adminStatusResultSchema.parse({
      type: "admin_status_result",
      state: "running",
      startedAt: 1,
      version: "0",
      sessions: [s(true), s(false), s(true)],
      lastErrors: [],
    });
    expect(
      py(
        "import tray,sys,json; print(tray.live_chats(json.loads(sys.argv[1])))".replace(
          "sys.argv[1]",
          JSON.stringify(JSON.stringify(res)),
        ),
        {},
      ).trim(),
    ).toBe("2");
  });
});

describe("statusline formats", () => {
  const COSTS = [0, 0.005, 0.145, 1.005, 1.015, 2.675, 123456.789];
  const TOKENS = [0, 999, 1000, 999_949, 999_950, 4_100_000, 1e13];
  const PCTS = [null, 36.5, 38.5, 79.4, 79.6, 100];
  test("hook and router format cost, tokens and context the same", () => {
    const out = py(
      `import importlib.util as u, json
s = u.spec_from_file_location("sl", "hooks/tgrouter-statusline.py")
m = u.module_from_spec(s); s.loader.exec_module(m)
print(json.dumps([[m.usd(c) for c in json.loads(${JSON.stringify(JSON.stringify(COSTS))})], [m.compact(n) for n in json.loads(${JSON.stringify(JSON.stringify(TOKENS))})], [None if p is None else f"{int(p + 0.5)}%" for p in json.loads(${JSON.stringify(JSON.stringify(PCTS))})]]))`,
      {},
    );
    expect(JSON.parse(out)).toEqual([
      COSTS.map(usd),
      TOKENS.map(tokens),
      PCTS.map((p) => (p === null ? null : pct(p))),
    ]);
  });
});

describe("topic name", () => {
  const BASES = [
    "proj",
    "my proj",
    "",
    "a".repeat(130),
    `${"a".repeat(126)}😀😀`,
    `${"a".repeat(127)}😀`,
    "é".repeat(130),
    "😀".repeat(130),
  ];
  const cases = BASES.flatMap((b) => [1, 2, 3, 12].map((n) => [b, n] as const));
  test.each(cases)("ctg_topic_name matches topicName(%j, %d)", (base, n) => {
    const dir = base ? `/x/${base}` : "/";
    const out = Bun.spawnSync(
      [
        "bash",
        "-c",
        'CTG_SOURCE_ONLY=1 source bin/ctg; ctg_topic_name "$1" "ctg-a-$2"',
        "_",
        dir,
        String(n),
      ],
      { cwd: root, env: { PATH: process.env.PATH ?? "" } },
    ).stdout.toString();
    expect(out).toBe(topicName(base, n));
  });
});

// /export (src/router/export.ts `promptText`) ports the hook's prompt filter (hooks/transcript.py `is_prompt` +
// hooks/telegram-mirror.py `is_typed_prompt`): both read the fixture, and only the listed lines may differ.
describe("prompt filter", () => {
  const FIXTURE = "src/router/fixtures/export-transcript.jsonl";
  const lines = readFileSync(join(root, FIXTURE), "utf8").split("\n");
  const hookCode = [
    "import importlib.machinery as m,importlib.util as u,json,sys",
    `sys.path.insert(0,${JSON.stringify(join(root, "hooks"))})`,
    "import transcript",
    `l=m.SourceFileLoader('mi',${JSON.stringify(join(root, "hooks", "telegram-mirror.py"))})`,
    "mi=u.module_from_spec(u.spec_from_loader('mi',l));l.exec_module(mi)",
    "def keep(raw):",
    " try: e=json.loads(raw)",
    " except ValueError: return False",
    " if not isinstance(e,dict) or not transcript.is_prompt(e): return False",
    " c=e['message']['content']",
    " t=c if isinstance(c,str) else '\\n\\n'.join(b['text'] for b in transcript.blocks(e) if b.get('type')=='text' and isinstance(b.get('text'),str))",
    " return mi.is_typed_prompt(t.strip())",
    "print(json.dumps([keep(x) for x in open(sys.argv[1],encoding='utf-8').read().split('\\n')]))",
  ].join("\n");
  // Lines the two filters treat differently on purpose (substring of the line -> who keeps it), in fixture order.
  const INTENDED: Array<[string, "export" | "hook"]> = [
    ["<bash-input>", "hook"], // a typed !cmd may carry secrets: the export is conversation only
    ["<bash-stdout>", "hook"], // command output is not a typed prompt: the export drops it
    ["<bash-stderr>SECRET", "hook"],
    ["<local-command-stdout>", "hook"],
    ["<local-command-stderr>", "hook"],
    ["[Request interrupted", "hook"],
    ["Domanda dal telefono", "export"], // the mirror skips phone prompts (already in the topic); the export keeps them, unwrapped
    ["SECRET_ORIGIN_TASK", "hook"], // the export drops rows whose origin.kind is not human/channel
    ["SECRET_ORIGIN_PEER", "hook"],
    ["<local-command-caveat>", "hook"],
    ["SECRET_NONAME", "hook"], // command wrapper without a <command-name>: plumbing
    [">Con id<", "export"],
  ];

  test("export keeps the same user prompts as the hook, except the listed differences", () => {
    const r = Bun.spawnSync(
      ["python3", "-I", "-c", hookCode, join(root, FIXTURE)],
      { cwd: root, env: { PATH: process.env.PATH ?? "" } },
    );
    expect(r.stderr.toString()).toBe("");
    const hook = JSON.parse(r.stdout.toString()) as boolean[];
    expect(hook).toHaveLength(lines.length);
    const exp = lines.map((raw) => {
      let e: unknown;
      try {
        e = JSON.parse(raw);
      } catch {
        return false;
      }
      if (!e || typeof e !== "object" || Array.isArray(e)) return false;
      const x = e as Record<string, unknown>;
      // renderTranscript's own guard before promptText
      if (x.type !== "user" || x.isSidechain || x.isCompactSummary)
        return false;
      return promptText(x) !== null;
    });
    const diff = lines.flatMap((raw, i) =>
      hook[i] === exp[i] ? [] : [[raw, hook[i] ? "hook" : "export"]],
    );
    const want = INTENDED.map(([sub, who]) => {
      const raw = lines.find((x) => x.includes(sub));
      expect(raw).toBeDefined(); // the fixture still carries every listed case
      return [raw, who];
    });
    expect(diff).toEqual(want);
    expect(exp.filter(Boolean).length).toBeGreaterThanOrEqual(3); // typed prompts are kept by both
  });
});
