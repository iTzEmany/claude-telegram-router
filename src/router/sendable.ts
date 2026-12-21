// Adapted from the official Claude Code Telegram plugin (claude-plugins-official/telegram 0.0.7),
// Copyright Anthropic, licensed under Apache-2.0 (see NOTICE, LICENSE).
// Changes: assertSendable() became readSendable(): opens the file once, checks the fd, returns its bytes;
// split into refuseSystemOrState()/readCapped() so /file reuses them on its own fd;
// a leaf module (moved out of tools.ts) so the outbox can use it without an import cycle (D-175).

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { realOrNull } from "../shared/paths.ts";
import { UPLOAD_MAX_BYTES } from "../shared/protocol.ts";
import { errCode } from "./log.ts";

export function readSendable(
  f: string,
  stateDir: string,
  // Extra policy on the OPEN fd (real path from /proc, fstat); throws to refuse. Used by /file.
  vet?: (real: string, st: Stats) => void,
  cap = UPLOAD_MAX_BYTES,
): Buffer {
  if (!isAbsolute(f)) throw new Error("files must be absolute paths");
  let fd: number;
  try {
    fd = openSync(f, constants.O_RDONLY | constants.O_NONBLOCK); // a FIFO must not block the router
  } catch (e) {
    const c = errCode(e);
    throw new SendRefusal(
      c === "ENOENT" || c === "ENOTDIR" ? "not-found" : "unreadable",
      c === "ENOENT" || c === "ENOTDIR"
        ? "file not found"
        : "file not readable",
    );
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SendRefusal("unreadable", "not a regular file");
    if (st.size > cap) throw new SendRefusal("large", "file too large");
    const real = realpathSync(`/proc/self/fd/${fd}`);
    vet?.(real, st);
    refuseSystemOrState(real, st, stateDir);
    return readCapped(fd, cap);
  } finally {
    closeSync(fd);
  }
}

type RefusalReason =
  | "state"
  | "system"
  | "large"
  | "unreadable"
  | "not-found"
  | "outside"
  | "protected"
  | "links";
/** A typed refusal: callers switch on `reason`, never on the message text. */
export class SendRefusal extends Error {
  constructor(
    readonly reason: RefusalReason,
    message: string = reason,
  ) {
    super(message);
    this.name = "SendRefusal";
  }
}

/** Refuses system files, router state and hard links to state files; the inbox is allowed. */
export function refuseSystemOrState(
  real: string,
  st: Stats,
  stateDir: string,
): void {
  const stateReal = realOrNull(stateDir); // no state dir: nothing to leak
  const inbox = stateReal ? join(stateReal, "inbox") + sep : null;
  if (!inbox || !real.startsWith(inbox)) {
    if (/^\/(proc|sys|dev)\//.test(real))
      throw new SendRefusal("system", "refusing to send a system file");
    if (stateReal && real.startsWith(stateReal + sep))
      throw new SendRefusal("state", "refusing to send router state");
  }
  if (stateReal)
    for (const name of readdirSync(stateReal)) {
      // A hardlink to a state file has an innocent path but the same inode.
      const o = statSync(join(stateReal, name), { throwIfNoEntry: false });
      if (o?.isFile() && o.dev === st.dev && o.ino === st.ino)
        throw new SendRefusal("state", "refusing to send router state");
    }
}

/** Reads the fd to its end, at most cap + 1 bytes, then refuses: a file that grows after the fstat stays bounded. */
export function readCapped(fd: number, cap: number): Buffer {
  const chunks: Buffer[] = [];
  let n = 0;
  for (;;) {
    const c = Buffer.allocUnsafe(Math.min(1 << 20, cap + 1 - n));
    const r = readSync(fd, c, 0, c.length, null);
    if (r === 0) return Buffer.concat(chunks, n);
    n += r;
    if (n > cap) throw new SendRefusal("large", "file too large");
    chunks.push(c.subarray(0, r));
  }
}
