export const BOT_GROUP_SIDEBAR_SESSION_PREFIX = 'bot-group:';

export function botGroupSidebarSessionId(groupId: string): string {
  return `${BOT_GROUP_SIDEBAR_SESSION_PREFIX}${groupId}`;
}

export function isBotGroupSidebarSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(BOT_GROUP_SIDEBAR_SESSION_PREFIX);
}

export function groupIdFromBotGroupSidebarSessionId(
  sessionId: string | null | undefined,
): string | null {
  if (!isBotGroupSidebarSessionId(sessionId)) return null;
  const id = sessionId!.slice(BOT_GROUP_SIDEBAR_SESSION_PREFIX.length);
  return id || null;
}
