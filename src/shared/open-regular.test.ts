import { describe, expect, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { tmpDir } from "../test/setup";
import { type OpenRegularReason, openRegular } from "./open-regular";

const reasonOf = async (p: string, maxBytes = 100) =>
  openRegular(p, { maxBytes }).then(
    async (fh) => {
      await fh.close();
      return "ok";
    },
    (e) => (e as { reason: OpenRegularReason }).reason,
  );
const fresh = (): string => tmpDir("orx-");

describe("openRegular", () => {
  test("regular file: handle reads the bytes", async () => {
    const p = join(fresh(), "f");
    writeFileSync(p, "hello");
    const fh = await openRegular(p, { maxBytes: 100 });
    try {
      expect((await fh.readFile()).toString()).toBe("hello");
    } finally {
      await fh.close();
    }
  });

  test("missing and ENOTDIR are not-found", async () => {
    const d = fresh();
    writeFileSync(join(d, "f"), "x");
    expect(await reasonOf(join(d, "nope"))).toBe("not-found");
    expect(await reasonOf(join(d, "f", "sub"))).toBe("not-found");
  });

  test("symlink to file and dangling symlink are symlink", async () => {
    const d = fresh();
    writeFileSync(join(d, "f"), "x");
    symlinkSync(join(d, "f"), join(d, "l"));
    symlinkSync(join(d, "gone"), join(d, "dangling"));
    expect(await reasonOf(join(d, "l"))).toBe("symlink");
    expect(await reasonOf(join(d, "dangling"))).toBe("symlink");
  });

  test("directory and FIFO are not-regular (FIFO does not hang)", async () => {
    const d = fresh();
    mkdirSync(join(d, "dir"));
    expect(Bun.spawnSync(["mkfifo", join(d, "fifo")]).exitCode).toBe(0);
    expect(await reasonOf(join(d, "dir"))).toBe("not-regular");
    expect(await reasonOf(join(d, "fifo"))).toBe("not-regular");
  });

  test("hard link is links", async () => {
    const d = fresh();
    writeFileSync(join(d, "a"), "x");
    linkSync(join(d, "a"), join(d, "b"));
    expect(await reasonOf(join(d, "a"))).toBe("links");
  });

  test("size limits: over, exactly, and zero", async () => {
    const d = fresh();
    writeFileSync(join(d, "f"), "12345");
    writeFileSync(join(d, "empty"), "");
    expect(await reasonOf(join(d, "f"), 4)).toBe("too-large");
    expect(await reasonOf(join(d, "f"), 5)).toBe("ok");
    expect(await reasonOf(join(d, "empty"), 0)).toBe("ok");
  });

  test("foreign uid is owner", async () => {
    const p = join(fresh(), "f");
    writeFileSync(p, "x");
    spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
    expect(await reasonOf(p)).toBe("owner");
  });

  test("no descriptor leaks on failures after open", async () => {
    const d = fresh();
    writeFileSync(join(d, "a"), "12345");
    linkSync(join(d, "a"), join(d, "b"));
    writeFileSync(join(d, "big"), "12345");
    const before = readdirSync("/proc/self/fd").length;
    for (let i = 0; i < 20; i++) {
      expect(await reasonOf(join(d, "a"))).toBe("links");
      expect(await reasonOf(join(d, "big"), 1)).toBe("too-large");
    }
    expect(readdirSync("/proc/self/fd").length).toBe(before);
  });

  test("NaN limit refuses instead of accepting any size", async () => {
    const p = join(fresh(), "f");
    writeFileSync(p, "12345");
    expect(await reasonOf(p, Number.NaN)).toBe("too-large");
  });

  // lstat claims a regular file while the real path is something else: the checks on the open fd must catch it
  describe("path swapped after lstat", () => {
    const lie = async (real: string) => {
      const d = fresh();
      writeFileSync(join(d, "reg"), "x");
      const regular = await fsp.lstat(join(d, "reg"));
      spyOn(fsp, "lstat").mockResolvedValue(regular);
      return reasonOf(real);
    };
    test("FIFO is not-regular and does not hang (O_NONBLOCK)", async () => {
      const f = join(fresh(), "fifo");
      expect(Bun.spawnSync(["mkfifo", f]).exitCode).toBe(0);
      expect(await lie(f)).toBe("not-regular");
    });
    test("symlink is symlink (O_NOFOLLOW)", async () => {
      const d = fresh();
      writeFileSync(join(d, "t"), "x");
      symlinkSync(join(d, "t"), join(d, "l"));
      expect(await lie(join(d, "l"))).toBe("symlink");
    });
    test("directory is not-regular or unreadable (fstat isFile)", async () => {
      const d = join(fresh(), "dir");
      mkdirSync(d);
      expect(await lie(d)).toMatch(/^(not-regular|unreadable)$/);
    });
  });
});
