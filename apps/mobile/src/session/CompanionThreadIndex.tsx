import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { Pin } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { compareDmTopics } from '@cindy/maker-shared';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { normalizeUnreadCount } from '@/device-link/unreadCount';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, type ThemeColors } from '@/theme';
import { useReadingThemedStyles } from '@/theme/useReadingStyles';
import { CompanionTime } from './CompanionListRow';
import { CompanionSheet } from './CompanionSheet';
import { parseMobileMarkdownInlines } from './messageMarkdown';
import { unreadCountLabel } from './teammateUnread';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';
import { companionThreadRoute } from './companionThreadRoute';
import { remoteSessionStore } from './remoteSessionStore';
import { TopicRenameMenu } from './TopicRenameMenu';
import type { RemoteSession } from './types';

export interface ProfileSession {
  id: string;
  role: string;
  status: string;
  threadRoot?: { rootSessionId: string; rootClientId: string } | null;
  unreadCount?: number;
  lastMessagePreview?: string | null;
  lastMessageAt?: number | null;
}

const hasTopicState = ({ unreadCount, lastMessagePreview, lastMessageAt }: ProfileSession) =>
  unreadCount !== undefined || lastMessagePreview !== undefined || lastMessageAt !== undefined;
export const topicUnread = (thread: ProfileSession) => normalizeUnreadCount(thread.unreadCount) ?? 0;
const topicMessageAt = ({ lastMessageAt }: ProfileSession) =>
  typeof lastMessageAt === 'number' && Number.isFinite(new Date(lastMessageAt).getTime()) ? lastMessageAt : undefined;

export const isTopic = (row: ProfileSession) => row.role === 'thread' && row.status === 'active' && !!row.threadRoot;

type PinnedAt = (sessionId: string) => string | null;
const neverPinned: PinnedAt = () => null;

function companionTopics(sessions: readonly ProfileSession[], pinnedAt: PinnedAt): ProfileSession[] {
  const order = (row: ProfileSession) => ({ pinnedAt: pinnedAt(row.id), unread: topicUnread(row) > 0, at: topicMessageAt(row) ?? 0 });
  return sessions.filter(isTopic).sort((a, b) => compareDmTopics(order(a), order(b)));
}

export function companionTopicUnreadCount(sessions: readonly ProfileSession[]): number {
  return sessions.reduce((total, row) => isTopic(row) ? total + topicUnread(row) : total, 0);
}

function TopicRow({ deviceId, thread, pinned, knownTitle, online, onSelect }: {
  deviceId: string; thread: ProfileSession; pinned: boolean; knownTitle?: string; online: boolean; onSelect(task: RemoteSession): void;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useReadingThemedStyles(makeStyles);
  const task = useRemoteCompanionQuery<RemoteSession>(deviceId, 'local-db:sessions:get', [thread.id]);
  const session = task.value;
  const available = online && task.online && !task.error && session?.id === thread.id && session.source === 'bot' && session.status === 'active';
  const rawPreview = typeof thread.lastMessagePreview === 'string' ? thread.lastMessagePreview : '';
  const preview = useMemo(() => parseMobileMarkdownInlines(rawPreview)
    .map(inline => inline.type === 'image' ? inline.alt : inline.text).join('').replace(/\s+/g, ' ').trim(), [rawPreview]);
  const pin = pinned ? <Pin size={iconSize.sm} strokeWidth={iconStroke.regular} color={colors.textTertiary} fill={colors.textTertiary} /> : null;
  const pinnedLabel = pinned ? t('session.menu.chipPinned') : '';
  return <TopicRenameMenu deviceId={deviceId} session={session} writable={available} pinned={pinned} testID={`companion.topic.menu.${thread.id}`}>
    {({ title: topicTitle, onLongPress }) => {
      const title = (topicTitle ?? knownTitle?.trim()) || t('groupChat.thread.title');
      const select = () => { if (available) onSelect({ ...session, title: topicTitle ?? session.title }); };
      if (hasTopicState(thread)) {
        const unread = topicUnread(thread);
        const messageAt = topicMessageAt(thread);
        return <Pressable accessibilityRole="button" disabled={!available} style={styles.row} onPress={select} onLongPress={onLongPress} testID={`companion.topic.${thread.id}`}
          accessibilityLabel={[title, pinnedLabel, unread > 0 ? t('devices.detail.badge.unread', { count: unread }) : '', preview,
            messageAt === undefined ? '' : new Date(messageAt).toLocaleString(i18n.language)].filter(Boolean).join(', ')}>
          <View style={styles.titleRow}>
            <Text numberOfLines={1} style={[styles.title, styles.titleFill, unread > 0 && styles.titleUnread]}>{title}</Text>
            {unread > 0 ? <View style={styles.unread} testID="companion.topicUnread">
              <View style={styles.unreadDot} />
              <Text style={styles.unreadCount}>{unreadCountLabel(unread)}</Text>
            </View> : null}
            {messageAt === undefined ? null : <CompanionTime iso={new Date(messageAt).toISOString()} />}
          </View>
          {preview || pin ? <View style={styles.previewRow}>
            <Text numberOfLines={1} style={[styles.preview, styles.titleFill]}>{preview}</Text>
            {pin ? <View testID={`companion.topicPinned.${thread.id}`}>{pin}</View> : null}
          </View> : null}
        </Pressable>;
      }
      return <Pressable accessibilityRole="button" disabled={!available} style={styles.row} testID={`companion.topic.${thread.id}`}
        accessibilityLabel={pinned ? `${title}, ${pinnedLabel}` : undefined} onPress={select} onLongPress={onLongPress}>
        <Text numberOfLines={2} style={styles.title}>{title}</Text>
        {pin ? <View style={styles.previewRow}>
          <Text style={[styles.meta, styles.titleFill]}>{session?.updatedAt ? new Date(session.updatedAt).toLocaleDateString() : ''}</Text>
          <View testID={`companion.topicPinned.${thread.id}`}>{pin}</View>
        </View> : session?.updatedAt && <Text style={styles.meta}>{new Date(session.updatedAt).toLocaleDateString()}</Text>}
      </Pressable>;
    }}
  </TopicRenameMenu>;
}

export function CompanionThreadIndex({ deviceId, deviceName, botId, sessions, pinnedAt = neverPinned, titleOf, online, visible, onClose, onCoverChange }: {
  deviceId: string; deviceName: string; botId: string; sessions: readonly ProfileSession[]; pinnedAt?: PinnedAt; titleOf?: (sessionId: string) => string | undefined; online: boolean; visible: boolean; onClose(): void;
  onCoverChange?(covering: boolean): void;
}) {
  const { t } = useTranslation();
  const styles = useReadingThemedStyles(makeStyles);
  const router = useRouter();
  const focused = useIsFocused();
  const listed = useMemo(() => visible ? companionTopics(sessions, pinnedAt)
    .map(thread => ({ thread, pinned: pinnedAt(thread.id) !== null, title: titleOf?.(thread.id) })) : null, [visible, sessions, pinnedAt, titleOf]);
  const [rows, setRows] = useState(listed);
  if (listed && rows !== listed) setRows(listed);
  const selection = useRef<{ thread: ProfileSession; owner: ReturnType<typeof getMobileAuthOwner> } | null>(null);
  useLayoutEffect(() => () => { selection.current = null; }, [deviceId, botId, focused, online]);
  const leaving = useRef(false);
  useEffect(() => () => onCoverChange?.(false), [onCoverChange]);
  useEffect(() => {
    if (!visible) return;
    leaving.current = false;
    onCoverChange?.(true);
  }, [visible, onCoverChange]);
  useEffect(() => {
    if (!focused || !leaving.current) return;
    leaving.current = false;
    onCoverChange?.(false);
  }, [focused, onCoverChange]);
  return <CompanionSheet visible={visible} onClose={onClose} initialSnap="full" title={t('groupChat.thread.indexTitle')}
    onClosed={() => {
      setRows(null);
      const selected = selection.current;
      selection.current = null;
      if (!selected || !focused || !online || !isMobileAuthOwnerCurrent(selected.owner)
        || !selected.thread.threadRoot) { onCoverChange?.(false); return; }
      leaving.current = true;
      router.push(companionThreadRoute(deviceId, deviceName, botId, selected.thread.id,
        selected.thread.threadRoot.rootSessionId, selected.thread.threadRoot.rootClientId));
    }}>
    {rows?.map(({ thread, pinned, title }) => <TopicRow key={thread.id} deviceId={deviceId} thread={thread} pinned={pinned} knownTitle={title} online={online && visible} onSelect={task => {
      selection.current = { thread, owner: getMobileAuthOwner() };
      if (focused && online) remoteSessionStore.upsertDeviceSession(deviceId, deviceName, task);
      onClose();
    }} />)}
    {rows?.length === 0 && <View style={styles.row}><Text style={styles.meta}>
      {t('groupChat.thread.indexEmptySearch')}
    </Text></View>}
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs },
  title: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  titleFill: { flex: 1, minWidth: 0 },
  titleUnread: { fontWeight: fontWeight.medium },
  unread: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  unreadDot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: colors.botUnread },
  unreadCount: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'] },
  previewRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  preview: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  meta: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
