export const PLUGIN_CHAT_MESSAGE_PREFIX = 'cindy://chat-message/';

const uuid = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const pathPattern = new RegExp(`^(${uuid})/(${uuid})(?:\\?threadRootId=(${uuid}))?$`);

export function formatPluginChatMessageLink(target: {
  groupId: string;
  messageId: string;
  threadRootId?: string;
}): string {
  const base = `${PLUGIN_CHAT_MESSAGE_PREFIX}${target.groupId}/${target.messageId}`;
  return target.threadRootId ? `${base}?threadRootId=${target.threadRootId}` : base;
}

export function parsePluginChatMessageLink(url: string) {
  if (typeof url !== 'string' || !url.startsWith(PLUGIN_CHAT_MESSAGE_PREFIX)) return null;
  const match = pathPattern.exec(url.slice(PLUGIN_CHAT_MESSAGE_PREFIX.length));
  if (!match) return null;
  const [, groupId, messageId, threadRootId] = match;
  return {
    type: 'chat-message' as const,
    groupId: groupId.toLowerCase(),
    messageId: messageId.toLowerCase(),
    ...(threadRootId ? { threadRootId: threadRootId.toLowerCase() } : {}),
  };
}
