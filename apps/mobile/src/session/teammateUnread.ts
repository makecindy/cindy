import type { RemoteResourceDisplay } from '@cindy/device-link';
import { isRemoteResourceUnread } from '@/device-link/remoteResourceCache';

export interface TeammateUnread {
  unread: boolean;
  count?: number;
}

export const hasTopicUnread = (display: RemoteResourceDisplay): boolean => (display.topicUnreadCount ?? 0) > 0;

export type TeammateUnreadFields = Pick<RemoteResourceDisplay, 'lastReplyAt' | 'lastReadAt' | 'unreadCount' | 'topicUnreadCount'>;

export function teammateUnread(userId: string, deviceId: string, botId: string,
  { lastReplyAt, lastReadAt, unreadCount, topicUnreadCount }: TeammateUnreadFields): TeammateUnread {
  const newHere = isRemoteResourceUnread(userId, deviceId, botId, lastReplyAt);
  if (unreadCount === undefined && topicUnreadCount === undefined) return { unread: newHere };
  const main = !newHere ? 0 : unreadCount === undefined || (!unreadCount && !lastReadAt) ? 1 : unreadCount;
  const count = main + (topicUnreadCount ?? 0);
  return { unread: count > 0, count };
}

export const isTopicLatest = (display: RemoteResourceDisplay): boolean =>
  !!display.topicPreview && display.topicTimestamp !== undefined;

export const teammateLatestAt = (display: RemoteResourceDisplay): number | undefined =>
  isTopicLatest(display) ? display.topicTimestamp : display.timestamp;

export const unreadCountLabel = (count: number): string => (count > 99 ? '99+' : String(count));

export const companionReadThrough = <T>(companionChat: boolean, topicsCovering: boolean, markReadThrough: T): T | undefined =>
  companionChat && !topicsCovering ? markReadThrough : undefined;
