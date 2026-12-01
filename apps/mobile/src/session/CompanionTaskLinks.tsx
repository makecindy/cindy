/**
 * Teammate chat task references (mirrors Desktop BotStartedTasks.tsx):
 * - CompanionStartedTasksFooter: "↳ Started <task> › · Running" lines under the reply that started them.
 * - CompanionStartedTasksCard: standalone pill row when a turn started tasks with no reply yet.
 * - CompanionTaskLetterPill + CompanionTaskLetterOpen: incoming reply from another task folded into
 *   a single left-aligned pill instead of a right-aligned user bubble.
 */
import { useCallback, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ChevronDown, ChevronRight, CornerDownLeft, CornerDownRight } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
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

import type { MobileBotStartedTask, MobileLinkedTaskStatus } from './companionStartedTasks';
import { useLinkedSessionStatus, useLinkedSessionTitle } from './remoteSessionStore';

const TEAMMATE_COLLECTION_ID = 'teammates';
const ROW_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 6 } as const;
const NOOP_SUBSCRIBE = () => () => undefined;

const STATUS_LABEL_KEY: Record<MobileLinkedTaskStatus, string> = {
  running: 'message.botStartedTasks.status.running',
  'needs-action': 'message.botStartedTasks.status.needsAction',
  error: 'message.botStartedTasks.status.error',
  idle: 'message.botStartedTasks.status.idle',
};

function resolveTarget(sessionId: string | undefined, hostDeviceId: string | undefined) {
  const target = parseSourceSessionTarget(sessionId);
  if (!target) return null;
  return {
    sessionId: target.sessionId,
    deviceId: target.deviceId ?? hostDeviceId,
  };
}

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

/** Live title of a task referenced from a teammate chat: buddy name -> live task title -> snapshot fallback. */
export function useMobileLinkedTaskTitle(
  sessionId: string | undefined,
  hostDeviceId: string | undefined,
  fallback: string | null,
): string {
  const { t } = useTranslation();
  const resolved = resolveTarget(sessionId, hostDeviceId);
  const buddyName = useCachedBuddyName(resolved?.sessionId, resolved?.deviceId);
  const liveTitle = useLinkedSessionTitle(resolved?.sessionId, resolved?.deviceId);
  return buddyName || liveTitle || fallback || t('message.botStartedTasks.untitled');
}

function LinkedTaskStatusText({
  sessionId,
  hostDeviceId,
}: {
  sessionId: string;
  hostDeviceId?: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const resolved = resolveTarget(sessionId, hostDeviceId);
  const status = useLinkedSessionStatus(resolved?.sessionId, resolved?.deviceId);
  if (!status) return null;
  const dotColor = status === 'needs-action'
    ? colors.statusAwaiting
    : status === 'error'
      ? colors.statusError
      : null;
  return (
    <View style={styles.statusInline} testID="companion.startedTaskStatus">
      <Text style={styles.statusText}>·</Text>
      {dotColor ? <View style={[styles.statusDot, { backgroundColor: dotColor }]} /> : null}
      <Text numberOfLines={1} style={styles.statusText}>
        {t(STATUS_LABEL_KEY[status])}
      </Text>
    </View>
  );
}

function StartedTaskFooterRow({
  task,
  hostDeviceId,
  onOpenSession,
}: {
  task: MobileBotStartedTask;
  hostDeviceId?: string;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const title = useMobileLinkedTaskTitle(task.sessionId, hostDeviceId, task.title);
  const canOpen = Boolean(onOpenSession && parseSourceSessionTarget(task.sessionId));
  const verb = t(task.created ? 'message.botStartedTasks.startedOne' : 'message.botStartedTasks.handedToOne');

  const content = (
    <>
      <CornerDownRight
        color={colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.thin}
        style={styles.leadingIcon}
      />
      <Text numberOfLines={1} style={styles.footerVerb}>
        {verb}
      </Text>
      <View style={styles.footerTitleCluster}>
        <Text numberOfLines={1} style={styles.footerTitle}>
          {title}
        </Text>
        {canOpen ? (
          <ChevronRight
            color={colors.textTertiary}
            size={iconSize.sm}
            strokeWidth={iconStroke.thin}
            style={styles.trailingIcon}
          />
        ) : null}
      </View>
      <LinkedTaskStatusText sessionId={task.sessionId} hostDeviceId={hostDeviceId} />
    </>
  );

  if (!canOpen) {
    return (
      <View style={styles.footerRow} testID="companion.startedTaskRow">
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityLabel={t('message.botStartedTasks.open', { title })}
      accessibilityRole="button"
      hitSlop={ROW_HIT_SLOP}
      onPress={() => onOpenSession!(task.sessionId)}
      style={({ pressed }) => [styles.footerRow, pressed && styles.pressed]}
      testID="companion.startedTaskRow"
    >
      {content}
    </Pressable>
  );
}

/**
 * Foot of the companion reply that started or handed work to tasks:
 * one compact line per task ("↳ Started <task> › · Running").
 */
export function CompanionStartedTasksFooter({
  tasks,
  hostDeviceId,
  onOpenSession,
}: {
  tasks: readonly MobileBotStartedTask[];
  hostDeviceId?: string;
  onOpenSession?: (sessionId: string) => void;
}) {
  const styles = useThemedStyles(makeStyles);
  if (tasks.length === 0) return null;
  return (
    <View style={styles.footerContainer} testID="companion.startedTasksFooter">
      {tasks.map((task) => (
        <StartedTaskFooterRow
          key={task.sessionId}
          task={task}
          hostDeviceId={hostDeviceId}
          onOpenSession={onOpenSession}
        />
      ))}
    </View>
  );
}

function StartedTaskChip({
  task,
  hostDeviceId,
  onOpenSession,
}: {
  task: MobileBotStartedTask;
  hostDeviceId?: string;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const { selected: wallpaper } = useWallpaper();
  const styles = useThemedStyles(makeStyles);
  const title = useMobileLinkedTaskTitle(task.sessionId, hostDeviceId, task.title);
  const canOpen = Boolean(onOpenSession && parseSourceSessionTarget(task.sessionId));
  const pillFill = wallpaper !== 'none'
    ? {
        backgroundColor: wallpaperRaisedFill(colors.surfaceChip, mode),
        borderColor: colors.borderTranslucent,
        borderWidth: StyleSheet.hairlineWidth,
      }
    : undefined;

  const content = (
    <>
      <CornerDownRight
        color={colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.thin}
        style={styles.leadingIcon}
      />
      <Text numberOfLines={1} style={styles.pillTitle}>
        {title}
      </Text>
      <LinkedTaskStatusText sessionId={task.sessionId} hostDeviceId={hostDeviceId} />
      {canOpen ? (
        <ChevronRight
          color={colors.textTertiary}
          size={iconSize.sm}
          strokeWidth={iconStroke.thin}
          style={styles.trailingIcon}
        />
      ) : null}
    </>
  );

  if (!canOpen) {
    return (
      <View style={[styles.pill, pillFill]} testID="companion.startedTaskChip">
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityLabel={t('message.botStartedTasks.open', { title })}
      accessibilityRole="button"
      hitSlop={ROW_HIT_SLOP}
      onPress={() => onOpenSession!(task.sessionId)}
      style={({ pressed }) => [styles.pill, pillFill, pressed && styles.pressed]}
      testID="companion.startedTaskChip"
    >
      {content}
    </Pressable>
  );
}

/** Standalone row for a companion turn whose started tasks have no visible reply yet. */
export function CompanionStartedTasksCard({
  tasks,
  hostDeviceId,
  onOpenSession,
}: {
  tasks: readonly MobileBotStartedTask[];
  hostDeviceId?: string;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  if (tasks.length === 0) return null;
  const heading = t(
    tasks.some((task) => task.created)
      ? 'message.botStartedTasks.started'
      : 'message.botStartedTasks.handedTo',
  );
  return (
    <View style={styles.standaloneContainer} testID="companion.startedTasksCard">
      <Text style={styles.standaloneHeading}>{heading}</Text>
      <View style={styles.chipWrap}>
        {tasks.map((task) => (
          <StartedTaskChip
            key={task.sessionId}
            task={task}
            hostDeviceId={hostDeviceId}
            onOpenSession={onOpenSession}
          />
        ))}
      </View>
    </View>
  );
}

/**
 * A message another task sent back into a teammate chat, folded to a single left-aligned pill:
 * "↵ <task> replied <first line> ›". Tap expands the full reply below.
 */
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
  const { colors, mode } = useTheme();
  const { selected: wallpaper } = useWallpaper();
  const styles = useThemedStyles(makeStyles);
  const title = useMobileLinkedTaskTitle(senderSessionId, hostDeviceId, senderTitle);
  const showPreview = !expanded && preview.length > 0;
  const pillFill = wallpaper !== 'none'
    ? {
        backgroundColor: wallpaperRaisedFill(colors.surfaceChip, mode),
        borderColor: colors.borderTranslucent,
        borderWidth: StyleSheet.hairlineWidth,
      }
    : undefined;

  return (
    <Pressable
      accessibilityLabel={t('message.botTaskLetter.toggle', { title })}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      hitSlop={ROW_HIT_SLOP}
      onPress={onToggle}
      style={({ pressed }) => [styles.pill, styles.letterPill, pillFill, pressed && styles.pressed]}
      testID="companion.taskLetterPill"
    >
      <CornerDownLeft
        color={colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.thin}
        style={styles.leadingIcon}
      />
      <Text
        numberOfLines={1}
        style={[styles.pillTitle, showPreview && styles.letterTitleBounded]}
      >
        {title}
      </Text>
      <Text numberOfLines={1} style={styles.pillMuted}>
        {t('message.botTaskLetter.replied')}
      </Text>
      {showPreview ? (
        <Text numberOfLines={1} style={styles.letterPreview}>
          {preview}
        </Text>
      ) : null}
      {expanded ? (
        <ChevronDown
          color={colors.textTertiary}
          size={iconSize.sm}
          strokeWidth={iconStroke.thin}
          style={styles.trailingIcon}
        />
      ) : (
        <ChevronRight
          color={colors.textTertiary}
          size={iconSize.sm}
          strokeWidth={iconStroke.thin}
          style={styles.trailingIcon}
        />
      )}
    </Pressable>
  );
}

/** Opens the task a letter came from, shown beneath the expanded letter body. */
export function CompanionTaskLetterOpen({
  senderSessionId,
  onOpenSession,
}: {
  senderSessionId?: string;
  onOpenSession?: (sessionId: string) => void;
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
      onPress={() => onOpenSession(senderSessionId)}
      style={({ pressed }) => [styles.openTaskButton, pressed && styles.pressed]}
      testID="companion.taskLetterOpen"
    >
      <Text style={styles.openTaskText}>{t('message.botTaskLetter.openTask')}</Text>
      <ChevronRight
        color={colors.textTertiary}
        size={iconSize.sm}
        strokeWidth={iconStroke.thin}
        style={styles.trailingIcon}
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
    footerVerb: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    footerTitleCluster: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 1,
      gap: 2,
      minWidth: 0,
    },
    footerTitle: {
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
    letterPill: {
      maxWidth: '100%',
    },
    pillTitle: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    letterTitleBounded: {
      flexShrink: 0,
      maxWidth: '45%',
    },
    pillMuted: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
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
    statusText: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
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
    leadingIcon: {
      flexShrink: 0,
    },
    trailingIcon: {
      flexShrink: 0,
    },
    pressed: {
      opacity: 0.72,
    },
  });
