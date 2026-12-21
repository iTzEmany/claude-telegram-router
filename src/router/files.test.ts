import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { createFiles } from "./files.ts";
import * as logMod from "./log.ts";
import { createPacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";
import { readCapped, readSendable, SendRefusal } from "./sendable.ts";

const HOME = process.env.HOME;
afterEach(() => {
  process.env.HOME = HOME;
});

// refusals are HTML notices «⚠️ <b>/file</b>: text»; most tests compare the text
const unwrap = (x: string) => x.replace("⚠️ <b>/file</b>: ", "");

function setup(fileRoots: string[] = []) {
  const home = tmpDir("fh-");
  process.env.HOME = home;
  const proj = join(home, "proj");
  mkdirSync(proj);
  const calls: { m: string; a: unknown[] }[] = [];
  const rec =
    (m: string) =>
    (...a: unknown[]) => {
      calls.push({ m, a });
      return Promise.resolve({ message_id: 1 });
    };
  const files = createFiles({
    api: { sendMessage: rec("msg"), sendDocument: rec("doc") } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(home, "state"),
    fileRoots,
    cwdOf: () => realpathSync(proj),
  });
  const session = { threadId: 5, projectDir: proj, claudePid: 1 } as Session;
  const texts = () =>
    calls.filter((c) => c.m === "msg").map((c) => unwrap(c.a[1] as string));
  const docs = () => calls.filter((c) => c.m === "doc");
  return { home, proj, files, session, texts, docs, calls };
}

test("sends a file with a relative caption, silent, in the topic", async () => {
  const t = setup();
  mkdirSync(join(t.proj, "docs"));
  writeFileSync(join(t.proj, "docs/x.md"), "hello");
  await t.files.send({ session: t.session }, "docs/x.md");
  const o = t.docs()[0]?.a[2] as Record<string, unknown>;
  expect(o.caption).toBe("docs/x.md · 1 KB");
  expect(o.disable_notification).toBe(true);
  expect(o.message_thread_id).toBe(5);
});

test("refusals: traversal, symlink out, secrets, missing", async () => {
  const t = setup();
  const out = tmpDir("out-");
  writeFileSync(join(out, "a.txt"), "x");
  symlinkSync(out, join(t.proj, "lnk"));
  symlinkSync(join(out, "a.txt"), join(t.proj, "l.txt"));
  for (const n of [
    ".env",
    ".env.local",
    "id_ed25519",
    "x.pem",
    "credentials.json",
    "k.key",
  ])
    writeFileSync(join(t.proj, n), "s");
  mkdirSync(join(t.proj, "sub"));
  writeFileSync(join(t.proj, "sub/.env"), "s");
  const cases: [string, string][] = [
    [
      "../../../../../../../../../../etc/hostname",
      "fuori dalle cartelle consentite",
    ],
    ["lnk/a.txt", "fuori dalle cartelle consentite"],
    ["l.txt", "fuori dalle cartelle consentite"],
    [join(out, "a.txt"), "fuori dalle cartelle consentite"],
    [".env", "file protetto"],
    [".env.local", "file protetto"],
    ["id_ed25519", "file protetto"],
    ["x.pem", "file protetto"],
    ["k.key", "file protetto"],
    ["credentials.json", "file protetto"],
    ["sub/.env", "file protetto"],
    ["nope", "non trovato"],
  ];
  for (const [a, why] of cases) {
    const before = t.texts().length;
    await t.files.send({ session: t.session }, a);
    expect([a, t.texts()[before]]).toEqual([a, why]);
  }
  expect(t.docs()).toHaveLength(0);
});

test("symlink named .env to an innocent file is refused", async () => {
  const t = setup();
  writeFileSync(join(t.proj, "a.txt"), "x");
  symlinkSync(join(t.proj, "a.txt"), join(t.proj, ".env"));
  await t.files.send({ session: t.session }, ".env");
  expect(t.texts()).toEqual(["file protetto"]);
  expect(t.calls[0]?.a[2]).toMatchObject({ parse_mode: "HTML" }); // the notice is HTML
});

test("~/.claude/channels refused even when fileRoots contains ~/.claude", async () => {
  const t = setup();
  const root = join(t.home, ".claude");
  mkdirSync(join(root, "channels/x"), { recursive: true });
  writeFileSync(join(root, "channels/x/a.txt"), "tok");
  writeFileSync(join(root, "ok.txt"), "ok");
  const sent: string[] = [];
  const g = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) => sent.push(unwrap(x)),
      sendDocument: async () => sent.push("DOC"),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    fileRoots: [root],
  });
  await g.send({}, join(root, "channels/x/a.txt"));
  await g.send({}, join(root, "ok.txt"));
  expect(sent).toEqual(["file protetto", "file protetto"]); // all of ~/.claude is private
});

test("30 MB sparse file is sent (cap is the 50 MB upload limit)", async () => {
  const t = setup();
  const fd = openSync(join(t.proj, "mid.bin"), "w");
  ftruncateSync(fd, 30 * 1024 * 1024);
  closeSync(fd);
  await t.files.send({ session: t.session }, "mid.bin");
  expect(t.docs()).toHaveLength(1);
});

test("49 MiB file reads as decimal MB against the 50 MB cap", async () => {
  const t = setup();
  const fd = openSync(join(t.proj, "m.bin"), "w");
  ftruncateSync(fd, 49 * 1024 * 1024);
  closeSync(fd);
  await t.files.send({ session: t.session }, "m.bin");
  expect(t.texts()[0]).toContain("51.4 MB, massimo 50 MB");
});

test("60 MB sparse file refused with its size; nothing sent", async () => {
  const t = setup();
  const p = join(t.proj, "big.bin");
  const fd = openSync(p, "w");
  ftruncateSync(fd, 60 * 1024 * 1024);
  closeSync(fd);
  await t.files.send({ session: t.session }, "big.bin");
  expect(t.texts()[0]).toContain("62.9 MB");
  expect(t.texts()[0]).toContain("massimo 50 MB");
  expect(t.docs()).toHaveLength(0);
});

test("folder with 60 entries lists 50 then the remainder", async () => {
  const t = setup();
  mkdirSync(join(t.proj, "d"));
  for (let i = 0; i < 60; i++)
    writeFileSync(join(t.proj, "d", `f${String(i).padStart(2, "0")}`), "x");
  await t.files.send({ session: t.session }, "d");
  const lines = (t.texts()[0] as string).split("\n");
  expect(lines).toHaveLength(52); // header + 50 + «…»
  expect(lines.at(-1)).toBe("… e altri 10");
});

test("General: relative refused (hint without roots), absolute inside fileRoots sent", async () => {
  const t = setup();
  await t.files.send({}, "a.txt");
  expect(t.texts()[0]).toContain("fileRoots");
  const d = tmpDir("gen-");
  writeFileSync(join(d, "a.pdf"), "x");
  const g = setup([d]);
  await g.files.send({}, "a.pdf");
  expect(g.texts()[0]).toContain("assoluti");
  await g.files.send({}, join(d, "a.pdf"));
  expect(g.docs()).toHaveLength(1);
  expect(
    (g.docs()[0]?.a[2] as Record<string, unknown> | undefined)
      ?.message_thread_id,
  ).toBeUndefined();
  await g.files.send({}, "/etc/hostname");
  expect(g.texts().at(-1)).toBe("fuori dalle cartelle consentite");
});

test("logs carry no path or argument", async () => {
  const t = setup();
  const spy = spyOn(logMod, "log");
  writeFileSync(join(t.proj, "secret-name.txt"), "x");
  await t.files.send({ session: t.session }, "secret-name.txt");
  await t.files.send({ session: t.session }, "../secret-name-nope");
  await t.files.send({ session: t.session }, ".env");
  expect(JSON.stringify(spy.mock.calls)).not.toContain("secret-name");
  expect(JSON.stringify(spy.mock.calls)).not.toContain(t.proj);
  spy.mockRestore();
});

test("deny list is case-insensitive and covers dot-dirs, history and *credentials*", async () => {
  const t = setup();
  mkdirSync(join(t.proj, ".ssh"));
  mkdirSync(join(t.proj, ".config/gh"), { recursive: true });
  mkdirSync(join(t.proj, "dots"));
  const names = [
    ".ENV",
    "ID_RSA",
    "X.PEM",
    "k.KEY",
    "my-credentials.json",
    ".ssh/config",
    ".config/gh/hosts.yml",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".pgpass",
    ".git-credentials",
    ".bash_history",
    ".zsh_history",
  ];
  for (const n of names) writeFileSync(join(t.proj, n), "s");
  for (const d of [".gnupg", ".aws", ".kube", ".docker"]) {
    mkdirSync(join(t.proj, d));
    writeFileSync(join(t.proj, d, "f"), "s");
    names.push(`${d}/f`);
  }
  for (const n of names) await t.files.send({ session: t.session }, n);
  expect(t.docs()).toHaveLength(0);
  expect(t.texts().every((x) => x === "file protetto")).toBe(true);
  expect(t.texts()).toHaveLength(names.length);
  // the listing hides denied names too
  writeFileSync(join(t.proj, "dots/.ENV"), "s");
  writeFileSync(join(t.proj, "dots/ok.txt"), "s");
  await t.files.send({ session: t.session }, "dots");
  expect(t.texts().at(-1)).not.toContain(".ENV");
  expect(t.texts().at(-1)).toContain("ok.txt");
});

test("an innocent-named symlink to .env is refused", async () => {
  const t = setup();
  writeFileSync(join(t.proj, ".env"), "s");
  symlinkSync(join(t.proj, ".env"), join(t.proj, "notes.txt"));
  await t.files.send({ session: t.session }, "notes.txt");
  expect(t.texts()).toEqual(["file protetto"]);
  expect(t.docs()).toHaveLength(0);
});

test("hard link to a file is refused", async () => {
  const t = setup();
  writeFileSync(join(t.proj, "a.txt"), "s");
  linkSync(join(t.proj, "a.txt"), join(t.proj, "b.txt"));
  await t.files.send({ session: t.session }, "b.txt");
  expect(t.texts()).toEqual(["file protetto: collegamento"]);
  expect(t.docs()).toHaveLength(0);
});

test("swap race: a path flipping between a safe file and a symlink out never leaks", async () => {
  const t = setup();
  const out = join(t.home, "out");
  mkdirSync(out);
  writeFileSync(join(out, "leak.txt"), "LEAKED");
  writeFileSync(join(t.proj, "p.txt"), "safe");
  let stop = false;
  const flipper = (async () => {
    while (!stop) {
      symlinkSync(join(out, "leak.txt"), join(t.proj, ".t"));
      renameSync(join(t.proj, ".t"), join(t.proj, "p.txt"));
      writeFileSync(join(t.proj, ".t2"), "safe");
      renameSync(join(t.proj, ".t2"), join(t.proj, "p.txt"));
      await new Promise((r) => setImmediate(r));
    }
  })();
  const end = Date.now() + 3000;
  for (let i = 0; i < 400 && Date.now() < end; i++)
    await t.files.send({ session: t.session }, "p.txt");
  stop = true;
  await flipper;
  for (const d of t.docs()) {
    const f = (d.a[1] as { fileData?: Buffer }).fileData;
    expect(Buffer.from(f as never).toString()).toBe("safe");
  }
});

test("parent directory swapped to a symlink out after the pre-check is refused (fd judged)", async () => {
  const t = setup();
  const out = join(t.home, "out");
  mkdirSync(out);
  writeFileSync(join(out, "f.txt"), "LEAKED");
  mkdirSync(join(t.proj, "d"));
  writeFileSync(join(t.proj, "d", "f.txt"), "safe");
  const real = fs.statSync;
  let swapped = false;
  spyOn(fs, "statSync").mockImplementation(((p: string, o?: never) => {
    const r = real(p, o);
    if (!swapped && String(p).endsWith(join("d", "f.txt"))) {
      swapped = true;
      renameSync(join(t.proj, "d"), join(t.proj, "d.old"));
      symlinkSync(out, join(t.proj, "d"));
    }
    return r;
  }) as never);
  await t.files.send({ session: t.session }, "d/f.txt");
  expect(swapped).toBe(true);
  expect(t.texts()).toEqual(["fuori dalle cartelle consentite"]);
  expect(t.docs()).toHaveLength(0);
});

test("an in-root symlink to an in-root file is sent", async () => {
  const t = setup();
  writeFileSync(join(t.proj, "real.txt"), "hi");
  symlinkSync(join(t.proj, "real.txt"), join(t.proj, "link.txt"));
  await t.files.send({ session: t.session }, "link.txt");
  expect(t.texts()).toEqual([]);
  expect(t.docs()).toHaveLength(1);
});

test("a file owned by another uid is «non leggibile» (accepted policy)", async () => {
  const t = setup();
  writeFileSync(join(t.proj, "a.txt"), "x");
  spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
  await t.files.send({ session: t.session }, "a.txt");
  expect(t.texts()).toEqual(["non leggibile"]);
  expect(t.docs()).toHaveLength(0);
});

test('fileRoots ["/"] works; a sibling folder sharing the project prefix is outside', async () => {
  const t = setup(["/"]);
  writeFileSync(join(t.proj, "ok.txt"), "x");
  await t.files.send({}, join(t.proj, "ok.txt"));
  expect(t.docs()).toHaveLength(1);
  const u = setup();
  const evil = `${u.proj}-evil`;
  mkdirSync(evil);
  writeFileSync(join(evil, "a.txt"), "x");
  await u.files.send({ session: u.session }, join(evil, "a.txt"));
  expect(u.texts()).toEqual(["fuori dalle cartelle consentite"]);
});

test("listing stays under 4096 chars; caption under 1024; unreadable entries do not throw", async () => {
  const t = setup();
  mkdirSync(join(t.proj, "d"));
  const long = "n".repeat(120);
  for (let i = 0; i < 50; i++)
    writeFileSync(join(t.proj, "d", `${long}${i}`), "x");
  await t.files.send({ session: t.session }, "d");
  const text = t.texts()[0] as string;
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(text).toMatch(/… e altri \d+$/);
  const deep = join(t.proj, "x".repeat(200), "y".repeat(200), "z".repeat(200));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "f.txt"), "x");
  await t.files.send(
    { session: t.session },
    relative(t.proj, join(deep, "f.txt")),
  );
  expect(
    ((t.docs()[0]?.a[2] ?? {}) as { caption: string }).caption.length,
  ).toBeLessThanOrEqual(1024);
});

// chmod is a no-op as root: these two depend on the uid, so they are skipped there.
const notRoot = process.getuid?.() !== 0;
test.skipIf(!notRoot)("an unsearchable folder still lists names", async () => {
  const t = setup();
  const d = join(t.proj, "locked");
  mkdirSync(join(d, "sub"), { recursive: true });
  chmodSync(d, 0o600); // readable, not searchable: stat of entries fails
  try {
    await t.files.send({ session: t.session }, "locked");
  } finally {
    chmodSync(d, 0o700);
  }
  expect(t.texts().at(-1)).toContain("sub");
});

test.skipIf(!notRoot)("a mode-000 file says it is not readable", async () => {
  const t = setup();
  const f = join(t.proj, "nope.txt");
  writeFileSync(f, "x");
  chmodSync(f, 0o000);
  try {
    await t.files.send({ session: t.session }, "nope.txt");
  } finally {
    chmodSync(f, 0o600);
  }
  expect(t.texts().at(-1)).toBe("non leggibile");
});

test("a project dir that is not the claude cwd is not a root", async () => {
  const t = setup();
  const out: string[] = [];
  writeFileSync(join(t.proj, "a.txt"), "x");
  const f = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) => out.push(unwrap(x)),
      sendDocument: async () => out.push("DOC"),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    cwdOf: () => "/somewhere/else",
  });
  await f.send({ session: t.session }, "a.txt");
  expect(out.at(-1)).toContain("non è verificata");
});

test("a root that is $HOME refuses dot-components and the private dirs", async () => {
  const t = setup([]);
  const out: string[] = [];
  for (const p of [
    ".claude.json",
    ".claude/history.jsonl",
    ".local/share/keyrings/login.keyring",
    ".password-store/x.gpg",
    ".mozilla/firefox/p/logins.json",
    ".config/google-chrome/Default/Login Data",
    ".random/x",
  ]) {
    mkdirSync(join(t.home, p, ".."), { recursive: true });
    writeFileSync(join(t.home, p), "x");
  }
  mkdirSync(join(t.home, ".github"));
  writeFileSync(join(t.home, ".github/ok.yml"), "x");
  const h = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) => out.push(unwrap(x)),
      sendDocument: async () => out.push("DOC"),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    fileRoots: [t.home],
  });
  for (const p of [
    ".claude.json",
    ".claude/history.jsonl",
    ".local/share/keyrings/login.keyring",
    ".password-store/x.gpg",
    ".mozilla/firefox/p/logins.json",
    ".config/google-chrome/Default/Login Data",
    ".random/x",
  ]) {
    await h.send({}, join(t.home, p));
    expect(out.at(-1)).toBe("file protetto");
  }
  await h.send({}, join(t.home, ".github/ok.yml"));
  expect(out.at(-1)).toBe("DOC");
});

test("a failing send logs only the error code", async () => {
  const t = setup();
  writeFileSync(join(t.proj, "secret-name.txt"), "x");
  const spy = spyOn(logMod, "log");
  const f = createFiles({
    api: {
      sendMessage: async () => ({}),
      sendDocument: async () => {
        throw Object.assign(new Error(`ENOENT ${t.proj}/secret-name.txt`), {
          code: "ENOENT",
        });
      },
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    cwdOf: () => realpathSync(t.proj),
  });
  await f.send({ session: t.session }, "secret-name.txt");
  const j = JSON.stringify(spy.mock.calls);
  expect(j).toContain("files_error");
  expect(j).not.toContain("secret-name");
  spy.mockRestore();
});

test("readSendable: size and router-state errors, vet runs on the open fd", () => {
  const t = setup();
  const big = join(t.proj, "big");
  const fd = openSync(big, "w");
  ftruncateSync(fd, 51 * 1024 * 1024);
  closeSync(fd);
  expect(() => readSendable(big, join(t.home, "state"))).toThrow(/large/);
  expect(() => readSendable(join(t.proj, "missing"), t.home)).toThrow(
    expect.objectContaining({ reason: "not-found" }),
  );
  const state = join(t.home, "state");
  mkdirSync(state);
  writeFileSync(join(state, "state.json"), "{}");
  expect(() => readSendable(join(state, "state.json"), state)).toThrow(/state/);
  let seen = "";
  writeFileSync(join(t.proj, "a"), "x");
  readSendable(join(t.proj, "a"), state, (real) => {
    seen = real;
  });
  expect(seen).toBe(join(realpathSync(t.proj), "a"));
  expect(() =>
    readSendable(join(t.proj, "a"), state, () => {
      throw new Error("no");
    }),
  ).toThrow("no");
});

test("a router state file inside a root is refused as protected", async () => {
  const t = setup();
  const state = join(t.home, "state");
  mkdirSync(state);
  writeFileSync(join(state, "state.json"), "{}");
  const sent: string[] = [];
  const g = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) => sent.push(unwrap(x)),
      sendDocument: async () => sent.push("DOC"),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: state,
    fileRoots: [t.home],
  });
  await g.send({}, join(state, "state.json"));
  expect(sent).toEqual(["file protetto"]);
});

test("names added in the fix round are refused, even under a root named like them", async () => {
  const t = setup();
  const gh = join(t.home, ".config/gh");
  mkdirSync(gh, { recursive: true });
  writeFileSync(join(gh, "hosts.yml"), "x");
  mkdirSync(join(t.proj, ".git"));
  writeFileSync(join(t.proj, ".git/config"), "x");
  for (const n of [
    ".gitconfig",
    "a.p12",
    "a.pfx",
    "db.kdbx",
    "token.json",
    "token-x.json",
  ])
    writeFileSync(join(t.proj, n), "x");
  for (const n of [
    ".git/config",
    ".gitconfig",
    "a.p12",
    "a.pfx",
    "db.kdbx",
    "token.json",
    "token-x.json",
  ]) {
    await t.files.send({ session: t.session }, n);
    expect(t.texts().at(-1)).toBe("file protetto");
  }
  const out: string[] = [];
  const g = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) => out.push(unwrap(x)),
      sendDocument: async () => out.push("DOC"),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    fileRoots: [gh],
  });
  await g.send({}, join(gh, "hosts.yml"));
  expect(out).toEqual(["file protetto"]);
});

test("a folder listing under a $HOME root hides dot-entries except .github", async () => {
  const t = setup();
  mkdirSync(join(t.home, ".ssh"));
  mkdirSync(join(t.home, ".github"));
  mkdirSync(join(t.home, ".cache"));
  writeFileSync(join(t.home, "visible.txt"), "x");
  const out: string[] = [];
  const g = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) => out.push(unwrap(x)),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    fileRoots: [t.home],
  });
  await g.send({}, t.home);
  expect(out[0]).toContain("visible.txt");
  expect(out[0]).toContain(".github");
  expect(out[0]).not.toContain(".cache");
  expect(out[0]).not.toContain(".ssh");
});

test("a folder reached through a symlink out of the root is refused", async () => {
  const t = setup();
  const out = tmpDir("o-");
  symlinkSync(out, join(t.proj, "d"));
  await t.files.send({ session: t.session }, "d");
  expect(t.texts().at(-1)).toContain("fuori");
});

test("readSendable: cap parameter refuses a larger file as large", () => {
  const t = setup();
  writeFileSync(join(t.proj, "f"), "0123456789");
  expect(() =>
    readSendable(join(t.proj, "f"), join(t.home, "state"), undefined, 5),
  ).toThrow(expect.objectContaining({ reason: "large" }));
  expect(
    readSendable(join(t.proj, "f"), join(t.home, "state"), undefined, 10)
      .length,
  ).toBe(10);
});

test("a listing hides HOME_DENY names, not only dot-names", async () => {
  const t = setup([]);
  const cfg = join(t.home, ".config");
  mkdirSync(join(cfg, "google-chrome"), { recursive: true });
  mkdirSync(join(cfg, "ok"), { recursive: true });
  const f = createFiles({
    api: {
      sendMessage: async (_c: number, x: string) =>
        void (t as never as { o: string[] }).o?.push(x),
    } as never,
    queue: createPacedQueue({ perMinute: 1000 }),
    groupChatId: -1,
    stateDir: join(t.home, "state"),
    fileRoots: [cfg],
  });
  const out: string[] = [];
  (t as never as { o: string[] }).o = out;
  await f.send({}, cfg);
  expect(out.at(-1)).toContain("ok");
  expect(out.at(-1)).not.toContain("google-chrome");
});

test("a FIFO inside the root is unreadable and does not hang", async () => {
  const t = setup();
  spawnSync("mkfifo", [join(t.proj, "p")]);
  await t.files.send({ session: t.session }, "p");
  expect(t.texts()).toEqual(["non leggibile"]);
  expect(t.docs()).toHaveLength(0);
});

test("readCapped refuses a file larger than the cap", () => {
  const d = tmpDir("cap-");
  writeFileSync(join(d, "f"), "123456");
  const fd = openSync(join(d, "f"), "r");
  try {
    expect(() => readCapped(fd, 5)).toThrow(SendRefusal);
  } finally {
    closeSync(fd);
  }
});
