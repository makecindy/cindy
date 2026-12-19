export const BOT_DM_THREAD_ROUTE_PREFIX = 'dm-thread:';
export const BUDDY_CHAT_PREFIX = 'buddy-chat:';

export function buddyChatRouteKey(requestId: string): string {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) throw new Error('Invalid chat request id');
  return BUDDY_CHAT_PREFIX + requestId;
}

const SESSION_PART = /^[^:\s]{1,128}$/;
const CLIENT_PART = /^\S{1,256}$/;

export function botDmThreadRouteKey(rootSessionId: string, rootClientId: string): string {
  if (!SESSION_PART.test(rootSessionId) || !CLIENT_PART.test(rootClientId)) {
    throw new Error('Invalid private-chat topic root');
  }
  return `${BOT_DM_THREAD_ROUTE_PREFIX}${rootSessionId}:${rootClientId}`;
}

export function parseBotDmThreadRouteKey(
  routeKey: string | null | undefined,
): { rootSessionId: string; rootClientId: string } | null {
  if (!routeKey?.startsWith(BOT_DM_THREAD_ROUTE_PREFIX)) return null;
  const rest = routeKey.slice(BOT_DM_THREAD_ROUTE_PREFIX.length);
  const split = rest.indexOf(':');
  if (split <= 0) return null;
  const rootSessionId = rest.slice(0, split);
  const rootClientId = rest.slice(split + 1);
  if (!SESSION_PART.test(rootSessionId) || !CLIENT_PART.test(rootClientId)) return null;
  return { rootSessionId, rootClientId };
}

export type { BotDmThreadSummary } from '@cindy/maker-shared';
