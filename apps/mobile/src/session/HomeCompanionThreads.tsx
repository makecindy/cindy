import { useState } from 'react';
import { Pressable } from 'react-native';
import { MessageSquare } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import type { BotDmThreadSummary } from '@cindy/maker-shared';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { isRemoteResourcesUnsupported } from '@/device-link/remoteResourcesUnsupported';
import { iconSize, iconStroke, useTheme } from '@/theme';
import { DimmingPressable } from './HomeReadingRow';
import { TaskRowAge, useTeammateTaskStyles, animateExpandToggle } from './HomeTeammateTasks';
import { PendingOpenFill } from './PendingOpenFill';
import type { RemoteSession } from './types';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';

const PREVIEW_COUNT = 3;
const PAGE_SIZE = 8;

interface CompanionThreadProps {
  deviceId: string;
  active: boolean;
  refreshKey: number;
  onOpen(session: RemoteSession, thread: BotDmThreadSummary): void;
}

function CompanionTopicRow({ deviceId, thread, active, refreshKey, onOpen }: CompanionThreadProps & {
  thread: BotDmThreadSummary;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useTeammateTaskStyles();
  const query = useRemoteCompanionQuery<RemoteSession>(deviceId, 'local-db:sessions:get',
    [thread.sessionId], { active, refreshKey });
  const session = query.value;
  if (session && (session.id !== thread.sessionId || session.source !== 'bot' || session.status !== 'active')) return null;
  const title = session?.title?.trim() || t('groupChat.thread.title');
  const pending = !session && !query.error && !query.missing;
  const label = pending ? t('devices.resources.loading')
    : query.error || !session ? t('devices.resources.retry') : title;
  return (
    <DimmingPressable
      accessibilityRole="button"
      accessibilityLabel={session && !query.error ? `${t('groupChat.thread.title')}, ${title}` : label}
      disabled={!active || !query.online || pending}
      onPress={() => session && !query.error ? onOpen(session, thread) : query.refresh()}
      style={styles.nestedRow}
      testID={`home.teammateThread.${thread.sessionId}`}
    >
      <PendingOpenFill kind="task" id={thread.sessionId} deviceId={deviceId} style={styles.pendingFill} />
      <MessageSquare size={iconSize.md} color={colors.textTertiary} strokeWidth={iconStroke.regular} />
      <Text numberOfLines={1} style={styles.taskTitle}>
        {label}
      </Text>
      <TaskRowAge timestampMs={thread.lastReplyAt ?? thread.createdAt} />
    </DimmingPressable>
  );
}

export function HomeCompanionThreads({ botId, rootSessionId, hasTasks, ...props }: CompanionThreadProps & {
  botId: string;
  rootSessionId: string;
  hasTasks: boolean;
}) {
  const { t } = useTranslation();
  const styles = useTeammateTaskStyles();
  const [limit, setLimit] = useState(PREVIEW_COUNT);
  const query = useRemoteCompanionQuery<BotDmThreadSummary[]>(props.deviceId, 'local-db:bots:dm-thread:list',
    [{ botId, rootSessionId }], { active: props.active, refreshKey: props.refreshKey });
  if (!query.online) return null;
  if (query.error && isRemoteResourcesUnsupported(query.cause)) {
    return hasTasks ? null : <Text style={styles.moreTasksText}>{t('groupChat.thread.unavailableTitle')}</Text>;
  }
  if (query.error || (query.value !== null && !Array.isArray(query.value))) return (
    <Pressable accessibilityRole="button" onPress={query.refresh} style={styles.moreTasksRow}>
      <Text style={styles.moreTasksText}>{t('devices.resources.loadFailed')} · {t('devices.resources.retry')}</Text>
    </Pressable>
  );
  const topics = query.value?.filter(thread => thread?.rootSessionId === rootSessionId
    && thread.rootClientId && thread.sessionId && thread.sessionId !== rootSessionId && thread.replyCount > 0)
    .sort((a, b) => (b.lastReplyAt ?? b.createdAt) - (a.lastReplyAt ?? a.createdAt));
  if (!topics?.length) return hasTasks ? null : (
    <Text style={styles.moreTasksText}>{t(query.value ? 'devices.resources.emptyTitle' : 'devices.resources.loading')}</Text>
  );
  return (
    <>
      {topics.slice(0, limit).map(thread => <CompanionTopicRow key={thread.sessionId} {...props} thread={thread} />)}
      {topics.length > PREVIEW_COUNT && (
        <Pressable
          accessibilityRole="button"
          testID={`home.teammateThreadsMore.${botId}`}
          onPress={() => {
            animateExpandToggle();
            setLimit(limit < topics.length ? limit + PAGE_SIZE : PREVIEW_COUNT);
          }}
          style={({ pressed }) => [styles.moreTasksRow, pressed && mobileInteractionStyles.pressed]}
        >
          <Text style={styles.moreTasksText}>
            {t(limit < topics.length ? 'devices.glance.showMore' : 'devices.glance.showLess')}
          </Text>
        </Pressable>
      )}
    </>
  );
}
