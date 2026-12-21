// Owner + group gate shared by messages and button taps.
/** The owner, in the configured group: everything else is dropped silently. */
export function isOwnerInGroup(
  chatId: number | undefined,
  fromId: number | undefined,
  opts: { groupChatId: number; allowFrom: Set<string> },
): boolean {
  return (
    opts.allowFrom.has(String(fromId)) &&
    chatId !== undefined &&
    chatId === opts.groupChatId
  );
}

/** The `meta` every inbound message carries; shared with button taps that act as the owner's text. */
export function inboundMeta(
  chatId: number,
  messageId: number,
  from: { id: number; username?: string } | undefined,
  dateSec: number,
) {
  const fromId = String(from?.id);
  return {
    chat_id: String(chatId),
    message_id: String(messageId),
    user: from?.username ?? fromId,
    user_id: fromId,
    ts: new Date(dateSec * 1000).toISOString(),
  };
}
