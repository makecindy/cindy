import { useRef } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import type { BotDmThreadSummary } from '@cindy/maker-shared';
import { Text } from '@/components/AppText';
import { spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { CompanionSheet } from './CompanionSheet';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';
import { companionThreadRoute } from './companionThreadRoute';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteSession } from './types';

function TopicRow({ deviceId, thread, onSelect }: {
  deviceId: string; thread: BotDmThreadSummary; onSelect(task: RemoteSession): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  // The existing reader batches task titles, including on hosts whose topic summaries omit titles.
  const task = useRemoteCompanionQuery<RemoteSession>(deviceId, 'local-db:sessions:get', [thread.sessionId]);
  const session = task.value;
  const available = task.online && !task.error && session?.id === thread.sessionId && session.source === 'bot' && session.status === 'active';
  return <Pressable accessibilityRole="button" disabled={!available} style={styles.row}
    onPress={() => { if (available) onSelect(session); }}>
    <Text numberOfLines={2} style={styles.title}>{session?.title || t('groupChat.thread.title')}</Text>
    <Text style={styles.meta}>{t('groupChat.thread.replyCount', { count: thread.replyCount })}</Text>
  </Pressable>;
}

export function CompanionThreadIndex({ deviceId, deviceName, botId, sessionId, visible, onClose }: {
  deviceId: string; deviceName: string; botId: string; sessionId: string; visible: boolean; onClose(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const focused = useIsFocused();
  const list = useRemoteCompanionQuery<BotDmThreadSummary[]>(deviceId, 'local-db:bots:dm-thread:list',
    [{ botId, rootSessionId: sessionId }], { active: visible });
  const selection = useRef<{ task: RemoteSession; thread: BotDmThreadSummary } | null>(null);
  const rows = (list.value ?? []).filter(row => row.rootSessionId === sessionId)
    .sort((a, b) => (b.lastReplyAt ?? b.createdAt) - (a.lastReplyAt ?? a.createdAt));
  return <CompanionSheet visible={visible} onClose={onClose} initialSnap="full" title={t('groupChat.thread.indexTitle')}
    onClosed={() => {
      const selected = selection.current;
      selection.current = null;
      if (!selected || !focused || !list.online || list.error) return;
      remoteSessionStore.upsertDeviceSession(deviceId, deviceName, selected.task);
      router.push(companionThreadRoute(deviceId, deviceName, botId, selected.task.id, sessionId, selected.thread.rootClientId));
    }}>
    {visible && rows.map(thread => <TopicRow key={thread.sessionId} deviceId={deviceId} thread={thread} onSelect={task => {
      selection.current = { task, thread };
      onClose();
    }} />)}
    {rows.length === 0 && <View style={styles.row}>{list.error || !list.online
      ? <Text accessibilityRole="alert" style={styles.meta}>{t('groupChat.thread.openFailed')}</Text>
      : list.value ? <Text style={styles.meta}>{t('groupChat.thread.indexEmptySearch')}</Text> : <ActivityIndicator />}</View>}
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs },
  title: { color: colors.textPrimary, fontSize: typeScale.body },
  meta: { color: colors.textSecondary, fontSize: typeScale.footnote },
});
