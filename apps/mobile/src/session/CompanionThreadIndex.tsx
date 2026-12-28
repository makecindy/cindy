import { useLayoutEffect, useRef } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { lineHeight, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { CompanionSheet } from './CompanionSheet';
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
}

function TopicRow({ deviceId, thread, online, onSelect }: {
  deviceId: string; thread: ProfileSession; online: boolean; onSelect(task: RemoteSession): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const task = useRemoteCompanionQuery<RemoteSession>(deviceId, 'local-db:sessions:get', [thread.id]);
  const session = task.value;
  const available = task.online && !task.error && session?.id === thread.id && session.source === 'bot' && session.status === 'active';
  return <TopicRenameMenu deviceId={deviceId} session={session} writable={online && available} testID={`companion.topic.menu.${thread.id}`}>
    {({ title, onLongPress }) => <Pressable accessibilityRole="button" disabled={!available} style={styles.row}
      onPress={() => { if (available) onSelect(session); }} onLongPress={onLongPress}>
      <Text numberOfLines={2} style={styles.title}>{title || t('groupChat.thread.title')}</Text>
      {session?.updatedAt && <Text style={styles.meta}>{new Date(session.updatedAt).toLocaleDateString()}</Text>}
    </Pressable>}
  </TopicRenameMenu>;
}

export function CompanionThreadIndex({ deviceId, deviceName, botId, sessions, online, visible, onClose }: {
  deviceId: string; deviceName: string; botId: string; sessions: readonly ProfileSession[]; online: boolean; visible: boolean; onClose(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const focused = useIsFocused();
  const rows = sessions.filter(row => row.role === 'thread' && row.status === 'active' && row.threadRoot);
  const selection = useRef<{ task: RemoteSession; thread: ProfileSession; owner: ReturnType<typeof getMobileAuthOwner> } | null>(null);
  useLayoutEffect(() => () => { selection.current = null; }, [deviceId, botId, focused, online]);
  return <CompanionSheet visible={visible} onClose={onClose} initialSnap="full" title={t('groupChat.thread.indexTitle')}
    onClosed={() => {
      const selected = selection.current;
      selection.current = null;
      if (!selected || !focused || !online || !isMobileAuthOwnerCurrent(selected.owner)
        || !selected.thread.threadRoot) return;
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, selected.task);
      router.push(companionThreadRoute(deviceId, deviceName, botId, selected.task.id,
        selected.thread.threadRoot.rootSessionId, selected.thread.threadRoot.rootClientId));
    }}>
    {visible && rows.map(thread => <TopicRow key={thread.id} deviceId={deviceId} thread={thread} online={online} onSelect={task => {
      selection.current = { task, thread, owner: getMobileAuthOwner() };
      onClose();
    }} />)}
    {rows.length === 0 && <View style={styles.row}><Text style={styles.meta}>
      {t('groupChat.thread.indexEmptySearch')}
    </Text></View>}
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs },
  title: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  meta: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
