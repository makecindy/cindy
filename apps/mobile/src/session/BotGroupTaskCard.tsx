import { ArrowUpRight, ChevronRight, CornerDownRight, ListTodo } from 'lucide-react-native';
import { Linking, Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import type {
  BotGroupLiveTaskItem,
  BotGroupLiveTaskState,
  BotGroupMessageView,
  BotGroupProcessRef,
  BotGroupStartedTaskRef,
  BotGroupTaskCardView,
} from '@cindy/maker-shared/botGroupChat';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { CompanionTaskCard } from './CompanionMessageCard';
import { useLinkedSession } from './remoteSessionStore';

const PRIVATE_STATUS_LABEL = {
  running: 'message.botStartedTasks.status.running',
  'needs-action': 'message.botStartedTasks.status.needsAction',
  error: 'message.botStartedTasks.status.error',
  idle: 'message.botStartedTasks.status.idle',
} as const;

type CompactTaskStatus = keyof typeof PRIVATE_STATUS_LABEL;

function liveTaskStateToCompactStatus(state: BotGroupLiveTaskState): CompactTaskStatus {
  if (state === 'waiting') return 'needs-action';
  if (state === 'failed') return 'error';
  return state;
}

function BotGroupCompactLiveTaskCard({
  task,
  hostDeviceId,
}: {
  task: NonNullable<BotGroupMessageView['liveTask']>;
  hostDeviceId?: string;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const targetDeviceId = task.deviceId || hostDeviceId || '';
  const canOpen = Boolean(task.openable && targetDeviceId);
  const liveOverlay = Boolean(canOpen && (task.state === 'running' || task.state === 'waiting'));
  const { title: liveTitle, status: liveStatus } = useLinkedSession(task.taskId, targetDeviceId || undefined, liveOverlay);
  const title = (liveOverlay ? liveTitle : null) || task.title || t('groupChat.task.untitled');
  const status = (liveOverlay ? liveStatus : null) ?? liveTaskStateToCompactStatus(task.state);
  const statusLabel = t(PRIVATE_STATUS_LABEL[status]);
  const dotColor = status === 'needs-action'
    ? colors.statusAwaiting
    : status === 'error'
      ? colors.statusError
      : null;
  const open = () => {
    if (!canOpen) return;
    router.push({ pathname: '/sessions/[sessionId]', params: { sessionId: task.taskId, deviceId: targetDeviceId } });
  };
  const body = (
    <>
      <CornerDownRight size={iconSize.sm} color={colors.textTertiary} />
      <Text numberOfLines={1} style={styles.privateTitle}>{title}</Text>
      <View style={styles.statusInline}>
        <Text style={styles.state}>·</Text>
        {dotColor ? <View style={[styles.statusDot, { backgroundColor: dotColor }]} /> : null}
        <Text numberOfLines={1} style={styles.state}>{statusLabel}</Text>
      </View>
      {canOpen ? <ChevronRight size={iconSize.sm} color={colors.textTertiary} /> : null}
    </>
  );
  if (canOpen) {
    return (
      <Pressable
        testID="botGroup.liveTask"
        accessibilityRole="button"
        accessibilityLabel={`${title} · ${statusLabel}`}
        onPress={open}
        style={({ pressed }) => [styles.privateCard, pressed && styles.prPressed]}
      >
        {body}
      </Pressable>
    );
  }
  return (
    <View style={styles.privateCard} testID="botGroup.liveTask" accessibilityLabel={`${title} · ${statusLabel}`}>
      {body}
    </View>
  );
}

export function BotGroupLiveTaskCard({
  task,
  hostDeviceId,
}: {
  task: NonNullable<BotGroupMessageView['liveTask']>;
  hostDeviceId?: string;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  if (task.presentation === 'compact') {
    return <BotGroupCompactLiveTaskCard task={task} hostDeviceId={hostDeviceId} />;
  }
  const title = task.title || t('groupChat.task.untitled');
  const status = [task.requesterName ? t('groupChat.task.askedBy', { requester: task.requesterName }) : '',
    t(`groupChat.task.live.${task.state}`), task.summary].filter(Boolean).join(' · ');
  const targetDeviceId = task.deviceId || hostDeviceId || '';
  const canOpen = Boolean(task.openable && targetDeviceId);
  const open = () => {
    if (!canOpen) return;
    router.push({ pathname: '/sessions/[sessionId]', params: { sessionId: task.taskId, deviceId: targetDeviceId } });
  };
  const body = (
    <>
      <ListTodo size={iconSize.sm} color={colors.textTertiary} style={styles.icon} />
      <View style={styles.body}>
        <Text numberOfLines={2} style={styles.title}>{title}</Text>
        <Text numberOfLines={2} style={styles.state}>{status}</Text>
      </View>
      {canOpen ? <ChevronRight size={iconSize.sm} color={colors.textTertiary} style={styles.chevron} /> : null}
    </>
  );
  return (
    <View style={styles.card} testID="botGroup.liveTask" accessibilityLabel={`${title} · ${status}`}>
      {canOpen ? (
        <Pressable accessibilityRole="button" onPress={open} style={({ pressed }) => [styles.cardMain, pressed && styles.prPressed]}>
          {body}
        </Pressable>
      ) : (
        <View style={styles.cardMain}>{body}</View>
      )}
      {task.prUrl ? (
        <Pressable
          accessibilityRole="link"
          testID="botGroup.liveTask.pr"
          hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
          onPress={() => { void Linking.openURL(task.prUrl!).catch(() => undefined); }}
          style={({ pressed }) => [styles.pr, pressed && styles.prPressed]}
        >
          <Text style={styles.prText}>{t('groupChat.task.pr', { number: task.prUrl.split('/').pop() })}</Text>
          <ArrowUpRight size={iconSize.xs} color={colors.textSecondary} />
        </Pressable>
      ) : null}
    </View>
  );
}

function BotGroupPrivateTaskEntry({
  taskRef,
  hostDeviceId,
}: {
  taskRef: BotGroupStartedTaskRef;
  hostDeviceId?: string;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const deviceId = taskRef.deviceId || hostDeviceId || undefined;
  const { title: resolvedTitle, status } = useLinkedSession(taskRef.taskId, deviceId, true);
  const title = resolvedTitle || t('groupChat.task.untitled');
  const dotColor = status === 'needs-action'
    ? colors.statusAwaiting
    : status === 'error'
      ? colors.statusError
      : null;
  const open = () => {
    if (!deviceId) return;
    router.push({ pathname: '/sessions/[sessionId]', params: { sessionId: taskRef.taskId, deviceId } });
  };
  return (
    <Pressable
      testID="botGroup.privateTask"
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={!deviceId}
      onPress={open}
      style={({ pressed }) => [styles.privateCard, pressed && styles.prPressed]}
    >
      <CornerDownRight size={iconSize.sm} color={colors.textTertiary} />
      <Text numberOfLines={1} style={styles.privateTitle}>{title}</Text>
      {status ? (
        <View style={styles.statusInline}>
          <Text style={styles.state}>·</Text>
          {dotColor ? <View style={[styles.statusDot, { backgroundColor: dotColor }]} /> : null}
          <Text numberOfLines={1} style={styles.state}>{t(PRIVATE_STATUS_LABEL[status])}</Text>
        </View>
      ) : null}
      {deviceId ? <ChevronRight size={iconSize.sm} color={colors.textTertiary} /> : null}
    </Pressable>
  );
}

export function BotGroupMessageTasks({
  liveTasks,
  process,
  groupId,
  hostDeviceId,
}: {
  liveTasks?: readonly BotGroupLiveTaskItem[];
  process?: BotGroupProcessRef;
  groupId?: string;
  hostDeviceId?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const publicTasks = liveTasks ?? [];
  const publicIds = new Set(publicTasks.map(task => task.taskId));
  const privateTasks = (!groupId || !process || process.groupId === groupId)
    ? (process?.startedTasks ?? []).filter(ref => !publicIds.has(ref.taskId))
    : [];
  if (!publicTasks.length && !privateTasks.length) return null;
  const fallbackDeviceId = process?.deviceId || hostDeviceId;
  return (
    <View style={styles.stack} testID="botGroup.taskEntries">
      {publicTasks.map(task => (
        <BotGroupLiveTaskCard key={task.taskId} task={task} hostDeviceId={fallbackDeviceId} />
      ))}
      {privateTasks.map(taskRef => (
        <BotGroupPrivateTaskEntry key={taskRef.taskId} taskRef={taskRef} hostDeviceId={fallbackDeviceId} />
      ))}
    </View>
  );
}

export function BotGroupTaskCard({ task, owned, deviceId }: { task: BotGroupTaskCardView; owned: boolean; deviceId: string }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  if (owned && deviceId && task.meta.parentSessionId) {
    return <View testID="botGroup.task.live">
      <CompanionTaskCard deviceId={deviceId} parentSessionId={task.meta.parentSessionId} meta={task.meta} />
    </View>;
  }
  const state = t(`groupChat.task.state.${task.state}`);
  return <View style={styles.card} testID="botGroup.task" accessibilityLabel={`${task.title} · ${state}`}>
    <View style={styles.cardMain}>
      <ListTodo size={iconSize.sm} color={colors.textTertiary} style={styles.icon} />
      <View style={styles.body}>
        <Text numberOfLines={2} style={styles.title}>{task.title}</Text>
        <Text style={styles.state}>{state}</Text>
        {task.state === 'waiting' && task.summary ? <Text style={styles.summary}>{task.summary}</Text> : null}
      </View>
    </View>
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  stack: { gap: spacing.xs, alignSelf: 'stretch' },
  card: { flexDirection: 'column', gap: spacing.xs, alignSelf: 'stretch',
    backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  cardMain: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  privateCard: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, alignSelf: 'stretch', minHeight: 36,
    backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, paddingHorizontal: spacing.md, paddingVertical: spacing.xs },
  privateTitle: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  statusInline: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 },
  statusDot: { width: 6, height: 6, borderRadius: radius.pill },
  icon: { marginTop: 3 },
  chevron: { marginTop: 3 },
  body: { flex: 1, minWidth: 0, gap: 2 },
  title: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  state: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  summary: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  pr: { flexDirection: 'row', alignItems: 'center', gap: 2, alignSelf: 'flex-start', paddingLeft: iconSize.sm + spacing.sm },
  prPressed: { opacity: 0.6 },
  prText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
});
