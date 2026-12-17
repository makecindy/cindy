import { resolveTeammateStatus, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { TeammateStatusDot } from './TeammateStatusDot';
import { useSyncExternalStore, type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import { resolveChatRowPreview } from '@/chat/chatServerClient';
import { useAuth } from '@/auth/AuthContext';
import { isRemoteResourceUnread, subscribeRemoteResourceCache, remoteResourceCacheRevision } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { BotGroupDuoAvatar, useBotGroupIdentities } from './BotGroupAvatars';
import { botGroupPictureFromAvatar } from '@cindy/maker-shared/botGroupChat';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { botGroupMemberLinks } from './botGroupRemote';
import { CompanionListRow } from './CompanionListRow';
import { parseMobileMarkdownInlines } from './messageMarkdown';

export const OFFLINE_AVATAR_OPACITY = 0.45;

export function BotGroupListRow({ row, online, active, last = false, pinned = false, statusOverride, trailingAction, onPress, onLongPress, onTogglePin }: {
  row: HostedRemoteCollectionItem;
  online: boolean;
  active?: boolean;
  last?: boolean;
  pinned?: boolean;
  statusOverride?: TeammateStatus;
  trailingAction?: ReactNode;
  onPress(): void;
  onLongPress?(): void;
  onTogglePin?(): void;
}) {
  const { t, i18n } = useTranslation();
  const identityFor = useBotGroupIdentities(row.host.deviceId);
  const { user } = useAuth();
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const display = row.item.display;
  const mainUnread = isRemoteResourceUnread(user?.id ?? '', row.host.deviceId, row.item.ref.id, display.lastReplyAt, row.lastReplySequence);
  const unreadCount = row.chatUnread ? mainUnread ? row.chatUnread.count : row.chatUnread.threadCount : undefined;
  const unread = unreadCount !== undefined ? unreadCount > 0 : mainUnread;
  const mentioned = row.chatUnread && (mainUnread ? row.chatUnread.mentioned : row.chatUnread.threadMentioned);
  const title = resolveRemoteText(display.title, i18n.language);
  const rawPreview = display.preview !== undefined || row.chatPreview ? resolveChatRowPreview(row, i18n.language) : '';
  const preview = rawPreview ? parseMobileMarkdownInlines(rawPreview)
    .map((inline) => inline.type === 'image' ? inline.alt : inline.text).join('').replace(/\s+/g, ' ').trim() : '';
  const summary = preview || t(!row.host.deviceId && display.preview === undefined ? 'groupChat.server.previewUnavailable' : 'groupChat.list.noMessages');
  const activity = display.teammateActivity?.phase === 'needs-interaction'
    ? display.teammateActivity
    : undefined;
  const baseStatus = resolveTeammateStatus({ online, unread, activities: [activity] });
  const status = statusOverride ?? baseStatus;
  const avatarStatus: TeammateStatus = status === 'unread' && unreadCount !== undefined ? 'idle' : status;
  const members = botGroupMemberLinks(row.item, i18n.language).map((member) =>
    identityFor(member.botId, member.label, row.groupMembers?.find(identity => identity.botId === member.botId)));
  const timestamp = display.timestamp;
  const isExternal = display.badges?.some((badge) => badge.tone === 'external') === true;
  const offline = online ? '' : t('devices.resources.hostOffline');
  const pinActionLabel = t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin');
  return <CompanionListRow
    testID={`botGroups.item.${row.host.deviceId}.${row.item.ref.id}`}
    accessibilityLabel={[title, pinned ? t('devices.companions.pinned') : '', isExternal ? t('groupChat.externalBadge') : '', unread ? t('devices.companions.unread') : '', mentioned ? t('groupChat.thread.mentioned') : '', status !== 'idle' ? t(`devices.companions.avatarStatus.${status}`) : '', offline, summary]
      .filter(Boolean).join(', ')}
    accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: pinActionLabel }] : undefined}
    onAccessibilityAction={onTogglePin ? (event) => {
      if (event.nativeEvent.actionName === 'togglePin') onTogglePin();
    } : undefined}
    avatar={<View>
      <View style={offline ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
      <BotGroupDuoAvatar deviceId={row.host.deviceId} members={members} online={online} picture={{ name: title, url: botGroupPictureFromAvatar(display.avatar) }} />
      </View>
      <TeammateStatusDot status={avatarStatus} group mentioned={Boolean(mentioned) && unreadCount === undefined} active={active} />
    </View>}
    title={title}
    pinned={pinned}
    titleBadge={isExternal ? <BotGroupExternalBadge /> : undefined}
    trailing={{ kind: 'time', timestamp }}
    trailingAction={trailingAction}
    preview={offline ? `${offline} · ${summary}` : summary}
    previewTone={offline ? 'tertiary' : 'secondary'}
    unread={unread && unreadCount !== undefined}
    unreadCount={unreadCount}
    mentioned={mentioned}
    unreadLabel={t('devices.companions.unread')}
    active={active}
    disabled={!online}
    last={last}
    onPress={onPress}
    onLongPress={onLongPress} />;
}
