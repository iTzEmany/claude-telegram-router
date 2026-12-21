const MAX = 2000;
type Ids = Set<string | number>;

function add(m: WeakMap<object, Ids>, s: object, v: string | number) {
  const set = m.get(s) ?? new Set<string | number>();
  m.set(s, set);
  set.delete(v); // re-adding refreshes recency
  set.add(v);
  if (set.size > MAX) set.delete(set.values().next().value as string | number); // oldest first
}

/**
 * Message and file ids that belong to each session's topic; tools may only act on these.
 * Keyed by the session object: a new session with a reused pid never inherits ids, and a
 * dropped session (bye) can never get ids again, even from a reply that completes late.
 */
export class Ownership {
  private messages = new WeakMap<object, Ids>();
  private files = new WeakMap<object, Ids>();
  private dropped = new WeakSet<object>();

  addMessage(s: object, messageId: number): void {
    if (!this.dropped.has(s)) add(this.messages, s, messageId);
  }
  hasMessage(s: object, messageId: number): boolean {
    return this.messages.get(s)?.has(messageId) ?? false;
  }
  addFile(s: object, fileId: string): void {
    if (!this.dropped.has(s)) add(this.files, s, fileId);
  }
  hasFile(s: object, fileId: string): boolean {
    return this.files.get(s)?.has(fileId) ?? false;
  }
  drop(s: object): void {
    this.dropped.add(s);
    this.messages.delete(s);
    this.files.delete(s);
  }
}
