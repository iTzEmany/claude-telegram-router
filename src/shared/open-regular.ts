import { constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";

export type OpenRegularReason =
  | "not-found"
  | "symlink"
  | "not-regular"
  | "links"
  | "owner"
  | "too-large"
  | "unreadable";

export class OpenRegularError extends Error {
  readonly reason: OpenRegularReason;
  constructor(reason: OpenRegularReason) {
    super(`open-regular: ${reason}`);
    this.name = "OpenRegularError";
    this.reason = reason;
  }
}

const code = (e: unknown): string | undefined =>
  (e as { code?: string } | null)?.code;

function fsReason(e: unknown): OpenRegularReason {
  const c = code(e);
  if (c === "ENOENT" || c === "ENOTDIR") return "not-found";
  return c === "ELOOP" ? "symlink" : "unreadable";
}

/**
 * Opens a regular, single-link, own-uid file of at most maxBytes read-only without following a final symlink
 * and without ever blocking on a FIFO. Every check is on the open descriptor. The caller closes the handle.
 */
export async function openRegular(
  path: string,
  opts: { maxBytes: number },
): Promise<FileHandle> {
  let fh: FileHandle | undefined;
  try {
    const l = await lstat(path);
    if (l.isSymbolicLink()) throw new OpenRegularError("symlink");
    if (!l.isFile()) throw new OpenRegularError("not-regular");
    fh = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const st = await fh.stat();
    if (!st.isFile()) throw new OpenRegularError("not-regular");
    if (st.nlink !== 1) throw new OpenRegularError("links");
    if (st.uid !== process.getuid?.()) throw new OpenRegularError("owner");
    // negated so a NaN limit refuses instead of accepting everything
    if (!(st.size <= opts.maxBytes)) throw new OpenRegularError("too-large");
    return fh;
  } catch (e) {
    await fh?.close().catch(() => {});
    throw e instanceof OpenRegularError ? e : new OpenRegularError(fsReason(e));
  }
}
