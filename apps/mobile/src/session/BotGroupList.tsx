import { type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import { TeammateStatusDot } from './TeammateStatusDot';
import { useSyncExternalStore, type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import { prefetchChatMessages } from '@/chat/chatMessageCache';
import { resolveChatRowPreview } from '@/chat/chatServerClient';
import { useAuth } from '@/auth/AuthContext';
import { subscribeRemoteResourceCache, remoteResourceCacheRevision } from '@/device-link/remoteResourceCache';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { BotGroupDuoAvatar, useBotGroupIdentities } from './BotGroupAvatars';
import { botGroupAvatarMembers } from './botGroupRemote';
import { botGroupPictureFromAvatar } from '@cindy/maker-shared/botGroupChat';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { resolveMobileBotGroupOuterState } from './botGroupOuterStatus';
import { CompanionListRow } from './CompanionListRow';
import { parseMobileMarkdownInlines } from './messageMarkdown';
import { useShownSelection } from './pendingOpen';

export const OFFLINE_AVATAR_OPACITY = 0.45;

export function BotGroupListRow({ row, online, active: selected, last = false, pinned = false, statusOverride, trailingAction, onPress, onLongPress, onTogglePin }: {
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
  const opens = { kind: 'group', id: row.item.ref.id, deviceId: row.host.deviceId } as const;
  const active = useShownSelection(selected, opens);
  const identityFor = useBotGroupIdentities(row.host.deviceId);
  const { user } = useAuth();
  useSyncExternalStore(subscribeRemoteResourceCache, remoteResourceCacheRevision);
  const display = row.item.display;
  const outer = resolveMobileBotGroupOuterState(row, user?.id ?? '', online);
  const { unreadCount, unread, mentioned, mutedMode } = outer;
  const title = resolveRemoteText(display.title, i18n.language);
  const rawPreview = display.preview !== undefined || row.chatPreview ? resolveChatRowPreview(row, i18n.language) : '';
  const preview = rawPreview ? parseMobileMarkdownInlines(rawPreview)
    .map((inline) => inline.type === 'image' ? inline.alt : inline.text).join('').replace(/\s+/g, ' ').trim() : '';
  const summary = preview || t(!row.host.deviceId && display.preview === undefined ? 'groupChat.server.previewUnavailable' : 'groupChat.list.noMessages');
  const status = statusOverride ?? outer.status;
  const avatarStatus: TeammateStatus = status === 'unread' && (unreadCount !== undefined || !mentioned) ? 'idle' : status;
  const mutedLabel = mutedMode ? t(`groupChat.settings.notifications.${mutedMode}`) : undefined;
  const members = botGroupAvatarMembers(row, i18n.language, identityFor);
  const timestamp = display.timestamp;
  const isExternal = display.badges?.some((badge) => badge.tone === 'external') === true;
  const offline = online ? '' : t('devices.resources.hostOffline');
  const pinActionLabel = t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin');
  return <CompanionListRow
    testID={`botGroups.item.${row.host.deviceId}.${row.item.ref.id}`}
    accessibilityLabel={[title, pinned ? t('devices.companions.pinned') : '', isExternal ? t('groupChat.externalBadge') : '', mutedLabel ?? '', unread ? t('devices.companions.unread') : '', mentioned ? t('groupChat.thread.mentioned') : '', status !== 'idle' ? t(`devices.companions.avatarStatus.${status}`) : '', offline, summary]
      .filter(Boolean).join(', ')}
    accessibilityActions={onTogglePin ? [{ name: 'togglePin', label: pinActionLabel }] : undefined}
    onAccessibilityAction={onTogglePin ? (event) => {
      if (event.nativeEvent.actionName === 'togglePin') onTogglePin();
    } : undefined}
    avatar={<View>
      <View style={offline ? { opacity: OFFLINE_AVATAR_OPACITY } : undefined}>
      <BotGroupDuoAvatar deviceId={row.host.deviceId} members={members} online={online} picture={{ name: title, url: botGroupPictureFromAvatar(display.avatar) }} />
      </View>
      <TeammateStatusDot status={avatarStatus} group mentioned={mentioned && unreadCount === undefined} active={active} />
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
    mutedLabel={mutedLabel}
    unreadLabel={t('devices.companions.unread')}
    active={active}
    selected={selected}
    opens={opens}
    disabled={!online}
    last={last}
    onPress={onPress}
    onPressIn={!row.host.deviceId && online ? () => prefetchChatMessages(row.item.ref.id) : undefined}
    onLongPress={onLongPress} />;
}
