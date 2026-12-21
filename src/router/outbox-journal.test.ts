import { beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../test/setup.ts";
import { CHUNK, openJournal, type Timers } from "./outbox-journal.ts";

type R = { n: number; s?: string };
let logs: string[];
let dir: string;
let fired: { fn: () => void; ms: number }[];
const timers: Timers = {
  set: (fn, ms) => fired.push({ fn, ms }),
  clear: () => {},
};
beforeEach(() => {
  logs = [];
  spyOn(process.stderr, "write").mockImplementation((s) => {
    logs.push(String(s));
    return true;
  });
  dir = join(tmpDir("obj-"), "outbox");
  fired = [];
});

test("append is on disk when it returns; fdatasync batched by one 100 ms timer", () => {
  const { journal } = openJournal<R>(dir, timers);
  journal.rewrite([]);
  journal.append({ n: 1 });
  journal.append({ n: 2 });
  const lines = readFileSync(join(dir, "journal.jsonl"), "utf8").split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(/^[0-9a-f]{8} \{"n":1\}$/);
  expect(fired.map((f) => f.ms)).toEqual([100]);
  fired[0]?.fn();
  journal.close();
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "journal.jsonl")).mode & 0o777).toBe(0o600);
});

test("a corrupt middle line and a torn tail are skipped with one log", () => {
  const a = openJournal<R>(dir, timers).journal;
  a.rewrite([{ n: 1 }, { n: 2 }, { n: 3 }]);
  a.close();
  const p = join(dir, "journal.jsonl");
  const ls = readFileSync(p, "utf8").split("\n");
  ls[1] = (ls[1] as string).replace('"n":2', '"n":9'); // crc no longer matches
  writeFileSync(p, ls.join("\n"));
  appendFileSync(p, '0badc0de {"n":4'); // torn: no \n
  const { journal, records } = openJournal<R>(dir, timers);
  expect(records).toEqual([{ n: 1 }, { n: 3 }]);
  expect(logs.filter((l) => l.startsWith("outbox.corrupt"))).toEqual([
    "outbox.corrupt lines=2\n",
  ]);
  journal.close();
});

test("a dir path that is a file: memory only, one log, no throw", () => {
  const f = join(tmpDir("obj-"), "file");
  writeFileSync(f, "x");
  const { journal, records } = openJournal<R>(f, timers);
  expect(records).toEqual([]);
  expect(journal.rewrite([{ n: 1 }])[0]).toBeGreaterThan(0);
  expect(journal.append({ n: 2, s: "secret text" })).toBeGreaterThan(0);
  expect(journal.memoryOnly).toBe(true);
  journal.close();
  const errs = logs.filter((l) => l.startsWith("outbox.disk_error"));
  expect(errs).toHaveLength(1);
  expect(errs[0]).not.toContain(f);
});

const boom = (code: string) => () => {
  throw Object.assign(new Error("fail"), { code });
};

test("sync failure mid-run: memory only, one log, the file is kept; a later rewrite ends memory-only", () => {
  const { journal } = openJournal<R>(dir, timers);
  journal.rewrite([{ n: 1 }]);
  journal.append({ n: 2 });
  const sync = spyOn(fs, "fdatasyncSync").mockImplementation(boom("EIO"));
  fired[0]?.fn();
  sync.mockRestore();
  expect(journal.memoryOnly).toBe(true);
  journal.append({ n: 3 });
  const p = join(dir, "journal.jsonl");
  expect(readFileSync(p, "utf8").trim().split("\n")).toHaveLength(2); // never deleted nor truncated
  journal.rewrite([{ n: 5 }]); // memory is the truth: written back once the disk works
  expect(journal.memoryOnly).toBe(false);
  journal.append({ n: 6 });
  journal.close();
  expect(openJournal<R>(dir, timers).records).toEqual([{ n: 5 }, { n: 6 }]);
  expect(journal.size).toBe(statSync(p).size);
  expect(logs.filter((l) => l.startsWith("outbox.disk_"))).toEqual([
    "outbox.disk_error code=EIO name=Error\n",
    "outbox.disk_ok\n",
  ]);
});

test("a rewrite failing at runtime keeps appending to the old file (its fd stays open)", () => {
  const { journal } = openJournal<R>(dir, timers);
  journal.rewrite([{ n: 1 }]);
  fs.chmodSync(dir, 0o500); // no tmp file can be created
  try {
    journal.rewrite([{ n: 2 }]);
    journal.append({ n: 3 });
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  expect(journal.memoryOnly).toBe(false);
  journal.close();
  expect(openJournal<R>(dir, timers).records).toEqual([{ n: 1 }, { n: 3 }]);
  expect(logs.filter((l) => l.startsWith("outbox.compact_error"))).toEqual([
    "outbox.compact_error code=EACCES name=Error\n",
  ]);
});

test("the first rewrite failing at start keeps the old file: torn tail sealed, appends after it", () => {
  const a = openJournal<R>(dir, timers).journal;
  a.rewrite([{ n: 1 }, { n: 2 }]);
  a.close();
  const p = join(dir, "journal.jsonl");
  appendFileSync(p, '0badc0de {"n":9'); // torn
  fs.chmodSync(dir, 0o500);
  try {
    const { journal, records } = openJournal<R>(dir, timers);
    expect(records).toEqual([{ n: 1 }, { n: 2 }]);
    journal.rewrite(records);
    journal.append({ n: 3 });
    expect(journal.memoryOnly).toBe(false);
    expect(journal.size).toBe(statSync(p).size);
    journal.close();
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  expect(openJournal<R>(dir, timers).records).toEqual([
    { n: 1 },
    { n: 2 },
    { n: 3 },
  ]);
});

test("the first rewrite and the append open both failing: memory only, one log", () => {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o500);
  try {
    const { journal } = openJournal<R>(dir, timers);
    journal.rewrite([{ n: 1 }]);
    expect(journal.append({ n: 2 })).toBeGreaterThan(0);
    expect(journal.memoryOnly).toBe(true);
    journal.close();
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  expect(logs.filter((l) => l.startsWith("outbox.disk_error"))).toEqual([
    "outbox.disk_error code=EACCES name=Error\n",
  ]);
});

test("a read error other than ENOENT: memory only, one log, the file is never overwritten", () => {
  fs.mkdirSync(dir, { recursive: true });
  const p = join(dir, "journal.jsonl");
  writeFileSync(p, "keep me\n");
  const spy = spyOn(fs, "openSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  const { journal, records } = openJournal<R>(dir, timers);
  spy.mockRestore();
  expect(records).toEqual([]);
  expect(journal.memoryOnly).toBe(true);
  journal.rewrite([{ n: 1 }]);
  journal.append({ n: 2 });
  journal.close();
  expect(readFileSync(p, "utf8")).toBe("keep me\n");
  expect(logs.filter((l) => l.startsWith("outbox.disk_error"))).toEqual([
    "outbox.disk_error code=EACCES name=Error\n",
  ]);
});

// --- streamed load: chunk boundaries ---
const crcLine = (r: unknown) => {
  const json = JSON.stringify(r);
  return `${Bun.hash.crc32(json).toString(16).padStart(8, "0")} ${json}\n`;
};

test("a record and a multibyte char crossing the chunk boundary load intact; onRecord streams the same records", () => {
  const p = join(tmpDir("obj-"), "outbox");
  fs.mkdirSync(p);
  // the first record is padded so that the 3 bytes of "€" in the second start at CHUNK - 1
  const build = (pad: number) =>
    crcLine({ n: 1, s: "a".repeat(pad) }) + crcLine({ n: 2, s: "€€ end" });
  let pad = CHUNK - 100;
  pad += CHUNK - 1 - Buffer.from(build(pad)).indexOf("€");
  const data = build(pad) + crcLine({ n: 3 });
  expect(Buffer.from(data).indexOf("€")).toBe(CHUNK - 1);
  writeFileSync(join(p, "journal.jsonl"), data);
  const a = openJournal<R>(p, timers);
  expect(a.records.map((r) => r.n)).toEqual([1, 2, 3]);
  expect(a.records[1]?.s).toBe("€€ end");
  expect(a.journal.size).toBe(Buffer.byteLength(data));
  a.journal.close();
  const got: R[] = [];
  const b = openJournal<R>(
    p,
    timers,
    () => true,
    (r) => got.push(r),
  );
  expect(got).toEqual(a.records);
  expect(b.records).toEqual([]);
  b.journal.close();
  expect(logs.filter((l) => l.startsWith("outbox.corrupt"))).toEqual([]);
});

test("a torn tail across chunks, an empty file and a missing file", () => {
  const p = join(tmpDir("obj-"), "outbox");
  fs.mkdirSync(p);
  const f = join(p, "journal.jsonl");
  writeFileSync(
    f,
    `${crcLine({ n: 1, s: "b".repeat(CHUNK + 5) })}0badc0de {"n":`,
  );
  const a = openJournal<R>(p, timers);
  expect(a.records).toHaveLength(1);
  expect(logs.filter((l) => l.startsWith("outbox.corrupt"))).toEqual([
    "outbox.corrupt lines=1\n",
  ]);
  a.journal.close();
  writeFileSync(f, "");
  const b = openJournal<R>(p, timers);
  expect(b.records).toEqual([]);
  expect(b.journal.size).toBe(0);
  b.journal.close();
  const c = openJournal<R>(join(p, "none"), timers);
  expect(c.records).toEqual([]);
  expect(c.journal.memoryOnly).toBe(false);
  c.journal.close();
});

test("a rewrite larger than one batch is exact, then appends follow; a failing rewrite keeps the old file", () => {
  const a = openJournal<R>(dir, timers).journal;
  const big = Array.from({ length: 5 }, (_, n) => ({
    n,
    s: "c".repeat(CHUNK / 2),
  }));
  const sizes = a.rewrite(big);
  const f = join(dir, "journal.jsonl");
  expect(sizes.reduce((x, y) => x + y, 0)).toBe(statSync(f).size);
  expect(a.size).toBe(statSync(f).size);
  a.append({ n: 99 });
  a.close();
  const b = openJournal<R>(dir, timers);
  expect(b.records.map((r) => r.n)).toEqual([0, 1, 2, 3, 4, 99]);
  const before = readFileSync(f);
  spyOn(fs, "renameSync").mockImplementation(() => {
    throw Object.assign(new Error("x"), { code: "EIO" });
  });
  const s2 = b.journal.rewrite([{ n: 7 }]);
  expect(s2).toHaveLength(1);
  expect(readFileSync(f).equals(before)).toBe(true);
  expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  b.journal.close();
});

// --- fix round: partial loads, dir fsync, callbacks, mutants ---
const jfile = () => join(dir, "journal.jsonl");
const seed = (content: string | Buffer) => {
  fs.mkdirSync(dir, { recursive: true });
  writeFileSync(jfile(), content);
};
const corruptLogs = () => logs.filter((l) => l.startsWith("outbox.corrupt"));

test("a read error mid-load: no records, memory only, the file is never touched", () => {
  const data = `${crcLine({ n: 1 })}${crcLine({ n: 2, s: "d".repeat(CHUNK) })}`;
  seed(data);
  const real = fs.readSync;
  let calls = 0;
  spyOn(fs, "readSync").mockImplementation(((...a: Parameters<typeof real>) => {
    if (++calls === 2) throw Object.assign(new Error("io"), { code: "EIO" });
    return real(...a);
  }) as typeof real);
  const seen: R[] = [];
  const { journal, records } = openJournal<R>(
    dir,
    timers,
    () => true,
    (r) => seen.push(r),
  );
  expect(records).toEqual([]);
  expect(journal.memoryOnly).toBe(true);
  journal.rewrite([{ n: 9 }]);
  journal.append({ n: 10 });
  journal.close();
  expect(readFileSync(jfile(), "utf8")).toBe(data);
});

test("a directory fsync failing after the rename does not fail the rewrite", () => {
  const a = openJournal<R>(dir, timers).journal;
  const real = fs.fsyncSync;
  let calls = 0;
  const spy = spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
    calls++;
    if (fs.fstatSync(fd).isDirectory())
      throw Object.assign(new Error("x"), { code: "EINVAL" });
    return real(fd);
  }) as typeof real);
  a.rewrite([{ n: 1 }]);
  expect(calls).toBe(2); // the file, then the directory
  spy.mockRestore();
  expect(logs.filter((l) => l.startsWith("outbox.compact_error"))).toEqual([]);
  a.append({ n: 2 });
  a.close();
  expect(openJournal<R>(dir, timers).records).toEqual([{ n: 1 }, { n: 2 }]);
});

test("an exception thrown by onRecord is a load failure (memory only), not corruption", () => {
  seed(crcLine({ n: 1 }));
  const { journal } = openJournal<R>(
    dir,
    timers,
    () => true,
    () => {
      throw new Error("boom");
    },
  );
  expect(journal.memoryOnly).toBe(true);
  expect(corruptLogs()).toEqual([]);
  expect(readFileSync(jfile(), "utf8")).toBe(crcLine({ n: 1 }));
});

test("a line spanning three chunks loads; newline exactly at CHUNK-1 and at CHUNK", () => {
  seed(crcLine({ n: 1, s: "e".repeat(CHUNK * 2 + 10) }) + crcLine({ n: 2 }));
  const a = openJournal<R>(dir, timers);
  expect(a.records.map((r) => r.n)).toEqual([1, 2]);
  a.journal.close();
  for (const at of [CHUNK - 1, CHUNK]) {
    const base = Buffer.byteLength(crcLine({ n: 1, s: "" }));
    const first = crcLine({ n: 1, s: "f".repeat(at + 1 - base) });
    expect(Buffer.byteLength(first)).toBe(at + 1); // its "\n" is byte `at`
    seed(first + crcLine({ n: 2 }));
    const b = openJournal<R>(dir, timers);
    expect(b.records.map((r) => r.n)).toEqual([1, 2]);
    expect(corruptLogs()).toEqual([]);
    b.journal.close();
  }
});

test("CRLF, NUL, invalid UTF-8 and a bad separator are corrupt lines", () => {
  const good = crcLine({ n: 1 });
  const json = JSON.stringify({ n: 2 });
  const crc = Bun.hash.crc32(json).toString(16).padStart(8, "0");
  seed(
    Buffer.concat([
      Buffer.from(good),
      Buffer.from(`${crc} ${json}\r\n`),
      Buffer.from(`${crc} ${json.replace("2", "\0")}\n`),
      Buffer.concat([
        Buffer.from(`${crc} {"n":"`),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
      Buffer.from(`${crc}-${json}\n`),
    ]),
  );
  const a = openJournal<R>(dir, timers);
  expect(a.records).toEqual([{ n: 1 }]);
  expect(corruptLogs()).toEqual(["outbox.corrupt lines=4\n"]);
  a.journal.close();
});

test("a torn tail is sealed by the first rewrite: later appends are clean", () => {
  seed(`${crcLine({ n: 1 })}0badc0de {"n"`);
  const a = openJournal<R>(dir, timers);
  a.journal.rewrite([{ n: 1 }]);
  a.journal.append({ n: 2 });
  a.journal.close();
  logs = [];
  expect(readFileSync(jfile(), "utf8")).toBe(
    crcLine({ n: 1 }) + crcLine({ n: 2 }),
  );
  expect(openJournal<R>(dir, timers).records).toHaveLength(2);
  expect(corruptLogs()).toEqual([]);
});

test("a rewrite of > 1 MB is written in batches, with a stale tmp file around", () => {
  fs.mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "journal.jsonl.1.stale.tmp"), "junk");
  const a = openJournal<R>(dir, timers).journal;
  const spy = spyOn(fs, "writeFileSync");
  a.rewrite(
    Array.from({ length: 5 }, (_, n) => ({ n, s: "g".repeat(CHUNK / 2) })),
  );
  expect(spy.mock.calls).toHaveLength(3); // 2 + 2 + 1 records
  a.close();
});

test("a failed rewrite returns one size per record: at open (unloaded) and at the 2nd batch", () => {
  const rs = Array.from({ length: 5 }, (_, n) => ({
    n,
    s: "h".repeat(CHUNK / 2),
  }));
  const want = rs.map((r) => Buffer.byteLength(crcLine(r)));
  const spy = spyOn(fs, "openSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  const a = openJournal<R>(dir, timers).journal; // load failed: never written
  spy.mockRestore();
  expect(a.rewrite(rs)).toEqual(want);
  a.close();
  const b = openJournal<R>(join(dir, "b"), timers).journal;
  const real = fs.writeFileSync;
  let n = 0;
  spyOn(fs, "writeFileSync").mockImplementation(((
    ...x: Parameters<typeof real>
  ) => {
    if (++n === 2) throw Object.assign(new Error("full"), { code: "ENOSPC" });
    return real(...x);
  }) as typeof real);
  const sizes = b.rewrite(rs);
  expect(sizes).toEqual(want);
  expect(
    fs.readdirSync(join(dir, "b")).filter((f) => f.endsWith(".tmp")),
  ).toEqual([]);
  b.close();
});

test("a short append write goes memory only", () => {
  const { journal } = openJournal<R>(dir, timers);
  journal.rewrite([]);
  const real = fs.writeSync;
  spyOn(fs, "writeSync").mockImplementation(((fd: number, b: Buffer) =>
    real(fd, b, 0, b.length - 1)) as typeof real);
  journal.append({ n: 1 });
  expect(journal.memoryOnly).toBe(true);
  expect(logs.filter((l) => l.startsWith("outbox.disk_error"))).toHaveLength(1);
});
