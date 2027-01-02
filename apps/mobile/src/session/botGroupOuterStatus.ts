import type { ChatGroupNotificationMode } from '@cindy/maker-shared/botGroupChat';
import { resolveTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { isRemoteResourceUnread } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';

export interface MobileBotGroupOuterState {
  notificationMode: ChatGroupNotificationMode;
  unreadCount: number | undefined;
  unread: boolean;
  mentioned: boolean;
  ordinaryUnreadCount: number;
  mutedUnread: boolean;
  mutedMode: 'none' | 'mentions' | null;
  status: TeammateStatus;
}

export function resolveMobileBotGroupOuterState(
  row: HostedRemoteCollectionItem,
  userId: string,
  online: boolean,
): MobileBotGroupOuterState {
  const mainUnread = isRemoteResourceUnread(
    userId,
    row.host.deviceId,
    row.item.ref.id,
    row.item.display.lastReplyAt,
    row.lastReplySequence,
  );
  const unreadCount = row.chatUnread
    ? (mainUnread ? row.chatUnread.count : row.chatUnread.threadCount)
    : mainUnread ? 1 : undefined;
  const rawUnread = unreadCount !== undefined ? unreadCount > 0 : mainUnread;
  const rawMentioned = Boolean(
    rawUnread
      && row.chatUnread
      && (mainUnread ? row.chatUnread.mentioned : row.chatUnread.threadMentioned),
  );
  const notificationMode: ChatGroupNotificationMode = row.notificationMode ?? 'all';

  if (notificationMode === 'none') {
    return {
      notificationMode,
      unreadCount,
      unread: false,
      mentioned: false,
      ordinaryUnreadCount: 0,
      mutedUnread: false,
      mutedMode: 'none',
      status: resolveTeammateStatus({ online, unread: false }),
    };
  }

  if (notificationMode === 'mentions') {
    const mentioned = rawUnread && rawMentioned;
    return {
      notificationMode,
      unreadCount,
      unread: mentioned,
      mentioned,
      ordinaryUnreadCount: 0,
      mutedUnread: rawUnread && !rawMentioned,
      mutedMode: mentioned ? null : 'mentions',
      status: resolveTeammateStatus({ online, unread: mentioned }),
    };
  }

  const ordinaryUnreadCount = rawUnread && !rawMentioned ? Math.max(1, unreadCount ?? 1) : 0;
  return {
    notificationMode,
    unreadCount,
    unread: rawUnread,
    mentioned: rawMentioned,
    ordinaryUnreadCount,
    mutedUnread: false,
    mutedMode: null,
    status: resolveTeammateStatus({ online, unread: rawUnread }),
  };
}
