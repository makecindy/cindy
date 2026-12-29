import { memo, useState, type ReactNode } from 'react';
import { LayoutAnimation, Pressable, StyleSheet, View } from 'react-native';
import { ChevronDown, ChevronRight, Circle, CircleCheck, Clock } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { formatRemoteSessionSidebarTime } from '@cindy/maker-shared/session-list';
import { TEAMMATE_AVATAR } from '@cindy/maker-shared/teammate-status';
import type { RemoteResource } from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  type ThemeColors,
} from '@/theme';
import { useReadingThemedStyles } from '@/theme/useReadingStyles';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useWallpaper } from '@/theme/wallpaper';
import { useMinuteNow } from '@/utils/useMinuteNow';
import {
  EMPTY_HOME_ACTIVE_SELECTION, isNestedTaskActive, resolveSidebarActiveFill, useHighlightedHomeSelection, type HomeActiveSelection,
} from './HomeActiveSelectionContext';
import { DimmingPressable } from './HomeReadingRow';
import { PendingOpenFill } from './PendingOpenFill';
import { useShownSelection } from './pendingOpen';
import { SessionRightSpinner } from './SessionRightSpinner';
import type {
  MobileTeammateTaskItem,
  MobileTeammateTaskStatus,
  MobileTeammateTasksSummary,
} from './teammateWorkspaceTasks';
import type { RemoteSession } from './types';

const MAX_NESTED_PREVIEW = 3;
const TASK_ROW_MIN_HEIGHT = 34;
const TASK_SUMMARY_MIN_HEIGHT = 32;
const MINI_AVATAR_SIZE = iconSize.lg;
const GLYPH_SLOT_SIZE = iconSize.md;
const PARTNER_ROW_AVATAR_SIZE = TEAMMATE_AVATAR.row;

function taskGroupName(session: RemoteSession): string | undefined {
  return session.createdBySession?.botId ? session.createdBySession.groupName?.trim() || undefined : undefined;
}

export function animateExpandToggle() {
  if (typeof LayoutAnimation?.configureNext === 'function' && LayoutAnimation.Presets?.easeInEaseOut) {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
  }
}

export function mobileTaskStatusLabelKey(
  status: Exclude<MobileTeammateTaskStatus, null>,
  unread?: boolean,
): string;
export function mobileTaskStatusLabelKey(
  status: MobileTeammateTaskStatus,
  unread?: boolean,
): string | null;
export function mobileTaskStatusLabelKey(
  status: MobileTeammateTaskStatus,
  unread = false,
): string | null {
  switch (status) {
    case 'error':
      return 'devices.companions.status.failed';
    case 'awaiting':
      return 'devices.companions.avatarStatus.awaiting';
    case 'running':
      return 'devices.list.a11y.running';
    case 'pending':
      return unread ? 'devices.glance.unread' : 'devices.glance.canContinue';
    case 'snoozed':
      return 'devices.list.menu.inbox.snoozed';
    case 'done':
      return 'devices.companions.avatarStatus.done';
    case null:
      return null;
  }
}

export const MobileTaskStatusGlyph = memo(function MobileTaskStatusGlyph({
  status,
  unread = false,
  size = iconSize.sm,
}: {
  status: MobileTeammateTaskStatus;
  unread?: boolean;
  size?: number;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useReadingThemedStyles(makeStyles);
  if (status === 'error') {
    return (
      <View style={styles.glyphSlot} testID="mobile.taskGlyph.error">
        <View style={[styles.statusDot, { backgroundColor: colors.statusError }]} />
      </View>
    );
  }
  if (status === 'awaiting') {
    return (
      <View style={styles.glyphSlot} testID="mobile.taskGlyph.awaiting">
        <View style={[styles.statusDot, { backgroundColor: colors.statusAwaiting }]} />
      </View>
    );
  }
  if (status === 'running') {
    return (
      <View style={styles.glyphSlot} testID="mobile.taskGlyph.running">
        <SessionRightSpinner testID="mobile.taskGlyph.runningSpinner" />
      </View>
    );
  }
  if (status === 'pending') {
    if (unread) {
      return (
        <View style={styles.glyphSlot} testID="mobile.taskGlyph.pendingUnread">
          <View
            accessibilityLabel={t('devices.glance.unread')}
            style={[styles.statusDot, { backgroundColor: colors.statusDone }]}
          />
        </View>
      );
    }
    return (
      <View style={styles.glyphSlot} testID="mobile.taskGlyph.pending">
        <Circle
          size={size}
          color={colors.textTertiary}
          strokeWidth={iconStroke.regular}
        />
      </View>
    );
  }
  if (status === 'snoozed') {
    return (
      <View style={styles.glyphSlot} testID="mobile.taskGlyph.snoozed">
        <Clock
          size={size}
          color={colors.textTertiary}
          strokeWidth={iconStroke.regular}
        />
      </View>
    );
  }
  return (
    <View style={styles.glyphSlot} testID="mobile.taskGlyph.done">
      <CircleCheck
        size={size}
        color={colors.statusDone}
        strokeWidth={iconStroke.regular}
      />
    </View>
  );
});

export const TaskRowAge = memo(function TaskRowAge({ timestampMs }: { timestampMs: number }) {
  const styles = useReadingThemedStyles(makeStyles);
  const { t } = useTranslation();
  const now = useMinuteNow();
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  const label = formatRemoteSessionSidebarTime(new Date(timestampMs).toISOString(), now, {
    translate: (key, fallback, values) =>
      t(key, { defaultValue: fallback, ...(values ?? {}) }),
  });
  return (
    <Text style={styles.age} numberOfLines={1}>
      {label}
    </Text>
  );
});

export function useTeammateTaskStyles() {
  return useReadingThemedStyles(makeStyles);
}

function useShownTaskSelection(selection: HomeActiveSelection, tasks: readonly MobileTeammateTaskItem[]): HomeActiveSelection {
  const current = tasks.find(({ session }) => isNestedTaskActive(selection, session))?.session;
  const shown = useShownSelection(!!current, { kind: 'task', id: current?.id ?? '', deviceId: current?.deviceLinkDeviceId });
  return shown ? selection : EMPTY_HOME_ACTIVE_SELECTION;
}

export const HomeTeammateNestedTasks = memo(function HomeTeammateNestedTasks({
  teammateKey,
  summary,
  expanded,
  lastPartner,
  onOpenTask,
  children,
}: {
  teammateKey: string;
  summary?: MobileTeammateTasksSummary;
  expanded: boolean;
  lastPartner: boolean;
  onOpenTask?(session: RemoteSession): void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const styles = useReadingThemedStyles(makeStyles);
  const wallpaper = useWallpaper();
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const activeSelection = useHighlightedHomeSelection();
  const activeFill = resolveSidebarActiveFill(colors, mode, wallpaper);
  const [showAll, setShowAll] = useState(false);

  const tasks = onOpenTask && summary ? summary.sidebarTasks : [];
  const selection = useShownTaskSelection(activeSelection, tasks);
  if ((!tasks.length && !children) || !expanded) return null;

  const visibleTasks = showAll ? tasks : tasks.slice(0, MAX_NESTED_PREVIEW);
  const hiddenCount = tasks.length - visibleTasks.length;
  const canToggleMore = tasks.length > MAX_NESTED_PREVIEW;

  return (
    <View
      testID={`home.teammateTasks.${teammateKey}`}
      style={[readingSurface, styles.nestedContainer, !lastPartner && styles.nestedDivider]}
    >
      {visibleTasks.map((item) => {
        const title = item.session.title?.trim() || t('devices.list.unnamedTitle');
        const groupName = taskGroupName(item.session);
        const statusLabelKey = mobileTaskStatusLabelKey(item.status, item.unreadDone);
        const statusLabel = statusLabelKey ? t(statusLabelKey) : null;
        const active = isNestedTaskActive(selection, item.session);
        return (
          <DimmingPressable
            key={`${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
            accessibilityRole="button"
            accessibilityLabel={[title, groupName, statusLabel].filter(Boolean).join(', ')}
            accessibilityState={activeSelection.highlightSidebarSelection ? { selected: isNestedTaskActive(activeSelection, item.session) } : undefined}
            onPress={() => onOpenTask?.(item.session)}
            style={[
              styles.nestedRow,
              activeSelection.highlightSidebarSelection && styles.sidebarTaskRow,
              active && { backgroundColor: activeFill },
            ]}
            testID={`home.teammateTask.${item.session.id}`}
          >
            <PendingOpenFill kind="task" id={item.session.id} deviceId={item.session.deviceLinkDeviceId} hidden={active} style={styles.pendingFill} />
            <MobileTaskStatusGlyph status={item.status} unread={item.unreadDone} />
            <Text
              numberOfLines={1}
              style={[
                styles.taskTitle,
                item.bucket === 'archived' && !active && styles.taskTitleDone,
                active && styles.taskTitleActive,
              ]}
            >
              {title}
            </Text>
            {groupName ? (
              <Text numberOfLines={1} style={styles.groupName}>
                {groupName}
              </Text>
            ) : null}
            <TaskRowAge timestampMs={item.activityAtMs} />
          </DimmingPressable>
        );
      })}
      {canToggleMore ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            showAll
              ? t('devices.glance.showLess')
              : `${t('devices.glance.showMore')} (${hiddenCount})`
          }
          onPress={() => {
            animateExpandToggle();
            setShowAll((value) => !value);
          }}
          style={({ pressed }) => [styles.moreTasksRow, pressed && mobileInteractionStyles.pressed]}
          testID={`home.teammateTasksMore.${teammateKey}`}
        >
          <Text style={styles.moreTasksText} numberOfLines={1}>
            {showAll
              ? t('devices.glance.showLess')
              : `${t('devices.glance.showMore')} (${hiddenCount})`}
          </Text>
        </Pressable>
      ) : null}
      {children}
    </View>
  );
});

export interface MobileStripPartnerTaskEntry {
  teammateKey: string;
  teammateName: string;
  deviceId: string;
  avatar: RemoteResource['display']['avatar'];
  online: boolean;
  item: MobileTeammateTaskItem;
}

export const HomeTeammatesStripActiveTasks = memo(function HomeTeammatesStripActiveTasks({
  entries,
  expanded,
  onToggleExpand,
  onOpenTask,
}: {
  entries: readonly MobileStripPartnerTaskEntry[];
  expanded: boolean;
  onToggleExpand(): void;
  onOpenTask(session: RemoteSession): void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const styles = useReadingThemedStyles(makeStyles);
  const wallpaper = useWallpaper();
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const activeSelection = useHighlightedHomeSelection();
  const activeFill = resolveSidebarActiveFill(colors, mode, wallpaper);
  const [showAll, setShowAll] = useState(false);
  const selection = useShownTaskSelection(activeSelection, entries.map(({ item }) => item));

  if (entries.length === 0) return null;

  const uniquePartnerCount = new Set(entries.map((entry) => entry.teammateKey)).size;
  const workingCount = entries.filter((entry) => entry.item.status === 'running').length;
  const hasError = entries.some((entry) => entry.item.status === 'error');
  const awaitingCount = entries.filter((entry) => entry.item.status === 'awaiting').length;
  const hasAwaiting = awaitingCount > 0;
  const hasUnreadDone = entries.some((entry) => entry.item.unreadDone);

  const summaryLabel = hasAwaiting
    ? t('devices.companions.needsResponse', { count: awaitingCount })
    : '';
  const toggleAccessibilityLabel = [
    summaryLabel || (expanded ? t('devices.companions.collapseNested') : t('devices.companions.expandNested')),
    hasError && t(mobileTaskStatusLabelKey('error')),
    workingCount > 0 && t(mobileTaskStatusLabelKey('running')),
    hasUnreadDone && t(mobileTaskStatusLabelKey('pending', true)),
  ].filter(Boolean).join(', ');

  const visibleEntries = showAll ? entries : entries.slice(0, MAX_NESTED_PREVIEW);
  const hiddenCount = entries.length - visibleEntries.length;
  const canToggleMore = entries.length > MAX_NESTED_PREVIEW;

  return (
    <View testID="home.teammatesStripTasks" style={[readingSurface, styles.stripTasksContainer]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={toggleAccessibilityLabel}
        onPress={onToggleExpand}
        style={({ pressed }) => [styles.stripHeaderRow, pressed && mobileInteractionStyles.pressed]}
        testID="home.teammatesStripTasksToggle"
      >
        <View style={styles.glyphSlot}>
          {expanded ? (
            <ChevronDown size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
          ) : (
            <ChevronRight size={iconSize.sm} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
          )}
        </View>
        <Text style={styles.stripHeaderText} numberOfLines={1}>
          {summaryLabel}
        </Text>
        {!expanded ? (
          <View style={styles.collapsedDots}>
            {hasError ? <View style={[styles.statusDot, { backgroundColor: colors.statusError }]} /> : null}
            {hasAwaiting ? <View style={[styles.statusDot, { backgroundColor: colors.statusAwaiting }]} /> : null}
            {workingCount > 0 ? (
              <SessionRightSpinner testID="home.teammatesStripTasksSpinner" />
            ) : null}
            {hasUnreadDone ? <View style={styles.unreadDot} /> : null}
          </View>
        ) : null}
      </Pressable>

      {expanded ? (
        <View>
          {visibleEntries.map((entry) => {
            const { item } = entry;
            const title = item.session.title?.trim() || t('devices.list.unnamedTitle');
            const groupName = taskGroupName(item.session);
            const statusLabelKey = mobileTaskStatusLabelKey(item.status, item.unreadDone);
            const statusLabel = statusLabelKey ? t(statusLabelKey) : null;
            const active = isNestedTaskActive(selection, item.session);
            return (
              <DimmingPressable
                key={`strip-task:${entry.teammateKey}:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                accessibilityRole="button"
                accessibilityLabel={[entry.teammateName, title, groupName, statusLabel].filter(Boolean).join(', ')}
                accessibilityState={activeSelection.highlightSidebarSelection ? { selected: isNestedTaskActive(activeSelection, item.session) } : undefined}
                onPress={() => onOpenTask(item.session)}
                style={[
                  styles.stripTaskRow,
                  activeSelection.highlightSidebarSelection && styles.sidebarTaskRow,
                  active && { backgroundColor: activeFill },
                ]}
                testID={`home.teammatesStripTask.${item.session.id}`}
              >
                <PendingOpenFill kind="task" id={item.session.id} deviceId={item.session.deviceLinkDeviceId} hidden={active} style={styles.pendingFill} />
                <MobileTaskStatusGlyph status={item.status} unread={item.unreadDone} />
                {uniquePartnerCount > 1 ? (
                  <RemoteCompanionAvatar
                    avatar={entry.avatar}
                    deviceId={entry.deviceId}
                    name={entry.teammateName}
                    online={entry.online}
                    size={MINI_AVATAR_SIZE}
                  />
                ) : null}
                <Text
                  numberOfLines={1}
                  style={[
                    styles.taskTitle,
                    item.bucket === 'archived' && !active && styles.taskTitleDone,
                    active && styles.taskTitleActive,
                  ]}
                >
                  {title}
                </Text>
                {groupName ? (
                  <Text numberOfLines={1} style={styles.groupName}>
                    {groupName}
                  </Text>
                ) : null}
                <TaskRowAge timestampMs={item.activityAtMs} />
              </DimmingPressable>
            );
          })}
          {canToggleMore ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                showAll
                  ? t('devices.glance.showLess')
                  : `${t('devices.glance.showMore')} (${hiddenCount})`
              }
              onPress={() => {
                animateExpandToggle();
                setShowAll((value) => !value);
              }}
              style={({ pressed }) => [styles.stripMoreRow, pressed && mobileInteractionStyles.pressed]}
              testID="home.teammatesStripTasksMore"
            >
              <Text style={styles.moreTasksText} numberOfLines={1}>
                {showAll
                  ? t('devices.glance.showLess')
                  : `${t('devices.glance.showMore')} (${hiddenCount})`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    glyphSlot: {
      width: GLYPH_SLOT_SIZE,
      height: GLYPH_SLOT_SIZE,
      alignItems: 'center',
      justifyContent: 'center',
    },
    statusDot: {
      width: spacing.sm,
      height: spacing.sm,
      borderRadius: radius.pill,
    },
    unreadDot: {
      width: TEAMMATE_AVATAR.dot - 2,
      height: TEAMMATE_AVATAR.dot - 2,
      borderRadius: radius.pill,
      backgroundColor: colors.statusDone,
    },
    nestedContainer: {
      gap: spacing.xs,
      paddingLeft: spacing.lg + PARTNER_ROW_AVATAR_SIZE + spacing.md,
      paddingRight: spacing.lg,
      paddingBottom: spacing.xs,
    },
    nestedDivider: {
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
    },
    pendingFill: { left: -spacing.sm, right: -spacing.sm, borderRadius: radius.control },
    nestedRow: {
      minHeight: TASK_ROW_MIN_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderRadius: radius.control,
    },
    taskTitle: {
      flex: 1,
      minWidth: 0,
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    sidebarTaskRow: {
      paddingHorizontal: spacing.sm,
      marginHorizontal: -spacing.sm,
    },
    taskTitleActive: {
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    taskTitleDone: {
      color: colors.textSecondary,
    },
    groupName: {
      maxWidth: '45%',
      flexShrink: 1,
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    age: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      fontVariant: ['tabular-nums'],
    },
    moreTasksRow: {
      minHeight: TASK_ROW_MIN_HEIGHT,
      justifyContent: 'center',
      paddingLeft: GLYPH_SLOT_SIZE + spacing.sm,
    },
    moreTasksText: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    stripTasksContainer: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.sm,
    },
    stripHeaderRow: {
      minHeight: TASK_SUMMARY_MIN_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderRadius: radius.control,
    },
    stripHeaderText: {
      flex: 1,
      minWidth: 0,
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      fontVariant: ['tabular-nums'],
    },
    collapsedDots: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    stripTaskRow: {
      minHeight: TASK_ROW_MIN_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderRadius: radius.control,
    },
    stripMoreRow: {
      minHeight: TASK_ROW_MIN_HEIGHT,
      justifyContent: 'center',
      paddingLeft: GLYPH_SLOT_SIZE + spacing.sm,
    },
  });
