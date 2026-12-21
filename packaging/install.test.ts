import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpDir } from "../src/test/setup";

const here = import.meta.dir;
const repo = resolve(here, "..");
const fx = (n: string) => join(here, "fixtures", n);
const OLD_HOOK = readFileSync(fx("old-hook.py"), "utf8");

type Opts = {
  settings?: string;
  context?: string;
  hook?: boolean;
  dotfiles?: boolean; // settings.json and context.sh are symlinks into ~/dotfiles
};
function setup(o: Opts = {}) {
  const home = tmpDir("ti-");
  const put = (rel: string, content: string, mode = 0o644) => {
    const p = join(home, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
    chmodSync(p, mode);
  };
  const settings =
    o.settings ??
    readFileSync(fx("settings.json"), "utf8").replaceAll("@HOME@", home);
  const context = o.context ?? readFileSync(fx("context.sh"), "utf8");
  const pre = o.dotfiles ? "dotfiles" : ".claude";
  put(`${pre}/settings.json`, settings, 0o600);
  put(`${pre}/context.sh`, context, 0o755);
  if (o.dotfiles) {
    mkdirSync(join(home, ".claude/scripts"), { recursive: true });
    symlinkSync(
      join(home, "dotfiles/settings.json"),
      join(home, ".claude/settings.json"),
    );
    symlinkSync(
      join(home, "dotfiles/context.sh"),
      join(home, ".claude/scripts/context.sh"),
    );
  } else {
    mkdirSync(join(home, ".claude/scripts"), { recursive: true });
    put(".claude/scripts/context.sh", context, 0o755);
  }
  if (o.hook !== false)
    put(".claude/hooks/telegram-mirror.py", OLD_HOOK, 0o755);
  return home;
}
// Fake systemctl first on PATH: appends its arguments to <home>.sysctl.log (outside HOME), exits 0. Never the real one.
const fakeBins = new Map<string, string>();
function fakeBin(home: string) {
  let d = fakeBins.get(home);
  if (!d) {
    d = tmpDir("fk-");
    writeFileSync(
      join(d, "systemctl"),
      `#!/bin/sh\necho "$*" >>"${d}/calls.log"\n[ -n "$FAKE_FAIL" ] && case "$*" in *"$FAKE_FAIL"*) exit 1;; esac\nexit 0\n`,
    );
    chmodSync(join(d, "systemctl"), 0o755);
    // gio, gdbus and setsid only log; xdg-user-dir answers $HOME/Desktop. Never the real ones (real session bus, real desktop).
    for (const n of ["gio", "gdbus", "setsid"])
      writeFileSync(
        join(d, n),
        `#!/bin/sh\necho "${n} $*" >>"${d}/calls.log"\n`,
      );
    writeFileSync(join(d, "xdg-user-dir"), '#!/bin/sh\necho "$HOME/Desktop"\n');
    // stands in for the python that imports gi (TRAY_PY in run()): tests never import gi
    writeFileSync(join(d, "tray-python"), "#!/bin/sh\nexit 0\n");
    for (const n of ["gio", "gdbus", "setsid", "xdg-user-dir", "tray-python"])
      chmodSync(join(d, n), 0o755);
    fakeBins.set(home, d);
  }
  return d;
}
const sysCalls = (home: string) => {
  const f = join(fakeBin(home), "calls.log");
  return existsSync(f)
    ? readFileSync(f, "utf8")
        .trim()
        .split("\n")
        .filter((l) => !l.includes("show-environment"))
        .filter((l) => !/^(gio|gdbus|setsid) /.test(l))
    : [];
};
function run(script: string, home: string, extra: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bash", resolve(here, script)], {
    env: {
      TRAY_PY: join(fakeBin(home), "tray-python"),
      ...extra,
      PATH: `${fakeBin(home)}:${process.env.PATH ?? ""}`,
      HOME: home,
    },
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString(),
    err: r.stderr.toString(),
  };
}
// Every file/dir/symlink under root, with mode and content (symlinks: target) — a full fingerprint.
function snapshot(root: string, rel = ""): Record<string, string> {
  const res: Record<string, string> = {};
  for (const n of readdirSync(join(root, rel)).sort()) {
    const r = join(rel, n);
    const st = lstatSync(join(root, r));
    if (st.isSymbolicLink()) res[r] = `-> ${readlinkSync(join(root, r))}`;
    else if (st.isDirectory()) {
      res[r] = "dir";
      Object.assign(res, snapshot(root, r));
    } else
      res[r] =
        `${(st.mode & 0o777).toString(8)} ${readFileSync(join(root, r), "utf8")}`;
  }
  return res;
}
const bkRoot = (home: string) => join(home, ".claude/backups/telegram-router");
const backups = (home: string) =>
  existsSync(bkRoot(home)) ? readdirSync(bkRoot(home)) : [];
const count = (s: string, sub: string) => s.split(sub).length - 1;
const rd = (home: string, rel: string) => readFileSync(join(home, rel), "utf8");
const hookLink = (home: string) =>
  join(home, ".claude/hooks/telegram-mirror.py");

describe("install.sh / uninstall.sh", () => {
  test("installs, is idempotent, uninstall restores", () => {
    const home = setup();
    const settingsPath = join(home, ".claude/settings.json");
    const before = snapshot(home);
    const r = run("install.sh", home);
    expect(r.code).toBe(0);
    expect(readlinkSync(hookLink(home))).toBe(
      join(repo, "hooks/telegram-mirror.py"),
    );
    expect(readlinkSync(join(home, ".local/bin/telegram-router"))).toBe(
      join(repo, "bin/telegram-router"),
    );
    const s = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(s.hooks.UserPromptSubmit).toEqual([
      { hooks: [{ type: "command", command: hookLink(home) }] },
    ]);
    expect(s.permissions.defaultMode).toBe("plan");
    expect(lstatSync(settingsPath).mode & 0o777).toBe(0o600);
    const ctxPath = join(home, ".claude/scripts/context.sh");
    const ctx = readFileSync(ctxPath, "utf8");
    expect(count(ctx, "# telegram-router")).toBe(1);
    expect(ctx.split("\n")[1]).toContain("telegram_line() {");
    expect(ctx.split("\n")[2]).toContain('telegram-router" status --line');
    expect(Bun.spawnSync(["bash", "-n", ctxPath]).exitCode).toBe(0);
    expect(lstatSync(ctxPath).mode & 0o777).toBe(0o755);
    const [b] = backups(home);
    const bdir = join(bkRoot(home), b as string);
    expect(
      readFileSync(join(bdir, ".claude/hooks/telegram-mirror.py"), "utf8"),
    ).toBe(OLD_HOOK);
    const manifest = readFileSync(join(bdir, "manifest.txt"), "utf8");
    expect(manifest).toContain("changed .claude/settings.json");
    expect(manifest).toContain("settings entry=1 ups=1 hooks=0");
    expect(
      readFileSync(join(bdir, ".claude/scripts/context.sh"), "utf8"),
    ).not.toContain("# telegram-router");

    const mid = snapshot(home);
    const r2 = run("install.sh", home);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain("nothing to do");
    expect(snapshot(home)).toEqual(mid);
    expect(backups(home)).toHaveLength(1);

    const u = run("uninstall.sh", home);
    expect(u.code).toBe(0);
    const after = snapshot(home);
    for (const k of Object.keys(before)) {
      if (k === ".claude/settings.json") continue; // reformatted, compared below
      expect(after[k]).toBe(before[k] as string);
    }
    expect(JSON.parse(rd(home, ".claude/settings.json"))).toEqual(
      JSON.parse(
        readFileSync(fx("settings.json"), "utf8").replaceAll("@HOME@", home),
      ),
    );
    expect(lstatSync(hookLink(home)).isSymbolicLink()).toBe(false);
    expect(after[".local/bin/telegram-router"]).toBeUndefined();
  });

  test("symlinked settings.json and context.sh stay symlinks; backups are real files", () => {
    const home = setup({ dotfiles: true });
    const origSettings = rd(home, "dotfiles/settings.json");
    expect(run("install.sh", home).code).toBe(0);
    for (const [l, t] of [
      [".claude/settings.json", "dotfiles/settings.json"],
      [".claude/scripts/context.sh", "dotfiles/context.sh"],
    ] as const) {
      expect(lstatSync(join(home, l)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(home, l))).toBe(join(home, t));
    }
    expect(rd(home, "dotfiles/settings.json")).toContain("UserPromptSubmit");
    expect(rd(home, "dotfiles/context.sh")).toContain("# telegram-router");
    expect(lstatSync(join(home, "dotfiles/settings.json")).mode & 0o777).toBe(
      0o600,
    );
    const bdir = join(bkRoot(home), backups(home)[0] as string);
    const bs = join(bdir, ".claude/settings.json");
    expect(lstatSync(bs).isSymbolicLink()).toBe(false);
    expect(readFileSync(bs, "utf8")).toBe(origSettings);
    expect(
      lstatSync(join(bdir, ".claude/scripts/context.sh")).isSymbolicLink(),
    ).toBe(false);
    expect(readdirSync(join(home, "dotfiles")).sort()).toEqual([
      "context.sh",
      "settings.json",
    ]);

    expect(run("uninstall.sh", home).code).toBe(0);
    expect(
      lstatSync(join(home, ".claude/settings.json")).isSymbolicLink(),
    ).toBe(true);
    expect(rd(home, "dotfiles/context.sh")).not.toContain("# telegram-router");
    expect(rd(home, "dotfiles/settings.json")).not.toContain(
      "UserPromptSubmit",
    );
  });

  test.each([
    ["invalid JSON", "{ not json", "not valid JSON"],
    ["hooks is a list", '{"hooks": []}', '"hooks" is not an object'],
    [
      "UserPromptSubmit is an object",
      '{"hooks": {"UserPromptSubmit": {}}}',
      "is not a list",
    ],
  ])(
    "preflight failure (%s): exit 1, HOME byte-identical, no backup, no traceback",
    (_n, settings, msg) => {
      const home = setup({ settings });
      const before = snapshot(home);
      const r = run("install.sh", home);
      expect(r.code).toBe(1);
      expect(r.err).toContain(msg);
      expect(r.err).not.toContain("Traceback");
      expect(snapshot(home)).toEqual(before);
      expect(backups(home)).toEqual([]);
    },
  );

  test("read-only context.sh: preflight stops everything, nothing changed, no stray tmp", () => {
    const home = setup();
    chmodSync(join(home, ".claude/scripts/context.sh"), 0o444);
    const before = snapshot(home);
    const r = run("install.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not writable");
    expect(snapshot(home)).toEqual(before);
  });

  test("missing or one-line telegram_line header: warns, other parts done", () => {
    for (const context of [
      "#!/usr/bin/env bash\necho hi\n",
      "#!/usr/bin/env bash\ntelegram_line() { echo x; }\n",
    ]) {
      const home = setup({ context });
      const r = run("install.sh", home);
      expect(r.code).toBe(0);
      expect(r.err).toContain("header not found");
      expect(rd(home, ".claude/scripts/context.sh")).toBe(context);
      expect(rd(home, ".claude/settings.json")).toContain("UserPromptSubmit");
      expect(
        lstatSync(join(home, ".local/bin/telegram-router")).isSymbolicLink(),
      ).toBe(true);
    }
  });

  test("settings: unrelated values and entries survive; 1e5 stays 1e5; only our entry goes", () => {
    const settings = `{
  "num": 1e5,
  "ratio": 0.10,
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "x"
      }
    ]
  }
}
`;
    const home = setup({ settings });
    expect(run("install.sh", home).code).toBe(0);
    const mid = rd(home, ".claude/settings.json");
    expect(mid).toContain('"num": 1e5');
    expect(mid).toContain('"ratio": 0.10');
    expect(run("uninstall.sh", home).code).toBe(0);
    const s = rd(home, ".claude/settings.json");
    expect(s).toBe(settings);
  });

  test("a pre-existing identical entry is not ours: install adds nothing, uninstall leaves it", () => {
    const home = setup();
    const cmd = hookLink(home);
    const settings = `${JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd }] }],
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(home, ".claude/settings.json"), settings);
    run("install.sh", home);
    expect(
      JSON.parse(rd(home, ".claude/settings.json")).hooks.UserPromptSubmit,
    ).toHaveLength(1); // only the statusLine was added
    run("uninstall.sh", home);
    expect(rd(home, ".claude/settings.json")).toBe(settings);
  });

  test("hooks written with $HOME/ are ours: install adds one mirror command per event", () => {
    const home = setup();
    const h = {
      type: "command",
      command: "$HOME/.claude/hooks/telegram-mirror.py",
    };
    const hooks: Record<string, unknown> = {
      UserPromptSubmit: [{ hooks: [h] }],
      SubagentStart: [{ hooks: [h] }],
      SubagentStop: [{ hooks: [h] }],
      PreToolUse: [{ matcher: "AskUserQuestion", hooks: [h] }],
    };
    writeFileSync(
      join(home, ".claude/settings.json"),
      JSON.stringify({ hooks }, null, 2),
    );
    expect(run("install.sh", home).code).toBe(0);
    const s = JSON.parse(rd(home, ".claude/settings.json"));
    for (const ev of Object.keys(hooks))
      expect(count(JSON.stringify(s.hooks[ev]), "telegram-mirror.py")).toBe(1);
    expect(
      count(JSON.stringify(s.hooks.PermissionRequest), "telegram-mirror.py"),
    ).toBe(1);
  });

  describe("statusLine", () => {
    const slCmd = join(repo, "hooks/tgrouter-statusline.py");
    const sl = (home: string) =>
      JSON.parse(rd(home, ".claude/settings.json")).statusLine;

    test("added once, removed by uninstall, settings byte-identical afterwards", () => {
      const home = setup();
      const before = rd(home, ".claude/settings.json");
      const i = run("install.sh", home);
      expect(i.out).toContain("added statusLine");
      expect(sl(home)).toEqual({ type: "command", command: slCmd });
      const once = rd(home, ".claude/settings.json");
      const again = run("install.sh", home);
      expect(again.out).toContain("nothing to do");
      expect(rd(home, ".claude/settings.json")).toBe(once);
      expect(run("uninstall.sh", home).code).toBe(0);
      expect(rd(home, ".claude/settings.json")).toBe(before);
    });

    test("a statusLine of a moved checkout (script gone) is replaced, with a note and a backup", () => {
      const home = setup();
      const stale = {
        ...JSON.parse(rd(home, ".claude/settings.json")),
        statusLine: {
          type: "command",
          command: "/old/checkout/hooks/tgrouter-statusline.py",
        },
      };
      writeFileSync(
        join(home, ".claude/settings.json"),
        `${JSON.stringify(stale, null, 2)}\n`,
      );
      const i = run("install.sh", home);
      expect(i.err).toContain("moved checkout");
      expect(sl(home)).toEqual({ type: "command", command: slCmd });
      expect(backups(home)).toHaveLength(1);
    });

    test("a foreign statusLine is never overwritten or removed; install warns with the JSON to add", () => {
      const home = setup();
      const foreign = {
        ...JSON.parse(rd(home, ".claude/settings.json")),
        statusLine: { type: "command", command: "/usr/bin/mine" },
      };
      const text = `${JSON.stringify(foreign, null, 2)}\n`;
      writeFileSync(join(home, ".claude/settings.json"), text);
      const i = run("install.sh", home);
      expect(i.code).toBe(0);
      expect(i.err).toContain("statusLine");
      expect(i.err).toContain(slCmd);
      expect(sl(home)).toEqual({ type: "command", command: "/usr/bin/mine" });
      expect(run("uninstall.sh", home).code).toBe(0);
      expect(sl(home)).toEqual({ type: "command", command: "/usr/bin/mine" });
    });
  });

  test("uninstall continues after an error and exits non-zero", () => {
    const home = setup();
    run("install.sh", home);
    writeFileSync(join(home, ".claude/settings.json"), "{ broken");
    const u = run("uninstall.sh", home);
    expect(u.code).toBe(1);
    expect(u.err).toContain("settings.json");
    expect(u.err).not.toContain("Traceback");
    expect(rd(home, ".claude/scripts/context.sh")).not.toContain(
      "# telegram-router",
    );
    expect(rd(home, ".claude/hooks/telegram-mirror.py")).toBe(OLD_HOOK);
    expect(existsSync(join(home, ".local/bin/telegram-router"))).toBe(false);
  });

  test("uninstall without a hook backup warns and exits 0; a backed-up CLI file is restored", () => {
    const home = setup({ hook: false });
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(
      join(home, ".local/bin/telegram-router"),
      "#!/bin/sh\necho mine\n",
      { mode: 0o755 },
    );
    run("install.sh", home);
    const u = run("uninstall.sh", home);
    expect(u.code).toBe(0);
    expect(u.err).toContain("no backup of the original hook");
    expect(existsSync(hookLink(home))).toBe(false);
    expect(
      lstatSync(join(home, ".local/bin/telegram-router")).isSymbolicLink(),
    ).toBe(false);
    expect(rd(home, ".local/bin/telegram-router")).toBe(
      "#!/bin/sh\necho mine\n",
    );
  });

  test("uninstall leaves foreign symlinks alone and picks the newest regular backup", () => {
    const home = setup({ hook: false });
    const foreign = join(home, "foreign.py");
    writeFileSync(foreign, "foreign");
    mkdirSync(join(home, ".claude/hooks"), { recursive: true });
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    symlinkSync(foreign, hookLink(home));
    symlinkSync(foreign, join(home, ".local/bin/telegram-router"));
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(readlinkSync(hookLink(home))).toBe(foreign);
    expect(readlinkSync(join(home, ".local/bin/telegram-router"))).toBe(
      foreign,
    );
    expect(rd(home, "foreign.py")).toBe("foreign");

    // newest backup is a symlink (skipped), then regular new, regular old
    const mk = (name: string, content: string | null) => {
      const p = join(bkRoot(home), name, ".claude/hooks/telegram-mirror.py");
      mkdirSync(dirname(p), { recursive: true });
      if (content === null) symlinkSync(foreign, p);
      else writeFileSync(p, content);
    };
    mk("20250101T000000Z-1", "old");
    mk("20260101T000000Z-1", "new");
    mk("20270101T000000Z-1", null);
    rmSync(hookLink(home));
    symlinkSync(join(repo, "hooks/telegram-mirror.py"), hookLink(home));
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(rd(home, ".claude/hooks/telegram-mirror.py")).toBe("new");
    expect(rd(home, "foreign.py")).toBe("foreign");
  });

  test("the inserted line uses the CLI output, and falls back when it fails, is empty or is missing", () => {
    const home = setup();
    run("install.sh", home);
    const bin = join(home, ".local/bin/telegram-router");
    const ctx = join(home, ".claude/scripts/context.sh");
    const out = () =>
      Bun.spawnSync(["bash", ctx, "start"], {
        env: { PATH: process.env.PATH ?? "", HOME: home },
      }).stdout.toString();
    const stub = (body: string | null) => {
      Bun.spawnSync(["rm", "-f", bin]);
      if (body !== null)
        writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    stub("echo STUB-LINE");
    expect(out()).toBe("STUB-LINE\n");
    for (const body of ["exit 1", "echo STUB-LINE; exit 1", "true", null]) {
      stub(body);
      const o = out();
      expect(o).toContain("Telegram");
      expect(o).not.toContain("STUB-LINE");
    }
  });

  test("writes only under the temp HOME", () => {
    const home = setup();
    const outside = tmpDir("to-");
    writeFileSync(join(outside, "sentinel"), "x");
    const before = snapshot(outside);
    run("install.sh", home);
    run("uninstall.sh", home);
    expect(snapshot(outside)).toEqual(before);
  });

  test.each(["/", "//", "/.", "", "/nonexistent-dir-xyz"])(
    "HOME guard refuses %p before any write",
    (h) => {
      for (const s of ["install.sh", "uninstall.sh"]) {
        const r = run(s, h);
        expect(r.code).toBe(1);
        expect(r.err).toContain("refusing");
      }
    },
  );

  test("HOME guard refuses a regular file", () => {
    const f = join(tmpDir("tf-"), "file");
    writeFileSync(f, "");
    expect(run("install.sh", f).err).toContain("refusing");
  });
});

const OFFICIAL = `alias ctg='claude --settings '"'"'{"enabledPlugins":{"telegram@claude-plugins-official":true}}'"'"' --channels plugin:telegram@claude-plugins-official'`;
const BASHRC = `# top\nexport A=1\n${OFFICIAL}\nalias ll='ls -l'\n`;
const NEW = `alias ctg='${repo}/bin/ctg' # telegram-router`;
const unitPath = ".config/systemd/user/telegram-router.service";
function swSetup(o: { router?: boolean; env?: boolean; bashrc?: string } = {}) {
  const home = setup();
  const st = join(home, ".claude/channels/telegram");
  mkdirSync(st, { recursive: true });
  if (o.router !== false) writeFileSync(join(st, "router.json"), "{}");
  if (o.env !== false) writeFileSync(join(st, ".env"), "TOKEN=x\n");
  writeFileSync(join(home, ".bashrc"), o.bashrc ?? BASHRC);
  return home;
}

describe("unit, switch.sh, rollback.sh", () => {
  test("install renders the unit once, reloads, never enables; twice = no change", () => {
    const home = swSetup();
    expect(run("install.sh", home).code).toBe(0);
    const u = rd(home, unitPath);
    expect(u).toContain(`ExecStart=${repo}/bin/telegram-router run`);
    expect(u).not.toContain("@REPO@");
    expect(u).not.toContain("TELEGRAM_ROUTER_STATE_DIR");
    expect(sysCalls(home)).toEqual(["--user daemon-reload"]);
    const mid = snapshot(home);
    expect(run("install.sh", home).out).toContain("nothing to do");
    expect(snapshot(home)).toEqual(mid);
    expect(backups(home)).toHaveLength(1);
    expect(sysCalls(home)).toEqual(["--user daemon-reload"]);
  });

  test("a different existing unit is backed up and restored by uninstall", () => {
    const home = swSetup();
    mkdirSync(dirname(join(home, unitPath)), { recursive: true });
    writeFileSync(join(home, unitPath), "[Unit]\nOld=1\n");
    run("install.sh", home);
    const b = join(bkRoot(home), backups(home)[0] as string, unitPath);
    expect(readFileSync(b, "utf8")).toBe("[Unit]\nOld=1\n");
    run("uninstall.sh", home);
    expect(rd(home, unitPath)).toBe("[Unit]\nOld=1\n");
  });

  test.each([
    ["router.json", { router: false }],
    [".env", { env: false }],
    ["alias line", { bashrc: "export A=1\n" }],
  ])("switch refuses without %s and changes nothing", (_n, o) => {
    const home = swSetup(o);
    run("install.sh", home);
    const before = snapshot(home);
    const calls = sysCalls(home).length;
    const r = run("switch.sh", home);
    expect(r.code).toBe(1);
    expect(snapshot(home)).toEqual(before);
    expect(sysCalls(home)).toHaveLength(calls);
  });

  test("switch enables and swaps the alias; twice = no change; rollback restores byte for byte", () => {
    const home = swSetup();
    run("install.sh", home);
    expect(run("switch.sh", home).code).toBe(0);
    expect(sysCalls(home)).toContain("--user enable --now telegram-router");
    const rc = rd(home, ".bashrc");
    expect(rc).toBe(
      `# top\nexport A=1\n# ${OFFICIAL} # telegram-router: official\n${NEW}\nalias ll='ls -l'\n`,
    );
    const man = backups(home).map((b) =>
      readFileSync(join(bkRoot(home), b, "manifest.txt"), "utf8"),
    );
    expect(man.join()).toContain("changed .bashrc");
    expect(man.join()).toContain("bashrc switched");
    expect(
      backups(home).some((b) => {
        const f = join(bkRoot(home), b, ".bashrc");
        return existsSync(f) && readFileSync(f, "utf8") === BASHRC;
      }),
    ).toBe(true);
    const mid = snapshot(home);
    expect(run("switch.sh", home).code).toBe(0);
    expect(snapshot(home)).toEqual(mid);

    const r = run("rollback.sh", home);
    expect(r.code).toBe(0);
    expect(r.out).toContain("source ~/.bashrc");
    expect(sysCalls(home)).toContain("--user disable --now telegram-router");
    expect(rd(home, ".bashrc")).toBe(BASHRC);
    expect(run("rollback.sh", home).code).toBe(0);
    expect(rd(home, ".bashrc")).toBe(BASHRC);
  });

  test("uninstall after switch removes the unit, disables it, restores the alias, keeps the rest", () => {
    const home = swSetup();
    run("install.sh", home);
    run("switch.sh", home);
    const u = run("uninstall.sh", home);
    expect(u.code).toBe(0);
    expect(existsSync(join(home, unitPath))).toBe(false);
    expect(sysCalls(home)).toContain("--user disable --now telegram-router");
    expect(rd(home, ".bashrc")).toBe(BASHRC);
  });

  const repoCopy = (name: string) => {
    const root = join(tmpDir("rp-"), name);
    cpSync(here, join(root, "packaging"), { recursive: true });
    return join(root, "packaging");
  };
  const rcOf = (home: string) => rd(home, ".bashrc");

  test.each([
    ["systemctl --user unavailable", { FAKE_FAIL: "show-environment" }],
  ])("switch refuses when %s", (_n, extra) => {
    const home = swSetup();
    run("install.sh", home);
    const before = snapshot(home);
    expect(run("switch.sh", home, extra).code).toBe(1);
    expect(snapshot(home)).toEqual(before);
  });

  test("switch refuses without the unit, with a foreign unit, with a read-only .bashrc", () => {
    const home = swSetup();
    let r = run("switch.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain("install.sh first");
    run("install.sh", home);
    const unit = join(home, unitPath);
    const good = readFileSync(unit, "utf8");
    writeFileSync(unit, good.replace(repo, "/elsewhere"));
    r = run("switch.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not start");
    writeFileSync(unit, good);
    chmodSync(join(home, ".bashrc"), 0o444);
    r = run("switch.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not writable");
    expect(rcOf(home)).toBe(BASHRC);
  });

  test("a repo path with a quote: switch refuses, install refuses", () => {
    const home = swSetup();
    const pk = repoCopy("re'po");
    const r = run(join(pk, "install.sh"), home);
    expect(r.code).toBe(1);
    expect(existsSync(join(home, unitPath))).toBe(false);
    mkdirSync(dirname(join(home, unitPath)), { recursive: true });
    writeFileSync(
      join(home, unitPath),
      `[Service]\nExecStart=${dirname(pk)}/bin/telegram-router run\n`,
    );
    const s = run(join(pk, "switch.sh"), home);
    expect(s.code).toBe(1);
    expect(s.err).toContain("single quote");
    expect(rcOf(home)).toBe(BASHRC);
  });

  test.each(["a b", "a%b"])(
    "install refuses repo path %p before writing",
    (n) => {
      const home = swSetup();
      const before = snapshot(home);
      const r = run(join(repoCopy(n), "install.sh"), home);
      expect(r.code).toBe(1);
      expect(r.err).toContain("unsafe");
      expect(snapshot(home)).toEqual(before);
    },
  );

  test("install refuses a directory at the unit path, before any link", () => {
    const home = swSetup();
    mkdirSync(join(home, unitPath), { recursive: true });
    const r = run("install.sh", home);
    expect(r.code).toBe(1);
    expect(existsSync(join(home, ".local/bin/telegram-router"))).toBe(false);
  });

  test.each([
    [
      "two active lines (official, then another)",
      `${OFFICIAL}\nalias ctg='other'\n`,
    ],
    ["two official lines", `${OFFICIAL}\n${OFFICIAL}\n`],
    ["a non-official line only", "alias ctg='other'\n"],
    ["chained official line", `${OFFICIAL}; echo hi\n`],
  ])("switch refuses %s and changes nothing", (_n, bashrc) => {
    const home = swSetup({ bashrc });
    run("install.sh", home);
    const before = snapshot(home);
    const calls = sysCalls(home).length;
    const r = run("switch.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain("alias ctg=");
    expect(snapshot(home)).toEqual(before);
    expect(sysCalls(home)).toHaveLength(calls);
  });

  test("a failed enable puts .bashrc back and exits 1", () => {
    const home = swSetup();
    run("install.sh", home);
    const r = run("switch.sh", home, { FAKE_FAIL: "enable" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("could not enable");
    expect(rcOf(home)).toBe(BASHRC);
  });

  test("a failed disable leaves .bashrc restored, says how to fix, exits 1; a rerun succeeds", () => {
    const home = swSetup();
    run("install.sh", home);
    run("switch.sh", home);
    const r = run("rollback.sh", home, { FAKE_FAIL: "disable" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("systemctl --user disable --now telegram-router");
    expect(rcOf(home)).toBe(BASHRC);
    const n = backups(home).length;
    expect(run("rollback.sh", home).code).toBe(0);
    expect(backups(home)).toHaveLength(n); // bashrc_switched guard: no new backup
    expect(sysCalls(home).filter((c) => c.includes("disable"))).toHaveLength(2);
  });

  test("rollback and uninstall work from another checkout (the repo moved)", () => {
    for (const script of ["rollback.sh", "uninstall.sh"]) {
      const home = swSetup();
      run("install.sh", home);
      run("switch.sh", home);
      const r = run(join(repoCopy("moved"), script), home);
      expect(r.code).toBe(0);
      expect(rcOf(home)).toBe(BASHRC);
    }
  });

  test.each([
    ["no trailing newline, official in the middle", BASHRC.trimEnd()],
    ["official is the last line, no newline", `export A=1\n${OFFICIAL}`],
  ])("byte-identical restore with %s", (_n, bashrc) => {
    const home = swSetup({ bashrc });
    run("install.sh", home);
    expect(run("switch.sh", home).code).toBe(0);
    expect(rcOf(home)).not.toBe(bashrc);
    expect(rcOf(home)).toContain(NEW);
    expect(run("rollback.sh", home).code).toBe(0);
    expect(rcOf(home)).toBe(bashrc);
  });

  test("uninstall leaves a foreign unit alone; our unit from an old path is removed, not restored; reload follows", () => {
    const home = swSetup();
    mkdirSync(dirname(join(home, unitPath)), { recursive: true });
    const foreign = "[Service]\nExecStart=/usr/bin/other run\n";
    writeFileSync(join(home, unitPath), foreign);
    // install backs it up and replaces it; put it back to model a foreign unit appearing later
    run("install.sh", home);
    writeFileSync(join(home, unitPath), foreign);
    const calls = sysCalls(home).length;
    run("uninstall.sh", home);
    expect(rd(home, unitPath)).toBe(foreign);
    expect(sysCalls(home)).toHaveLength(calls);

    const h2 = swSetup();
    run("install.sh", h2);
    writeFileSync(
      join(h2, unitPath),
      "[Service]\nExecStart=/old/bin/telegram-router run\n",
    );
    run("install.sh", h2); // backs up the old-path unit of ours
    run("uninstall.sh", h2);
    expect(existsSync(join(h2, unitPath))).toBe(false);
    expect(
      sysCalls(h2).filter((c) => c.includes("daemon-reload")),
    ).toHaveLength(3);
  });

  test("scripts write only under the temp HOME (sibling dir and repo tree untouched)", () => {
    const home = swSetup();
    const sib = tmpDir("sib-");
    writeFileSync(join(sib, "f"), "x");
    const sibBefore = snapshot(sib);
    const git = () =>
      Bun.spawnSync(["git", "status", "--porcelain"], {
        cwd: repo,
      }).stdout.toString();
    const gitBefore = git();
    for (const s of ["install", "switch", "rollback", "uninstall"])
      expect(
        Bun.spawnSync(["bash", "-n", join(here, `${s}.sh`)]).exitCode,
      ).toBe(0);
    for (const s of ["install", "switch", "rollback", "uninstall"])
      run(`${s}.sh`, home);
    expect(snapshot(sib)).toEqual(sibBefore);
    expect(git()).toBe(gitBefore);
    expect(existsSync(join(home, "..", ".config"))).toBe(false);
  });
});

describe("tray and launcher entries", () => {
  const stage = ".local/share/telegram-router";
  const auto = ".config/autostart/telegram-router-tray.desktop";
  const grid = ".local/share/applications/telegram-router.desktop";
  const desk = "Desktop/telegram-router.desktop";
  const rawCalls = (home: string) => {
    const f = join(fakeBin(home), "calls.log");
    return existsSync(f) ? readFileSync(f, "utf8") : "";
  };
  // the backups dir legitimately grows; everything else must match
  const snap = (home: string) => {
    const s = snapshot(home);
    for (const k of Object.keys(s))
      if (k.startsWith(".claude/backups")) delete s[k];
    return s;
  };
  const withDesktop = (o = {}) => {
    const home = swSetup(o);
    mkdirSync(join(home, "Desktop"));
    return home;
  };

  test("install stages both entries with the repo path; twice = no change; nothing active yet", () => {
    const home = withDesktop();
    run("install.sh", home);
    expect(rd(home, `${stage}/telegram-router-tray.desktop`)).toContain(
      `Exec=/usr/bin/python3 ${repo}/packaging/tray.py\n`,
    );
    expect(rd(home, `${stage}/telegram-router.desktop`)).toContain(
      `Icon=${repo}/packaging/icons/telegram-router.svg`,
    );
    expect(rd(home, `${stage}/telegram-router.desktop`)).not.toContain(
      "@REPO@",
    );
    for (const p of [auto, grid, desk])
      expect(existsSync(join(home, p))).toBe(false);
    const mid = snapshot(home);
    expect(run("install.sh", home).out).toContain("nothing to do");
    expect(snapshot(home)).toEqual(mid);
  });

  test("switch activates three copies (desktop one executable and trusted); twice = no change; rollback is byte-identical", () => {
    const home = withDesktop();
    run("install.sh", home);
    const before = snap(home);
    const r = run("switch.sh", home, { DISPLAY: ":0" });
    expect(r.code).toBe(0);
    for (const p of [auto, grid, desk])
      expect(rd(home, p)).toBe(rd(home, `${stage}/${p.split("/").pop()}`));
    expect(lstatSync(join(home, desk)).mode & 0o111).not.toBe(0);
    expect(lstatSync(join(home, grid)).mode & 0o111).toBe(0);
    const calls = rawCalls(home);
    expect(calls).toContain(
      `gio set ${join(home, desk)} metadata::trusted true`,
    );
    expect(calls).toContain(
      `setsid -f /usr/bin/python3 ${repo}/packaging/tray.py`,
    );
    const mid = snapshot(home);
    run("switch.sh", home, { DISPLAY: ":0" });
    expect(snapshot(home)).toEqual(mid);

    expect(run("rollback.sh", home).code).toBe(0);
    expect(rawCalls(home)).toContain(
      "gdbus call --session --dest local.telegram_router.Tray --object-path /local/telegram_router/Tray --method org.gtk.Actions.Activate quit [] {}",
    );
    expect(snap(home)).toEqual(before);
    expect(run("rollback.sh", home).code).toBe(0);
    expect(snap(home)).toEqual(before);
  });

  test("uninstall after switch removes copies and staging; the rest is as before install", () => {
    const home = withDesktop();
    const before = snap(home);
    run("install.sh", home);
    run("switch.sh", home);
    expect(run("uninstall.sh", home).code).toBe(0);
    for (const p of [auto, grid, desk])
      expect(existsSync(join(home, p))).toBe(false);
    expect(existsSync(join(home, stage))).toBe(false);
    const after = snap(home);
    // install/switch leave only empty dirs and the unit dir behind, as before this feature
    for (const k of Object.keys(before)) expect(after[k]).toEqual(before[k]);
    for (const k of Object.keys(after))
      if (!(k in before))
        expect(
          after[k] === "dir" ||
            k.includes("systemd") ||
            k.includes(".local/bin"),
        ).toBe(true);
  });

  test("a pre-existing file at the autostart path is backed up and restored", () => {
    const home = withDesktop();
    mkdirSync(dirname(join(home, auto)), { recursive: true });
    writeFileSync(join(home, auto), "[Desktop Entry]\nName=Mine\n");
    run("install.sh", home);
    run("switch.sh", home);
    expect(rd(home, auto)).toContain("packaging/tray.py");
    expect(
      backups(home).some((b) => existsSync(join(bkRoot(home), b, auto))),
    ).toBe(true);
    run("uninstall.sh", home);
    expect(rd(home, auto)).toBe("[Desktop Entry]\nName=Mine\n");
  });

  test("moved repo / changed template: our old copies are never backed up nor restored", () => {
    const home = withDesktop();
    run("install.sh", home);
    run("switch.sh", home);
    for (const f of [
      "telegram-router-tray.desktop",
      "telegram-router.desktop",
    ]) {
      const old = rd(home, `${stage}/${f}`);
      writeFileSync(join(home, stage, f), old.replace(repo, "/old/checkout"));
    }
    for (const p of [auto, grid, desk])
      writeFileSync(join(home, p), rd(home, p).replace(repo, "/old/checkout"));
    run("install.sh", home);
    run("switch.sh", home);
    expect(rd(home, auto)).toContain(`${repo}/packaging/tray.py`);
    for (const b of backups(home))
      for (const p of [auto, grid, desk, `${stage}/telegram-router.desktop`])
        expect(existsSync(join(bkRoot(home), b, p))).toBe(false);
    expect(run("rollback.sh", home).code).toBe(0);
    for (const p of [auto, grid, desk])
      expect(existsSync(join(home, p))).toBe(false);
  });

  test("switch warns (does not fail) when the tray bindings are missing", () => {
    const home = withDesktop();
    run("install.sh", home);
    const r = run("switch.sh", home, { TRAY_PY: "/bin/false" });
    expect(r.code).toBe(0);
    expect(r.err).toContain("tray non disponibile");
  });

  test("no desktop directory: skipped with a note, switch succeeds; no display: tray not started", () => {
    const home = swSetup();
    run("install.sh", home);
    const r = run("switch.sh", home);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no desktop directory");
    expect(existsSync(join(home, desk))).toBe(false);
    expect(existsSync(join(home, auto))).toBe(true);
    expect(rawCalls(home)).not.toContain("setsid");
    expect(rawCalls(home)).not.toContain("gio set");
  });

  const FOREIGN = "[Desktop Entry]\nName=Mine\n# see /packaging/tray.py\n";
  const putFile = (home: string, rel: string, c: string, mode = 0o644) => {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    writeFileSync(join(home, rel), c);
    chmodSync(join(home, rel), mode);
  };

  test.each([auto, grid, desk])(
    "a foreign file at %s (even one mentioning tray.py) is backed up by switch and restored by rollback",
    (p) => {
      const home = withDesktop();
      putFile(home, p, FOREIGN);
      run("install.sh", home);
      expect(run("switch.sh", home).code).toBe(0);
      expect(rd(home, p)).not.toBe(FOREIGN);
      expect(
        backups(home).some((b) => existsSync(join(bkRoot(home), b, p))),
      ).toBe(true);
      expect(run("rollback.sh", home).code).toBe(0);
      expect(rd(home, p)).toBe(FOREIGN);
    },
  );

  test("rollback and uninstall leave a foreign file alone", () => {
    const home = withDesktop();
    run("install.sh", home);
    run("switch.sh", home);
    rmSync(join(home, auto));
    putFile(home, auto, FOREIGN);
    expect(run("rollback.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(rd(home, auto)).toBe(FOREIGN);
  });

  test("an unreadable foreign file is not overwritten; the switch still succeeds and says NOT installed", () => {
    const home = withDesktop();
    putFile(home, auto, FOREIGN, 0o000);
    run("install.sh", home);
    const r = run("switch.sh", home);
    expect(r.code).toBe(0);
    expect(r.err).toContain("NOT installed");
    chmodSync(join(home, auto), 0o644);
    expect(rd(home, auto)).toBe(FOREIGN);
  });

  test("a directory at the autostart path: refused, no stray temp file", () => {
    const home = withDesktop();
    mkdirSync(join(home, auto), { recursive: true });
    run("install.sh", home);
    const r = run("switch.sh", home);
    expect(r.code).toBe(0);
    expect(r.err).toContain("NOT installed");
    expect(readdirSync(dirname(join(home, auto)))).toEqual([
      "telegram-router-tray.desktop",
    ]);
    expect(readdirSync(join(home, auto))).toEqual([]);
  });

  test.each(["$HOME/", "$HOME", "$HOME/../D", "/tmp"])(
    "desktop dir %s: launcher skipped, switch succeeds",
    (d) => {
      const home = swSetup();
      run("install.sh", home);
      const bin = fakeBin(home);
      writeFileSync(
        join(bin, "xdg-user-dir"),
        `#!/bin/sh\necho "${d.replace("$HOME", home)}"\n`,
      );
      const r = run("switch.sh", home);
      expect(r.code).toBe(0);
      expect(r.out).toContain("no desktop directory");
      expect(existsSync(join(home, "telegram-router.desktop"))).toBe(false);
    },
  );

  test("XDG_DATA_HOME escaping $HOME falls back to the default", () => {
    const home = swSetup();
    const r = run("install.sh", home, { XDG_DATA_HOME: `${home}/../esc` });
    expect(r.code).toBe(0);
    expect(existsSync(join(home, stage, "telegram-router.desktop"))).toBe(true);
    expect(existsSync(join(home, "../esc"))).toBe(false);
  });

  test("rollback exits non-zero and names the file when a copy cannot be removed", () => {
    const home = withDesktop();
    run("install.sh", home);
    run("switch.sh", home);
    const dir = dirname(join(home, auto));
    chmodSync(dir, 0o555);
    const r = run("rollback.sh", home);
    chmodSync(dir, 0o755);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(auto);
    expect(run("rollback.sh", home).code).toBe(0);
  });

  test("staged files are 0644; a second switch repairs a non-executable desktop copy", () => {
    const home = withDesktop();
    run("install.sh", home);
    expect(
      lstatSync(join(home, stage, "telegram-router.desktop")).mode & 0o777,
    ).toBe(0o644);
    run("switch.sh", home);
    chmodSync(join(home, desk), 0o644);
    run("switch.sh", home);
    expect(lstatSync(join(home, desk)).mode & 0o111).not.toBe(0);
  });

  test("a user file at the staging path is backed up by install and restored by uninstall", () => {
    const home = withDesktop();
    putFile(home, `${stage}/telegram-router.desktop`, FOREIGN);
    run("install.sh", home);
    expect(rd(home, `${stage}/telegram-router.desktop`)).toContain("Exec=");
    run("uninstall.sh", home);
    expect(rd(home, `${stage}/telegram-router.desktop`)).toBe(FOREIGN);
  });
});

describe("SubagentStart / SubagentStop hooks (R-93)", () => {
  const ev = (home: string) =>
    JSON.parse(rd(home, ".claude/settings.json")).hooks;
  const ours = (home: string) => [
    { hooks: [{ type: "command", command: hookLink(home) }] },
  ];

  test("installed once, idempotent, uninstall restores settings byte for byte", () => {
    const home = setup();
    const before = rd(home, ".claude/settings.json");
    expect(run("install.sh", home).code).toBe(0);
    expect(ev(home).SubagentStart).toEqual(ours(home));
    expect(ev(home).SubagentStop).toEqual(ours(home));
    expect(run("install.sh", home).out).toContain("nothing to do");
    expect(ev(home).SubagentStart).toHaveLength(1);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(rd(home, ".claude/settings.json")).not.toContain("Subagent");
    expect(rd(home, ".claude/settings.json")).not.toContain("UserPromptSubmit");
    expect(before.includes("Subagent")).toBe(false);
  });

  test("an install from before this feature gets them added; uninstall removes only what it added", () => {
    const home = setup();
    const cmd = hookLink(home);
    const settings = `${JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd }] }],
          SubagentStart: [{ hooks: [{ type: "command", command: "other" }] }],
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(home, ".claude/settings.json"), settings);
    run("install.sh", home);
    const [bk] = backups(home);
    expect(
      readFileSync(
        join(bkRoot(home), bk as string, ".claude/settings.json"),
        "utf8",
      ),
    ).toBe(settings);
    expect(
      readFileSync(join(bkRoot(home), bk as string, "manifest.txt"), "utf8"),
    ).toContain("changed .claude/settings.json");
    const h = ev(home);
    expect(h.SubagentStart).toHaveLength(2);
    expect(h.SubagentStop).toEqual(ours(home));
    run("uninstall.sh", home);
    const after = ev(home);
    expect(after.SubagentStart).toEqual([
      { hooks: [{ type: "command", command: "other" }] },
    ]);
    expect(after.SubagentStop).toBeUndefined();
  });

  test("an install that already has the Subagent pair gets PreToolUse and PermissionRequest; uninstall leaves no empty hooks", () => {
    const home = setup();
    const e = [{ hooks: [{ type: "command", command: hookLink(home) }] }];
    const settings = `${JSON.stringify({ hooks: { SubagentStart: e, SubagentStop: e } }, null, 2)}\n`;
    writeFileSync(join(home, ".claude/settings.json"), settings);
    expect(run("install.sh", home).out).toContain(
      "PreToolUse/PermissionRequest(AskUserQuestion)",
    );
    expect(ev(home).PreToolUse).toEqual([
      { matcher: "AskUserQuestion", ...e[0] },
    ]);
    expect(ev(home).PermissionRequest).toEqual([
      {
        matcher: "AskUserQuestion",
        hooks: [{ ...e[0].hooks[0], timeout: 86400 }],
      },
    ]);
    expect(ev(home).SubagentStart).toHaveLength(1);
    run("uninstall.sh", home);
    const after = JSON.parse(rd(home, ".claude/settings.json"));
    expect(after.hooks.PreToolUse).toBeUndefined();
    expect(after.hooks.PermissionRequest).toBeUndefined();
    expect(after.hooks.SubagentStart).toBeUndefined();
  });

  test("an install from before PermissionRequest gets it on re-run; a stale timeout is corrected; uninstall keeps other hooks of a shared entry", () => {
    const home = setup();
    const mine = { type: "command", command: hookLink(home) };
    const other = { type: "command", command: "other" };
    const e = [{ hooks: [mine] }];
    const settings = `${JSON.stringify(
      {
        hooks: {
          SubagentStart: e,
          SubagentStop: e,
          PreToolUse: [{ matcher: "AskUserQuestion", hooks: [mine] }],
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(home, ".claude/settings.json"), settings);
    run("install.sh", home);
    expect(ev(home).PermissionRequest).toEqual([
      {
        matcher: "AskUserQuestion",
        hooks: [{ ...mine, timeout: 86400 }],
      },
    ]);
    const h = JSON.parse(rd(home, ".claude/settings.json"));
    h.hooks.PermissionRequest = [
      { matcher: "AskUserQuestion", hooks: [other, { ...mine, timeout: 60 }] },
    ];
    writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(h));
    run("install.sh", home);
    expect(ev(home).PermissionRequest).toEqual([
      {
        matcher: "AskUserQuestion",
        hooks: [other, { ...mine, timeout: 86400 }],
      },
    ]);
    run("uninstall.sh", home);
    expect(ev(home).PermissionRequest).toEqual([
      { matcher: "AskUserQuestion", hooks: [other] },
    ]);
  });

  const mirror = (home: string) => ({
    type: "command",
    command: hookLink(home),
    timeout: 15,
    async: true,
  });

  test("fresh {} settings get the Stop and PostToolUse mirror hooks; second install is a no-op; uninstall removes them", () => {
    const home = setup({ settings: "{}", hook: false });
    expect(run("install.sh", home).code).toBe(0);
    for (const k of ["Stop", "PostToolUse"])
      expect(ev(home)[k]).toEqual([{ hooks: [mirror(home)] }]);
    expect(run("install.sh", home).out).toContain("nothing to do");
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(rd(home, ".claude/settings.json")).not.toContain("telegram-mirror");
  });

  test("hand-added mirror hooks: not duplicated; with the hook file gone uninstall removes ours and keeps the other", () => {
    const other = { type: "command", command: "other" };
    const home = setup({ settings: "{}", hook: false });
    const shared = [{ hooks: [other, mirror(home)] }];
    writeFileSync(
      join(home, ".claude/settings.json"),
      JSON.stringify({ hooks: { Stop: shared, PostToolUse: shared } }),
    );
    expect(run("install.sh", home).code).toBe(0);
    expect(ev(home).Stop).toEqual(shared);
    expect(ev(home).PostToolUse).toEqual(shared);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(ev(home).Stop).toEqual([{ hooks: [other] }]);
    expect(ev(home).PostToolUse).toEqual([{ hooks: [other] }]);
  });

  const userHooks = (home: string) => {
    const e = [{ hooks: [mirror(home)] }];
    return { Stop: e, PostToolUse: e };
  };
  const writeHooks = (home: string, hooks: unknown) =>
    writeFileSync(
      join(home, ".claude/settings.json"),
      JSON.stringify({ hooks }),
    );
  const putHook = (home: string) => {
    mkdirSync(join(home, ".claude/hooks"), { recursive: true });
    writeFileSync(hookLink(home), OLD_HOOK, { mode: 0o755 });
  };

  test("a second cycle keeps the user's own hooks; a second uninstall too", () => {
    const home = setup({ settings: "{}", hook: false });
    expect(run("install.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    putHook(home);
    writeHooks(home, userHooks(home));
    expect(run("install.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(ev(home).Stop).toEqual(userHooks(home).Stop);
    expect(ev(home).PostToolUse).toEqual(userHooks(home).PostToolUse);
    expect(rd(home, ".claude/hooks/telegram-mirror.py")).toBe(OLD_HOOK);
  });

  test("restored original hook: entries install added are removed, hand-written ones stay", () => {
    const home = setup({ settings: "{}" });
    writeHooks(home, { Stop: userHooks(home).Stop });
    expect(run("install.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(ev(home).Stop).toEqual(userHooks(home).Stop);
    expect(ev(home).PostToolUse).toBeUndefined();
  });

  test.each([true, false])(
    "manifest without mirror= (older install), original hook %p",
    (hook) => {
      const home = setup({ settings: "{}", hook });
      writeHooks(home, userHooks(home));
      expect(run("install.sh", home).code).toBe(0);
      const manifest = join(
        bkRoot(home),
        backups(home)[0] as string,
        "manifest.txt",
      );
      expect(readFileSync(manifest, "utf8")).toContain("settings-agents");
      expect(readFileSync(manifest, "utf8")).not.toContain("mirror=");
      expect(run("uninstall.sh", home).code).toBe(0);
      expect(ev(home)?.Stop).toEqual(hook ? userHooks(home).Stop : undefined);
    },
  );

  test("a symlinked original hook is linked back and the user's entries stay", () => {
    const home = setup({ settings: "{}", hook: false });
    writeFileSync(join(home, "mine.py"), OLD_HOOK, { mode: 0o755 });
    mkdirSync(join(home, ".claude/hooks"), { recursive: true });
    symlinkSync(join(home, "mine.py"), hookLink(home));
    writeHooks(home, userHooks(home));
    expect(run("install.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(readlinkSync(hookLink(home))).toBe(join(home, "mine.py"));
    expect(ev(home).Stop).toEqual(userHooks(home).Stop);
  });

  test("a replaced link to another checkout of ours is not linked back", () => {
    const home = setup({ settings: "{}", hook: false });
    const old = join(home, "old");
    for (const f of [
      "hooks/telegram-mirror.py",
      "packaging/settings_edit.py",
    ]) {
      mkdirSync(dirname(join(old, f)), { recursive: true });
      writeFileSync(join(old, f), "x");
    }
    mkdirSync(join(home, ".claude/hooks"), { recursive: true });
    symlinkSync(join(old, "hooks/telegram-mirror.py"), hookLink(home));
    expect(run("install.sh", home).code).toBe(0);
    expect(run("uninstall.sh", home).code).toBe(0);
    expect(existsSync(hookLink(home))).toBe(false);
  });

  test("a non-list Stop is refused, nothing changed", () => {
    const home = setup({ settings: '{"hooks": {"Stop": {}}}' });
    const before = snapshot(home);
    const r = run("install.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain('"hooks.Stop" is not a list');
    expect(snapshot(home)).toEqual(before);
  });

  test("a non-list PermissionRequest is left alone by install and uninstall", () => {
    const home = setup({
      settings: '{"hooks": {"PermissionRequest": {"x": 1}}}',
    });
    expect(run("install.sh", home).code).toBe(0);
    expect(ev(home).PermissionRequest).toEqual({ x: 1 });
    run("uninstall.sh", home);
    expect(ev(home).PermissionRequest).toEqual({ x: 1 });
  });

  test("a non-list SubagentStop fails the preflight with HOME untouched", () => {
    const home = setup({ settings: '{"hooks": {"SubagentStop": {}}}' });
    const before = snapshot(home);
    const r = run("install.sh", home);
    expect(r.code).toBe(1);
    expect(r.err).toContain("hooks.SubagentStop");
    expect(snapshot(home)).toEqual(before);
  });
});
