import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { normalizeUnreadCount } from '@/device-link/unreadCount';
import { fontWeight, lineHeight, radius, spacing, typeScale, type ThemeColors } from '@/theme';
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
const topicUnread = (thread: ProfileSession) => normalizeUnreadCount(thread.unreadCount) ?? 0;
const topicMessageAt = ({ lastMessageAt }: ProfileSession) =>
  typeof lastMessageAt === 'number' && Number.isFinite(new Date(lastMessageAt).getTime()) ? lastMessageAt : undefined;

const isTopic = (row: ProfileSession) => row.role === 'thread' && row.status === 'active' && !!row.threadRoot;

function companionTopics(sessions: readonly ProfileSession[]): ProfileSession[] {
  const topics = sessions.filter(isTopic);
  if (!topics.some(hasTopicState)) return topics;
  return topics.sort((a, b) => Number(topicUnread(b) > 0) - Number(topicUnread(a) > 0)
    || (topicMessageAt(b) ?? 0) - (topicMessageAt(a) ?? 0));
}

export function companionTopicUnreadCount(sessions: readonly ProfileSession[]): number {
  return sessions.reduce((total, row) => isTopic(row) ? total + topicUnread(row) : total, 0);
}

function TopicRow({ deviceId, thread, online, onSelect }: {
  deviceId: string; thread: ProfileSession; online: boolean; onSelect(task: RemoteSession): void;
}) {
  const { t, i18n } = useTranslation();
  const styles = useReadingThemedStyles(makeStyles);
  const task = useRemoteCompanionQuery<RemoteSession>(deviceId, 'local-db:sessions:get', [thread.id]);
  const session = task.value;
  const available = task.online && !task.error && session?.id === thread.id && session.source === 'bot' && session.status === 'active';
  const rawPreview = typeof thread.lastMessagePreview === 'string' ? thread.lastMessagePreview : '';
  const preview = useMemo(() => parseMobileMarkdownInlines(rawPreview)
    .map(inline => inline.type === 'image' ? inline.alt : inline.text).join('').replace(/\s+/g, ' ').trim(), [rawPreview]);
  return <TopicRenameMenu deviceId={deviceId} session={session} writable={online && available} testID={`companion.topic.menu.${thread.id}`}>
    {({ title: topicTitle, onLongPress }) => {
      const title = topicTitle || t('groupChat.thread.title');
      const select = () => {
        if (available) {
          onSelect({
            ...session,
            title: topicTitle ?? session.title,
            ...(topicTitle ? { titleSource: session.titleSource === 'auto' ? 'auto' : 'user' } : {}),
          });
        }
      };
      if (hasTopicState(thread)) {
        const unread = topicUnread(thread);
        const messageAt = topicMessageAt(thread);
        return <Pressable accessibilityRole="button" disabled={!available} style={styles.row} onPress={select} onLongPress={onLongPress} testID={`companion.topic.${thread.id}`}
          accessibilityLabel={[title, unread > 0 ? t('devices.detail.badge.unread', { count: unread }) : '', preview,
            messageAt === undefined ? '' : new Date(messageAt).toLocaleString(i18n.language)].filter(Boolean).join(', ')}>
          <View style={styles.titleRow}>
            <Text numberOfLines={1} style={[styles.title, styles.titleFill, unread > 0 && styles.titleUnread]}>{title}</Text>
            {unread > 0 ? <View style={styles.unread} testID="companion.topicUnread">
              <View style={styles.unreadDot} />
              <Text style={styles.unreadCount}>{unreadCountLabel(unread)}</Text>
            </View> : null}
            {messageAt === undefined ? null : <CompanionTime iso={new Date(messageAt).toISOString()} />}
          </View>
          {preview ? <Text numberOfLines={1} style={styles.preview}>{preview}</Text> : null}
        </Pressable>;
      }
      return <Pressable accessibilityRole="button" disabled={!available} style={styles.row} testID={`companion.topic.${thread.id}`}
        onPress={select} onLongPress={onLongPress}>
        <Text numberOfLines={2} style={styles.title}>{title}</Text>
        {session?.updatedAt && <Text style={styles.meta}>{new Date(session.updatedAt).toLocaleDateString()}</Text>}
      </Pressable>;
    }}
  </TopicRenameMenu>;
}

export function CompanionThreadIndex({ deviceId, deviceName, botId, sessions, online, visible, onClose, onCoverChange }: {
  deviceId: string; deviceName: string; botId: string; sessions: readonly ProfileSession[]; online: boolean; visible: boolean; onClose(): void;
  onCoverChange?(covering: boolean): void;
}) {
  const { t } = useTranslation();
  const styles = useReadingThemedStyles(makeStyles);
  const router = useRouter();
  const focused = useIsFocused();
  const rows = useMemo(() => visible ? companionTopics(sessions) : [], [visible, sessions]);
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
      const selected = selection.current;
      selection.current = null;
      if (!selected || !focused || !online || !isMobileAuthOwnerCurrent(selected.owner)
        || !selected.thread.threadRoot) { onCoverChange?.(false); return; }
      leaving.current = true;
      router.push(companionThreadRoute(deviceId, deviceName, botId, selected.thread.id,
        selected.thread.threadRoot.rootSessionId, selected.thread.threadRoot.rootClientId));
    }}>
    {visible && rows.map(thread => <TopicRow key={thread.id} deviceId={deviceId} thread={thread} online={online} onSelect={task => {
      selection.current = { thread, owner: getMobileAuthOwner() };
      if (focused && online) remoteSessionStore.upsertDeviceSession(deviceId, deviceName, task);
      onClose();
    }} />)}
    {visible && rows.length === 0 && <View style={styles.row}><Text style={styles.meta}>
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
  preview: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  meta: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
