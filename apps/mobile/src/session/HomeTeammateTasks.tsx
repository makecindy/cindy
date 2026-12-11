import { memo, useState } from 'react';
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
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { useWallpaper } from '@/theme/wallpaper';
import { useMinuteNow } from '@/utils/useMinuteNow';
import { isNestedTaskActive, resolveSidebarActiveFill, useHomeActiveSelection } from './HomeActiveSelectionContext';
import { SessionRightSpinner } from './SessionRightSpinner';
import type {
  MobileTeammateTaskItem,
  MobileTeammateTaskStatus,
  MobileTeammateTasksSummary,
} from './teammateWorkspaceTasks';
import type { RemoteSession } from './types';

const MAX_NESTED_PREVIEW = 4;
const MAX_NESTED_EXPANDED = 20;
const TASK_ROW_MIN_HEIGHT = 34;
const TASK_BUCKET_HEADER_MIN_HEIGHT = 26;
const TASK_SUMMARY_MIN_HEIGHT = 32;
const MINI_AVATAR_SIZE = iconSize.lg;
const GLYPH_SLOT_SIZE = iconSize.md;
const PARTNER_ROW_AVATAR_SIZE = TEAMMATE_AVATAR.row;

function animateExpandToggle() {
  if (typeof LayoutAnimation?.configureNext === 'function' && LayoutAnimation.Presets?.easeInEaseOut) {
    LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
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
  const styles = useThemedStyles(makeStyles);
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

const TaskRowAge = memo(function TaskRowAge({ timestampMs }: { timestampMs: number }) {
  const styles = useThemedStyles(makeStyles);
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

const MOBILE_PARTNER_BUCKETS = ['inbox', 'working'] as const;
type MobilePartnerBucket = (typeof MOBILE_PARTNER_BUCKETS)[number];

function resolveMobilePartnerBucket(item: Pick<MobileTeammateTaskItem, 'bucket' | 'status'>): MobilePartnerBucket {
  if (item.bucket === 'working') return 'working';
  if (item.bucket === 'inbox') return 'inbox';
  return item.status === 'running' ? 'working' : 'inbox';
}

export const HomeTeammateNestedTasks = memo(function HomeTeammateNestedTasks({
  teammateKey,
  summary,
  expanded,
  lastPartner,
  onOpenTask,
}: {
  teammateKey: string;
  summary: MobileTeammateTasksSummary;
  expanded: boolean;
  lastPartner: boolean;
  onOpenTask(session: RemoteSession): void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const wallpaper = useWallpaper();
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const activeSelection = useHomeActiveSelection();
  const activeFill = resolveSidebarActiveFill(colors, mode, wallpaper);
  const [showAllByBucket, setShowAllByBucket] = useState<Record<MobilePartnerBucket, boolean>>({
    inbox: false,
    working: false,
  });
  const [collapsedByBucket, setCollapsedByBucket] = useState<Record<MobilePartnerBucket, boolean>>({
    inbox: false,
    working: false,
  });

  const tasks = summary.sidebarTasks;
  if (tasks.length === 0 || !expanded) return null;

  const bucketedTasks: Record<MobilePartnerBucket, MobileTeammateTaskItem[]> = {
    inbox: tasks.filter((item) => resolveMobilePartnerBucket(item) === 'inbox'),
    working: tasks.filter((item) => resolveMobilePartnerBucket(item) === 'working'),
  };

  return (
    <View
      testID={`home.teammateTasks.${teammateKey}`}
      style={[readingSurface, styles.nestedContainer, !lastPartner && styles.nestedDivider]}
    >
      {MOBILE_PARTNER_BUCKETS.map((bucket) => {
        const items = bucketedTasks[bucket];
        if (items.length === 0) return null;
        const collapsed = collapsedByBucket[bucket];
        const showAll = showAllByBucket[bucket];
        const limit = showAll ? MAX_NESTED_EXPANDED : MAX_NESTED_PREVIEW;
        const visibleTasks = items.slice(0, limit);
        const hiddenCount = Math.max(0, Math.min(items.length, MAX_NESTED_EXPANDED) - visibleTasks.length);
        const canToggleMore = items.length > MAX_NESTED_PREVIEW;
        const label = t(`devices.list.menu.inbox.${bucket}`);

        return (
          <View key={bucket} testID={`home.teammateTasksSection.${teammateKey}.${bucket}`}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: !collapsed }}
              accessibilityLabel={`${label} ${items.length}`}
              onPress={() => {
                animateExpandToggle();
                setCollapsedByBucket((prev) => ({ ...prev, [bucket]: !prev[bucket] }));
              }}
              style={({ pressed }) => [styles.bucketHeaderRow, pressed && mobileInteractionStyles.pressed]}
              testID={`home.teammateTasksSectionToggle.${teammateKey}.${bucket}`}
            >
              <Text style={styles.bucketHeaderLabel} numberOfLines={1}>
                {label}
              </Text>
              {collapsed ? (
                <ChevronRight size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
              ) : (
                <ChevronDown size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
              )}
              <Text style={styles.bucketHeaderCount} numberOfLines={1}>
                {items.length}
              </Text>
            </Pressable>
            {!collapsed ? (
              <View>
                {visibleTasks.map((item) => {
                  const title = item.session.title?.trim() || t('devices.list.unnamedTitle');
                  const active = isNestedTaskActive(activeSelection, item.session);
                  return (
                    <Pressable
                      key={`${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={title}
                      accessibilityState={activeSelection.highlightSidebarSelection ? { selected: active } : undefined}
                      onPress={() => onOpenTask(item.session)}
                      style={({ pressed }) => [
                        styles.nestedRow,
                        activeSelection.highlightSidebarSelection && styles.sidebarTaskRow,
                        active && { backgroundColor: activeFill },
                        pressed && mobileInteractionStyles.pressed,
                      ]}
                      testID={`home.teammateTask.${item.session.id}`}
                    >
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
                      <TaskRowAge timestampMs={item.activityAtMs} />
                    </Pressable>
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
                      setShowAllByBucket((prev) => ({ ...prev, [bucket]: !prev[bucket] }));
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
              </View>
            ) : null}
          </View>
        );
      })}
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
  const styles = useThemedStyles(makeStyles);
  const wallpaper = useWallpaper();
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const activeSelection = useHomeActiveSelection();
  const activeFill = resolveSidebarActiveFill(colors, mode, wallpaper);
  const [showAllByBucket, setShowAllByBucket] = useState<Record<MobilePartnerBucket, boolean>>({
    inbox: false,
    working: false,
  });
  const [collapsedByBucket, setCollapsedByBucket] = useState<Record<MobilePartnerBucket, boolean>>({
    inbox: false,
    working: false,
  });

  if (entries.length === 0) return null;

  const uniquePartnerCount = new Set(entries.map((entry) => entry.teammateKey)).size;
  const bucketedEntries: Record<MobilePartnerBucket, MobileStripPartnerTaskEntry[]> = {
    inbox: entries.filter((entry) => resolveMobilePartnerBucket(entry.item) === 'inbox'),
    working: entries.filter((entry) => resolveMobilePartnerBucket(entry.item) === 'working'),
  };
  const inboxCount = bucketedEntries.inbox.length;
  const workingCount = bucketedEntries.working.length;
  const hasError = entries.some((entry) => entry.item.status === 'error');
  const hasAwaiting = entries.some((entry) => entry.item.status === 'awaiting');
  const hasUnreadDone = entries.some((entry) => entry.item.unreadDone);

  const summaryParts: string[] = [];
  if (inboxCount > 0) {
    summaryParts.push(`${t('devices.list.menu.inbox.inbox')} ${inboxCount}`);
  }
  if (workingCount > 0) {
    summaryParts.push(`${t('devices.list.menu.inbox.working')} ${workingCount}`);
  }
  const summaryLabel =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : `${t('devices.list.menu.inbox.inbox')} ${entries.length}`;

  return (
    <View testID="home.teammatesStripTasks" style={[readingSurface, styles.stripTasksContainer]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={summaryLabel}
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
        <View style={styles.taskBuckets}>
          {MOBILE_PARTNER_BUCKETS.map((bucket) => {
            const bucketItems = bucketedEntries[bucket];
            if (bucketItems.length === 0) return null;
            const collapsed = collapsedByBucket[bucket];
            const showAll = showAllByBucket[bucket];
            const limit = showAll ? MAX_NESTED_EXPANDED : MAX_NESTED_PREVIEW;
            const visibleEntries = bucketItems.slice(0, limit);
            const hiddenCount = Math.max(0, Math.min(bucketItems.length, MAX_NESTED_EXPANDED) - visibleEntries.length);
            const canToggleMore = bucketItems.length > MAX_NESTED_PREVIEW;
            const label = t(`devices.list.menu.inbox.${bucket}`);

            return (
              <View key={bucket} testID={`home.teammatesStripTasksSection.${bucket}`}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !collapsed }}
                  accessibilityLabel={`${label} ${bucketItems.length}`}
                  onPress={() => {
                    animateExpandToggle();
                    setCollapsedByBucket((prev) => ({ ...prev, [bucket]: !prev[bucket] }));
                  }}
                  style={({ pressed }) => [styles.bucketHeaderRow, pressed && mobileInteractionStyles.pressed]}
                  testID={`home.teammatesStripTasksSectionToggle.${bucket}`}
                >
                  <Text style={styles.bucketHeaderLabel} numberOfLines={1}>
                    {label}
                  </Text>
                  {collapsed ? (
                    <ChevronRight size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
                  ) : (
                    <ChevronDown size={iconSize.xs} color={colors.textTertiary} strokeWidth={iconStroke.medium} />
                  )}
                  <Text style={styles.bucketHeaderCount} numberOfLines={1}>
                    {bucketItems.length}
                  </Text>
                </Pressable>
                {!collapsed ? (
                  <View>
                    {visibleEntries.map((entry) => {
                      const { item } = entry;
                      const title = item.session.title?.trim() || t('devices.list.unnamedTitle');
                      const active = isNestedTaskActive(activeSelection, item.session);
                      return (
                        <Pressable
                          key={`strip-task:${entry.teammateKey}:${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={`${entry.teammateName}, ${title}`}
                          accessibilityState={activeSelection.highlightSidebarSelection ? { selected: active } : undefined}
                          onPress={() => onOpenTask(item.session)}
                          style={({ pressed }) => [
                            styles.stripTaskRow,
                            activeSelection.highlightSidebarSelection && styles.sidebarTaskRow,
                            active && { backgroundColor: activeFill },
                            pressed && mobileInteractionStyles.pressed,
                          ]}
                          testID={`home.teammatesStripTask.${item.session.id}`}
                        >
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
                          <TaskRowAge timestampMs={item.activityAtMs} />
                        </Pressable>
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
                          setShowAllByBucket((prev) => ({ ...prev, [bucket]: !prev[bucket] }));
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
          })}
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
    taskBuckets: {
      gap: spacing.xs,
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
    bucketHeaderRow: {
      minHeight: TASK_BUCKET_HEADER_MIN_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      borderRadius: radius.control,
    },
    bucketHeaderLabel: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    bucketHeaderCount: {
      marginLeft: 'auto',
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      fontVariant: ['tabular-nums'],
    },
  });
