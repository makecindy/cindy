import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ChevronDown, ChevronRight, CornerDownLeft, CornerDownRight, Timer } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer, resolveRemoteText } from '@cindy/device-link';
import { ORCA_DISPATCH_NAME_LIMIT, truncateOrcaDispatchName, resolveOrcaDispatchTargets, type OrcaDispatchWorkerRef } from '@cindy/maker-shared/orca-team';
import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';

import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import {
  cachedBotIdForSession,
  cachedBotItem,
  subscribeRemoteResourceCache,
} from '@/device-link/remoteResourceCache';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from '@/theme/tokens';
import { useWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';

import { orcaDispatchBlockId, type MobileBotStartedTask, type MobileLinkedTaskStatus } from './companionStartedTasks';
import { useLinkedSession, useLinkedTasksAttention } from './remoteSessionStore';
import { useFoldableExpandedState } from './expandedBlockMemory';
import { parseSessionDeepLinkUrl } from './sessionLinks';

const TEAMMATE_COLLECTION_ID = 'teammates';
const ROW_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 6 } as const;
const NOOP_SUBSCRIBE = () => () => undefined;

const STATUS_LABEL_KEY: Record<MobileLinkedTaskStatus, string> = {
  running: 'message.botStartedTasks.status.running',
  'needs-action': 'message.botStartedTasks.status.needsAction',
  error: 'message.botStartedTasks.status.error',
  idle: 'message.botStartedTasks.status.idle',
};

function useCachedBuddyName(sessionId: string | undefined, deviceId: string | undefined): string | null {
  const { user } = useAuth();
  const { i18n } = useTranslation();
  const userId = user?.id ?? '';
  const read = useCallback(() => {
    if (!userId || !deviceId || !sessionId) return null;
    const botId = cachedBotIdForSession(userId, TEAMMATE_COLLECTION_ID, deviceId, sessionId);
    const bot = botId ? cachedBotItem(userId, TEAMMATE_COLLECTION_ID, deviceId, botId) : null;
    const name = bot ? resolveRemoteText(bot.display.title, i18n.language).trim() : '';
    return name || null;
  }, [deviceId, i18n.language, sessionId, userId]);
  const enabled = Boolean(userId && deviceId && sessionId);
  return useSyncExternalStore(enabled ? subscribeRemoteResourceCache : NOOP_SUBSCRIBE, read, read);
}

function useTaskReference(target: { sessionId: string; deviceId?: string | null } | null,
  hostDeviceId: string | undefined, fallback: string | null, showStatus: boolean) {
  const { t } = useTranslation();
  const deviceId = target?.deviceId ?? hostDeviceId;
  const buddyName = useCachedBuddyName(target?.sessionId, deviceId);
  const { title, status } = useLinkedSession(target?.sessionId, deviceId, showStatus);
  return { title: buddyName || title || fallback || t('message.botStartedTasks.untitled'), status };
}

function taskStatusDotColor(status: MobileLinkedTaskStatus, colors: ThemeColors): string | null {
  if (status === 'needs-action') return colors.statusAwaiting;
  return status === 'error' ? colors.statusError : null;
}

export function useStartedTasksAttention(tasks: readonly MobileBotStartedTask[], hostDeviceId: string | undefined) {
  const { t } = useTranslation();
  const targets = useMemo(() => isSharedTaskPeer(hostDeviceId ?? '') ? [] : tasks.flatMap(task => {
    const target = parseSessionDeepLinkUrl(task.sessionId) ?? parseSourceSessionTarget(task.sessionId);
    return target ? [{ sessionId: target.sessionId, deviceId: target.deviceId ?? hostDeviceId }] : [];
  }), [tasks, hostDeviceId]);
  const status = useLinkedTasksAttention(targets);
  return status && { status, label: t(STATUS_LABEL_KEY[status]) };
}

export function TaskAttentionDot({ status }: { status: 'needs-action' | 'error' }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return <View testID="companion.taskAttentionDot"
    style={[styles.statusDot, { backgroundColor: taskStatusDotColor(status, colors)! }]} />;
}

function LinkedTaskStatusText({ status }: { status: MobileLinkedTaskStatus | null }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!status) return null;
  const dotColor = taskStatusDotColor(status, colors);
  return (
    <View style={styles.statusInline} testID="companion.startedTaskStatus">
      <Text style={styles.muted}>·</Text>
      {dotColor ? <View style={[styles.statusDot, { backgroundColor: dotColor }]} /> : null}
      <Text numberOfLines={1} style={styles.muted}>
        {t(STATUS_LABEL_KEY[status])}
      </Text>
    </View>
  );
}

type TaskNavigation = {
  orcaWorkers?: readonly OrcaDispatchWorkerRef[];
  hostDeviceId?: string;
  onOpenSession?: (id: string) => void;
  onOpenOrcaWorker?: (sessionId: string) => void;
  onOpenSessionLink?: (url: string) => void;
};

function useWallpaperPillFill() {
  const { colors, mode } = useTheme();
  const { selected, appearance: paperAppearance } = useWallpaper();
  return selected === 'none' ? undefined : {
    backgroundColor: wallpaperRaisedFill(colors.surfaceChip, mode, paperAppearance),
    borderColor: colors.borderTranslucent,
    borderWidth: StyleSheet.hairlineWidth,
  };
}

function StartedTaskRow({ task, standalone, hostDeviceId, onOpenSession, onOpenSessionLink }: TaskNavigation & {
  task: MobileBotStartedTask; standalone: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const fill = useWallpaperPillFill();
  const link = parseSessionDeepLinkUrl(task.sessionId);
  const target = link ?? parseSourceSessionTarget(task.sessionId);
  const open = target && (link ? onOpenSessionLink : onOpenSession);
  const { title, status } = useTaskReference(target, hostDeviceId, task.title, true);
  const chevron = open && <ChevronRight color={colors.textTertiary} size={iconSize.sm}
    strokeWidth={iconStroke.thin} style={styles.icon} />;
  const label = <Text numberOfLines={1} style={styles.title}>{title}</Text>;
  const content = (
    <>
      <CornerDownRight color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.thin} style={styles.icon} />
      {standalone ? label : <>
        <Text numberOfLines={1} style={styles.muted}>
          {t(task.created ? 'message.botStartedTasks.startedOne' : 'message.botStartedTasks.handedToOne')}
        </Text>
        <View style={styles.footerTitleCluster}>{label}{chevron}</View>
      </>}
      <LinkedTaskStatusText status={status} />
      {standalone && chevron}
    </>
  );
  const style = standalone ? [styles.pill, fill] : styles.footerRow;
  const testID = standalone ? 'companion.startedTaskChip' : 'companion.startedTaskRow';
  if (!open) return <View testID={testID} style={style}>{content}</View>;
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={t('message.botStartedTasks.open', { title })}
      onPress={() => open(task.sessionId)} hitSlop={ROW_HIT_SLOP}
      style={({ pressed }) => [style, pressed && styles.pressed]}>
      {content}
    </Pressable>
  );
}

function OrcaDispatchLine({ tasks, orcaWorkers, hostDeviceId, messageKey, onOpenSession, onOpenOrcaWorker, onOpenSessionLink }: TaskNavigation & {
  tasks: readonly MobileBotStartedTask[]; messageKey?: string;
}) {
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [expanded, toggleExpanded] = useFoldableExpandedState(
    messageKey ? orcaDispatchBlockId(accountGeneration, hostDeviceId, messageKey) : null, false,
  );
  const targets = resolveOrcaDispatchTargets(tasks, orcaWorkers ?? []);
  const named = targets.flatMap(target => target.title ? [{ ...target, title: target.title }] : []);
  const unnamed = targets.length - named.length;
  const canExpand = named.length > ORCA_DISPATCH_NAME_LIMIT;
  const visible = expanded ? named : named.slice(0, ORCA_DISPATCH_NAME_LIMIT);
  const showUnnamed = unnamed > 0 && (!canExpand || expanded);
  const buttonLabel = expanded ? t('message.botStartedTasks.orcaCollapse') : t('message.botStartedTasks.orcaMore', { count: targets.length });
  return (
    <View testID="companion.orcaDispatchLine" style={styles.orcaLine}>
      <CornerDownRight color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.thin} />
      <Text style={styles.orcaSentence}>
        {t('message.botStartedTasks.orcaHandedTo')}{' '}
        {visible.map(({ key, title, sessionId }, index) => {
          const open = sessionId && (parseSessionDeepLinkUrl(sessionId) ? onOpenSessionLink
            : (orcaWorkers?.some(worker => worker.sessionId === sessionId) ? onOpenOrcaWorker ?? onOpenSession : onOpenSession));
          return <Text key={key}>
            <Text style={styles.orcaWorkerName}
              accessibilityRole={open ? 'link' : undefined}
              accessibilityLabel={open ? t('message.botStartedTasks.open', { title }) : title}
              onPress={open && sessionId ? () => open(sessionId) : undefined}>
              {truncateOrcaDispatchName(title)}
            </Text>
            {index < visible.length - 1 && t('message.botStartedTasks.orcaSeparator')}
          </Text>;
        })}
        {showUnnamed && <>{visible.length > 0 && t('message.botStartedTasks.orcaAnd')}{t('message.botStartedTasks.orcaUnnamed', { count: unnamed })}</>}
        {canExpand && <> <Text accessibilityRole="button" accessibilityLabel={buttonLabel}
          accessibilityState={{ expanded }} aria-expanded={expanded} onPress={toggleExpanded}>
          {buttonLabel}{!expanded && ' ›'}
        </Text></>}
      </Text>
    </View>
  );
}

export function CompanionStartedTasks({ tasks, standalone = false, messageKey, ...navigation }: TaskNavigation & {
  tasks: readonly MobileBotStartedTask[]; standalone?: boolean; messageKey?: string;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  if (tasks.length === 0 || isSharedTaskPeer(navigation.hostDeviceId ?? '')) return null;
  const legacy = tasks.filter(task => !task.orcaDispatch);
  const workers = tasks.filter(task => task.orcaDispatch);
  const rows = legacy.map(task => <StartedTaskRow key={task.sessionId} task={task} standalone={standalone} {...navigation} />);
  if (!standalone) return <View style={styles.footerContainer} testID="companion.startedTasksFooter">
    {rows}
    {workers.length > 0 && <OrcaDispatchLine tasks={workers} messageKey={messageKey} {...navigation} />}
  </View>;
  if (!legacy.length) return null;
  return (
    <View style={styles.standaloneContainer} testID="companion.startedTasksCard">
      <Text style={styles.standaloneHeading}>
        {t(legacy.some(task => task.created) ? 'message.botStartedTasks.started' : 'message.botStartedTasks.handedTo')}
      </Text>
      <View style={styles.chipWrap}>{rows}</View>
    </View>
  );
}

export function SessionOriginBanner({
  origin,
  hostDeviceId,
  onOpenSession,
}: {
  origin: { sessionId: string; title?: string; messageClientId?: string } | null | undefined;
  hostDeviceId?: string;
  onOpenSession?: (sessionId: string, focusClientId?: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const fill = useWallpaperPillFill();
  const target = parseSourceSessionTarget(origin?.sessionId);
  const { title } = useTaskReference(target, hostDeviceId, origin?.title ?? null, false);
  if (!origin || !target || isSharedTaskPeer(hostDeviceId ?? '')) return null;
  const untitled = t('message.botStartedTasks.untitled');
  const named = Boolean(origin.title?.trim()) || title !== untitled;
  const label = named
    ? t('devices.list.a11y.createdByTaskNamed', { title })
    : t('devices.list.a11y.createdByTask');
  const content = (
    <>
      <CornerDownRight color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.thin} style={styles.icon} />
      <Text numberOfLines={1} style={styles.originText}>{label}</Text>
      {onOpenSession ? (
        <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.thin} style={styles.icon} />
      ) : null}
    </>
  );
  return (
    <View style={styles.originBannerRow}>
      {onOpenSession ? (
        <Pressable
          accessibilityLabel={label}
          accessibilityRole="button"
          hitSlop={ROW_HIT_SLOP}
          onPress={() => {
            if (origin.messageClientId) onOpenSession(origin.sessionId, origin.messageClientId);
            else onOpenSession(origin.sessionId);
          }}
          style={({ pressed }) => [styles.pill, fill, pressed && styles.pressed]}
          testID="session.originBanner"
        >
          {content}
        </Pressable>
      ) : (
        <View style={[styles.pill, fill]} testID="session.originBanner">
          {content}
        </View>
      )}
    </View>
  );
}

export function AutomationRequestPill({
  label,
  expanded,
  idText,
  onToggle,
  onToggleId,
}: {
  label: string;
  expanded: boolean;
  idText?: string;
  onToggle: () => void;
  onToggleId?: () => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const pillFill = useWallpaperPillFill();
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <Pressable
      accessibilityHint={idText || undefined}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      hitSlop={ROW_HIT_SLOP}
      onLongPress={onToggleId}
      onPress={onToggle}
      style={({ pressed }) => [
        styles.automationTrigger,
        pillFill && styles.automationTriggerWallpaper,
        pillFill,
        pressed && styles.pressed,
      ]}
      testID="message.automationRequestPill"
    >
      <Timer
        color={colors.textTertiary}
        size={iconSize.xs}
        strokeWidth={iconStroke.thin}
        style={styles.icon}
      />
      <Text numberOfLines={1} style={styles.automationLabel}>
        {label}
      </Text>
      <Chevron color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} style={styles.icon} />
    </Pressable>
  );
}

export function CompanionTaskLetterPill({
  senderSessionId,
  senderTitle,
  hostDeviceId,
  preview,
  expanded,
  onToggle,
}: {
  senderSessionId?: string;
  senderTitle: string | null;
  hostDeviceId?: string;
  preview: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { title } = useTaskReference(parseSourceSessionTarget(senderSessionId), hostDeviceId, senderTitle, false);
  const showPreview = !expanded && preview.length > 0;
  const pillFill = useWallpaperPillFill();
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <Pressable
      accessibilityLabel={t('message.botTaskLetter.toggle', { title })}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      hitSlop={ROW_HIT_SLOP}
      onPress={onToggle}
      style={({ pressed }) => [styles.pill, pillFill, pressed && styles.pressed]}
      testID="companion.taskLetterPill"
    >
      <CornerDownLeft
        color={colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.thin}
        style={styles.icon}
      />
      <Text
        numberOfLines={1}
        style={[styles.title, showPreview && styles.letterTitleBounded]}
      >
        {title}
      </Text>
      <Text numberOfLines={1} style={styles.muted}>
        {t('message.botTaskLetter.replied')}
      </Text>
      {showPreview ? (
        <Text numberOfLines={1} style={styles.letterPreview}>
          {preview}
        </Text>
      ) : null}
      <Chevron color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.thin} style={styles.icon} />
    </Pressable>
  );
}

export function CompanionTaskLetterOpen({
  senderSessionId,
  senderMessageClientId,
  onOpenSession,
}: {
  senderSessionId?: string;
  senderMessageClientId?: string;
  onOpenSession?: (sessionId: string, focusClientId?: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!senderSessionId || !onOpenSession || !parseSourceSessionTarget(senderSessionId)) {
    return null;
  }
  return (
    <Pressable
      accessibilityRole="button"
      hitSlop={ROW_HIT_SLOP}
      onPress={() => {
        if (senderMessageClientId) onOpenSession(senderSessionId, senderMessageClientId);
        else onOpenSession(senderSessionId);
      }}
      style={({ pressed }) => [styles.openTaskButton, pressed && styles.pressed]}
      testID="companion.taskLetterOpen"
    >
      <Text style={styles.openTaskText}>{t('message.botTaskLetter.openTask')}</Text>
      <ChevronRight
        color={colors.textTertiary}
        size={iconSize.sm}
        strokeWidth={iconStroke.thin}
        style={styles.icon}
      />
    </Pressable>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    footerContainer: {
      gap: spacing.xs,
      marginTop: spacing.xs,
    },
    footerRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: 6,
      minHeight: 28,
      minWidth: 0,
    },
    orcaLine: {
      alignItems: 'flex-start',
      flexDirection: 'row',
      gap: 6,
    },
    orcaSentence: {
      flex: 1,
      minWidth: 0,
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    orcaWorkerName: {
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    footerTitleCluster: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 1,
      gap: 2,
      minWidth: 0,
    },
    title: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    standaloneContainer: {
      gap: spacing.sm,
      marginVertical: spacing.xs,
    },
    standaloneHeading: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    chipWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
    },
    pill: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: 6,
      maxWidth: '100%',
      minHeight: 32,
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
    },
    letterTitleBounded: {
      flexShrink: 0,
      maxWidth: '45%',
    },
    muted: {
      color: colors.textSecondary, flexShrink: 0,
      fontSize: typeScale.footnote, lineHeight: lineHeight.caption,
    },
    letterPreview: {
      color: colors.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    statusInline: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 0,
      gap: spacing.xs,
    },
    statusDot: {
      borderRadius: radius.pill,
      height: 6,
      width: 6,
    },
    openTaskButton: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      flexDirection: 'row',
      gap: 2,
      minHeight: 28,
      paddingVertical: spacing.xs,
    },
    openTaskText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    originBannerRow: {
      alignItems: 'flex-start',
      paddingBottom: spacing.xs,
      paddingHorizontal: spacing.lg,
    },
    originText: {
      color: colors.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    automationTrigger: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      flexDirection: 'row',
      gap: 4,
      maxWidth: '100%',
      minHeight: 20,
      minWidth: 0,
    },
    automationTriggerWallpaper: {
      borderRadius: radius.micro,
      paddingHorizontal: 6,
      paddingVertical: 2,
    },
    automationLabel: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    icon: {
      flexShrink: 0,
    },
    pressed: {
      opacity: 0.72,
    },
  });
