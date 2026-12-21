import type { RouterMessage } from "../shared/protocol.ts";
/** One plugin connection as seen by router logic (socket-agnostic, so logic is testable with fakes). */
export interface Conn {
  readonly id: number; // unique per router process
  send(msg: RouterMessage): void; // never throws; drops if closed
  close(): void; // idempotent
}
