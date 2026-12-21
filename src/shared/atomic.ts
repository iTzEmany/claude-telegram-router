import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

let dirsyncLogged = false;
/** Test only: the once-per-process log starts over. */
export const _resetForTest = () => {
  dirsyncLogged = false;
};

export function writeFileAtomic(
  path: string,
  data: string,
  mode = 0o600,
): void {
  const tmp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  // The rename is done: a failing directory fsync (some filesystems refuse it) must not make the write look failed.
  try {
    const dfd = openSync(dirname(path), "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch (e) {
    if (!dirsyncLogged) {
      dirsyncLogged = true;
      process.stderr.write(
        `atomic.dirsync_error code=${(e as { code?: string }).code ?? "unknown"}\n`,
      );
    }
  }
}
