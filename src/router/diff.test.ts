import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import {
  CLEAN_TEXT,
  createDiff,
  createDiffer,
  type GitRun,
  NO_REPO_TEXT,
  TOO_LARGE_TEXT,
  TOO_MANY_TEXT,
} from "./diff.ts";

const git = (cwd: string, ...a: string[]) => {
  const r = spawnSync("git", ["-C", cwd, ...a], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  if (r.status !== 0) throw new Error(String(r.stderr));
};
const repo = (commit = true) => {
  const d = tmpDir("diff-");
  git(d, "init", "-q");
  writeFileSync(join(d, "a.txt"), "one\n");
  writeFileSync(join(d, ".env"), "KEY=1\n");
  git(d, "add", ".");
  if (commit) git(d, "commit", "-qm", "c");
  return d;
};
const diffOf = (dir: string, o = {}) =>
  createDiffer({ cwdOf: () => dir, ...o })(1);

test("modified file in the diff; untracked name listed, content not; tracked .env omitted", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  writeFileSync(join(d, ".env"), "KEY=SECRETVALUE\n");
  writeFileSync(join(d, "new.txt"), "UNTRACKEDCONTENT\n");
  const r = await diffOf(d);
  if (r.kind !== "diff") throw new Error("expected a diff");
  expect(r.text).toContain("+two");
  expect(r.text).toContain("non tracciati: new.txt");
  expect(r.text).not.toContain("UNTRACKEDCONTENT");
  expect(r.text).toContain("omesso: .env");
  expect(r.text).not.toContain("SECRETVALUE");
  expect(r.summary).toBe("1 file · +1 −1");
});

test("a repo with no commit diffs against the empty tree", async () => {
  const d = repo(false);
  const r = await diffOf(d);
  if (r.kind !== "diff") throw new Error("expected a diff");
  expect(r.text).toContain("+one");
  expect(r.text).toContain("omesso: .env");
});

test("git leaves .git/index untouched (bytes and mtime)", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  const f = join(d, ".git", "index");
  const before = [readFileSync(f), statSync(f).mtimeMs] as const;
  await Bun.sleep(20);
  await diffOf(d);
  expect(readFileSync(f).equals(before[0])).toBe(true);
  expect(statSync(f).mtimeMs).toBe(before[1]);
});

test("clean repo, not a repo, no cwd", async () => {
  expect(await diffOf(repo())).toEqual({ kind: "text", text: CLEAN_TEXT });
  const plain = tmpDir("nogit-");
  mkdirSync(join(plain, "x"));
  expect(await diffOf(join(plain, "x"))).toEqual({
    kind: "text",
    text: NO_REPO_TEXT,
  });
  expect(await createDiffer({ cwdOf: () => null })(1)).toEqual({
    kind: "text",
    text: NO_REPO_TEXT,
  });
});

test("output over the cap gives the too-large text", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), `${"x".repeat(5000)}\n`);
  expect(await diffOf(d, { maxBytes: 1000 })).toEqual({
    kind: "text",
    text: TOO_LARGE_TEXT,
  });
});

test("send: inline escaped <pre> when short, a .diff document when long, thread from the session", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "<b>&\n");
  const calls: { m: string; text?: string; opts: Record<string, unknown> }[] =
    [];
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      opts: Record<string, unknown>,
    ) => void calls.push({ m: "msg", text, opts }),
    sendDocument: async (
      _c: number,
      _f: unknown,
      opts: Record<string, unknown>,
    ) => void calls.push({ m: "doc", opts }),
  };
  const queue = { push: <T>(f: () => Promise<T>) => f() };
  const session = { claudePid: 1, threadId: 7, projectDir: d } as never;
  const mk = (inlineMax?: number) =>
    createDiff({
      api,
      queue,
      groupChatId: 5,
      cwdOf: () => d,
      inlineMax,
    } as never);
  await mk().send({ session });
  expect(calls[0]?.text).toMatch(
    /^📄 <b>Diff<\/b> · [^\n]+ · \d\d:\d\d\n<pre>/,
  );
  expect(calls[0]?.opts.parse_mode).toBe("HTML");
  expect(calls[0]?.text).toContain("+&lt;b&gt;&amp;");
  expect(calls[0]?.opts.message_thread_id).toBe(7);
  await mk(10).send({ session });
  expect(calls[1]?.m).toBe("doc");
  expect(calls[1]?.opts.caption).toBe("1 file · +1 −1");
});

const text = async (d: string, o = {}) => {
  const r = await diffOf(d, o);
  if (r.kind !== "diff") throw new Error(`expected a diff, got ${r.text}`);
  return r.text;
};

for (const cfg of [
  ["diff.noprefix", "true"],
  ["diff.mnemonicPrefix", "true"],
])
  test(`secret content stays out with ${cfg[0]}`, async () => {
    const d = repo();
    git(d, "config", cfg[0] as string, cfg[1] as string);
    writeFileSync(join(d, ".env"), "SECRETVALUE\n");
    writeFileSync(join(d, "a.txt"), "two\n");
    const t = await text(d);
    expect(t).not.toContain("SECRETVALUE");
    expect(t).toContain("+two");
  });

test("odd paths: dir named '.env b', spaces, CR and U+2028 in secret content", async () => {
  const d = repo();
  mkdirSync(join(d, ".env b"));
  writeFileSync(join(d, ".env b", "x"), "old\n");
  writeFileSync(join(d, "my file.txt"), "old\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "2");
  writeFileSync(join(d, ".env b", "x"), "SECRETLEAK1\n");
  writeFileSync(join(d, "my file.txt"), "new\n");
  writeFileSync(join(d, ".env"), "SECRETA\rdiff --git a/q b/q\u2028SECRETB\n");
  const t = await text(d);
  expect(t).not.toMatch(/SECRET/);
  expect(t).toContain("+new");
  expect(t).toContain("omesso: .env, .env b/x");
});

test("untracked .env.local is omitted, only-secret change answers with the summary; file named HEAD is fine", async () => {
  const d = repo();
  writeFileSync(join(d, ".env.local"), "S\n");
  writeFileSync(join(d, ".env"), "SECRETVALUE\n");
  writeFileSync(join(d, "HEAD"), "h\n");
  const t = await text(d);
  expect(t).toContain("0 file · +0 −0");
  expect(t).toContain("non tracciati: HEAD");
  expect(t).toContain("omesso: .env, .env.local");
  expect(t).not.toContain("SECRETVALUE");
});

test("a repo at $HOME omits .claude and .mozilla, keeps normal files", async () => {
  const h = tmpDir("hm-");
  process.env.HOME = h;
  git(h, "init", "-q");
  writeFileSync(join(h, "ok.txt"), "o\n");
  git(h, "add", ".");
  git(h, "commit", "-qm", "c");
  for (const p of [".claude/x", ".mozilla/x"]) {
    mkdirSync(join(h, p, ".."), { recursive: true });
    writeFileSync(join(h, p), "PRIVATE\n");
  }
  writeFileSync(join(h, "ok.txt"), "changed\n");
  git(h, "add", ".claude", ".mozilla");
  const t = await text(h);
  expect(t).toContain("+changed");
  expect(t).not.toContain("PRIVATE");
  expect(t).toContain("omesso: .claude/x, .mozilla/x");
});

test("repo config cannot run programs: clean/process filter, textconv, ext diff, fsmonitor", async () => {
  const d = repo();
  const marks = tmpDir("mk-");
  const touch = (n: string) => `sh -c 'touch ${join(marks, n)}; cat'`;
  writeFileSync(join(d, ".gitattributes"), "* filter=x diff=y\n");
  git(d, "add", ".");
  git(d, "commit", "-qm", "g");
  git(d, "config", "filter.x.clean", touch("clean"));
  git(d, "config", "filter.x.process", touch("process"));
  git(d, "config", "diff.y.textconv", touch("textconv"));
  git(d, "config", "diff.y.command", `touch ${join(marks, "ext")} #`);
  git(d, "config", "core.fsmonitor", `touch ${join(marks, "fsm")} #`);
  writeFileSync(join(d, "a.txt"), "two\n");
  const t = await text(d);
  expect(t).toContain("+two");
  expect(existsSync(join(marks, "clean"))).toBe(false);
  expect(existsSync(join(marks, "process"))).toBe(false);
  expect(existsSync(join(marks, "textconv"))).toBe(false);
  expect(existsSync(join(marks, "ext"))).toBe(false);
  expect(existsSync(join(marks, "fsm"))).toBe(false);
});

test("send: a second /diff while one runs is answered, not run", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  const texts: string[] = [];
  const api = {
    sendMessage: async (_c: number, t: string) => void texts.push(t),
    sendDocument: async () => {},
  };
  const queue = { push: <T>(f: () => Promise<T>) => f() };
  const session = { claudePid: 1, threadId: 7, projectDir: d } as never;
  const dd = createDiff({
    api,
    queue,
    groupChatId: 5,
    cwdOf: () => d,
  } as never);
  await Promise.all([dd.send({ session }), dd.send({ session })]);
  expect(
    texts.filter((t) => t === "ℹ️ <b>/diff</b>: già in corso"),
  ).toHaveLength(1);
  expect(texts.filter((t) => t.includes("\n<pre>"))).toHaveLength(1);
});

test("inline boundary: 3000 characters inline, 3001 as a document", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  const len = ((await diffOf(d)) as { text: string }).text.length;
  const kinds: string[] = [];
  const api = {
    sendMessage: async () => void kinds.push("msg"),
    sendDocument: async () => void kinds.push("doc"),
  };
  const queue = { push: <T>(f: () => Promise<T>) => f() };
  const session = { claudePid: 1, threadId: 7, projectDir: d } as never;
  for (const inlineMax of [len, len - 1])
    await createDiff({
      api,
      queue,
      groupChatId: 5,
      cwdOf: () => d,
      inlineMax,
    } as never).send({ session });
  expect(kinds).toEqual(["msg", "doc"]);
});

// real git, with a hook that runs just before the first content diff (the one with no --name-only)
const realRun: GitRun = async (cwd, args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { code: r.status ?? -1, stdout: r.stdout ?? "" };
};
const hooked = (before: (args: string[]) => void, fake?: GitRun): GitRun => {
  let fired = false;
  return async (cwd, args) => {
    const content =
      args.includes("--src-prefix=a/") && !args.includes("--name-only");
    if (content && !fired) {
      fired = true;
      before(args);
    }
    return (fake ? await fake(cwd, args) : null) ?? realRun(cwd, args);
  };
};

test("race: a tracked .env rewritten between the listing and the content diff stays out", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  const r = await diffOf(d, {
    run: hooked(() => writeFileSync(join(d, ".env"), "KEY=RACESECRET\n")),
  });
  if (r.kind !== "diff") throw new Error("expected a diff");
  expect(r.text).toContain("+two");
  expect(r.text).not.toContain("RACESECRET");
});

test("race: a denied file newly tracked between the calls refuses", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  writeFileSync(join(d, "x.pem"), "PEMSECRET\n");
  const r = await diffOf(d, {
    run: hooked(() => git(d, "add", "-N", "x.pem")),
  });
  expect(r).toEqual({ kind: "text", text: "diff non riuscito" });
});

test("more than 2000 denied tracked files answers the short text", async () => {
  const d = repo();
  writeFileSync(join(d, "a.txt"), "two\n");
  const fake: GitRun = async (_c, args) =>
    args.at(-2) === "ls-files" && args.at(-1) === "-z"
      ? {
          code: 0,
          stdout: Array.from({ length: 2001 }, (_, i) => `.env${i}\0`).join(""),
        }
      : (null as never);
  const run: GitRun = (c, a) => fake(c, a).then((x) => x ?? realRun(c, a));
  expect(await diffOf(d, { run })).toEqual({
    kind: "text",
    text: TOO_MANY_TEXT,
  });
});
