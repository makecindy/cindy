import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Folder,
  Globe,
  Monitor,
  Trash2,
} from 'lucide-react-native';
import {
  countUnreadRuns,
  displayRunsForMobile,
  summarizeRun,
  summarizeSchedule,
} from '@cindy/maker-shared/schedule-model';
import type { RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { Text } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import {
  MainWindowActionButton,
  MainWindowActionGroup,
  StatusDot,
} from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from '@/session/contextSheetModel';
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
import { automationsPresentationLocalizer } from './automationsLocalizer';
import { automationStatusTone, type HostedAutomationItem } from './automationsModel';

const PROMPT_COLLAPSED_LINES = 4;
const PROMPT_COLLAPSE_CHAR_THRESHOLD = 120;
const PULL_UP_BOTTOM_THRESHOLD_PX = 80;

function isPromptCollapsible(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length > PROMPT_COLLAPSE_CHAR_THRESHOLD) return true;
  let newlineCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) {
      newlineCount += 1;
      if (newlineCount >= PROMPT_COLLAPSED_LINES) return true;
    }
  }
  return false;
}

export interface AutomationDetailProps {
  item: HostedAutomationItem;
  detailLoading?: boolean;
  detailError?: string | null;
  runs: readonly RemoteScheduleRun[];
  runsLoading: boolean;
  runsLoadingMore?: boolean;
  hasMoreRuns?: boolean;
  runsError: string | null;
  busy: boolean;
  hideHeaderTitle?: boolean;
  onRunNow(): void;
  onToggleStatus(nextActive: boolean): void;
  onEdit(): void;
  onDelete(): void;
  onOpenSession(sessionId: string, runId?: string): void;
  onMarkAllRead(): void;
  onDeleteRun(runId: string): void;
  onRetryDetail?(): void;
  onRetryRuns(): void;
  onLoadMoreRuns?(): void;
}

function dotToneForRun(status: RemoteScheduleRun['status']): 'busy' | 'ready' | 'muted' {
  if (status === 'running') return 'busy';
  if (status === 'success') return 'ready';
  return 'muted';
}

interface AutomationRunRowProps {
  run: RemoteScheduleRun;
  isFirst: boolean;
  isLast: boolean;
  online: boolean;
  unreadLabel: string;
  deleteFallbackLabel: string;
  onOpenSession(sessionId: string, runId?: string): void;
  onDeleteRun(runId: string): void;
}

const AutomationRunRow = memo(function AutomationRunRow({
  run,
  isFirst,
  isLast,
  online,
  unreadLabel,
  deleteFallbackLabel,
  onOpenSession,
  onDeleteRun,
}: AutomationRunRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const runSummary = useMemo(
    () => summarizeRun(run, Date.now(), automationsPresentationLocalizer),
    [run],
  );
  const canOpen = Boolean(run.sessionId);

  return (
    <View
      style={[
        styles.runCardSlice,
        isFirst && styles.runCardSliceFirst,
        isLast && styles.runCardSliceLast,
      ]}
    >
      {!isFirst ? <View style={styles.divider} /> : null}
      <View style={styles.runRow} testID={`automations.run.${run.id}`}>
        <Pressable
          accessibilityRole={canOpen ? 'button' : undefined}
          disabled={!canOpen}
          onPress={
            canOpen
              ? () => onOpenSession(run.sessionId!, runSummary.canMarkRead ? run.id : undefined)
              : undefined
          }
          style={({ pressed }) => [styles.runMain, canOpen && pressed && styles.pressed]}
        >
          <View style={styles.runTopLine}>
            <StatusDot tone={dotToneForRun(run.status)} pulsing={run.status === 'running'} />
            <Text style={styles.runTitle} numberOfLines={1}>{runSummary.title}</Text>
            {runSummary.unread ? (
              <View style={styles.unreadBadge}>
                <Text style={styles.unreadBadgeText}>{unreadLabel}</Text>
              </View>
            ) : null}
            {canOpen ? (
              <ChevronRight
                color={colors.textTertiary}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
                style={styles.runChevron}
              />
            ) : null}
          </View>
          <Text style={styles.runMeta} numberOfLines={1}>{runSummary.meta}</Text>
          {runSummary.detail ? (
            <Text style={styles.runDetail} numberOfLines={2}>{runSummary.detail}</Text>
          ) : null}
        </Pressable>
        {runSummary.canDelete && online ? (
          <Pressable
            accessibilityLabel={runSummary.deleteLabel ?? deleteFallbackLabel}
            accessibilityRole="button"
            hitSlop={spacing.sm}
            onPress={() => onDeleteRun(run.id)}
            style={({ pressed }) => [styles.runDeleteButton, pressed && styles.pressed]}
            testID={`automations.run.delete.${run.id}`}
          >
            <Trash2 color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

type DetailScrollContainerProps = Pick<
  ScrollViewProps,
  'style' | 'contentContainerStyle' | 'keyboardShouldPersistTaps' | 'testID'
>;

/**
 * Virtualized detail list shared by both bottom-sheet modal (via `SheetSurface.renderScrollContent`)
 * and wide-screen side pane. Automatically triggers `onLoadMoreRuns` on pull-up / scroll-to-end
 * (`onEndReached` + bottom `onScrollEndDrag`), while keeping a tap fallback in the footer.
 */
function AutomationDetailList({
  item,
  detailLoading = false,
  detailError = null,
  runs,
  runsLoading,
  runsLoadingMore = false,
  hasMoreRuns = false,
  runsError,
  busy,
  hideHeaderTitle,
  onRunNow,
  onToggleStatus,
  onEdit,
  onDelete,
  onOpenSession,
  onMarkAllRead,
  onDeleteRun,
  onRetryDetail,
  onRetryRuns,
  onLoadMoreRuns,
  scrollProps,
}: AutomationDetailProps & {
  scrollProps?: DetailScrollContainerProps;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);

  const [promptExpanded, setPromptExpanded] = useState(false);

  const { schedule, deviceName, online } = item;

  // Collapse prompt again whenever switching to a different automation.
  useEffect(() => {
    setPromptExpanded(false);
  }, [item.key]);

  const visibleRuns = useMemo(() => displayRunsForMobile(runs), [runs]);
  const unreadCount = useMemo(() => countUnreadRuns(runs), [runs]);
  const isRunning = runs.some((run) => run.status === 'running');
  const summary = useMemo(
    () => summarizeSchedule(schedule, runs, Date.now(), automationsPresentationLocalizer),
    [schedule, runs],
  );
  const tone = automationStatusTone(schedule.status, isRunning);
  const isProjectManaged = schedule.source === 'project';
  const canToggle = schedule.status !== 'expired';
  const promptCollapsible = Boolean(schedule.prompt && isPromptCollapsible(schedule.prompt));
  const canAutoLoadMore = Boolean(
    hasMoreRuns && online && onLoadMoreRuns && !runsLoading && !runsLoadingMore && !runsError,
  );

  const triggerLoadMore = useCallback(() => {
    if (!canAutoLoadMore) return;
    onLoadMoreRuns?.();
  }, [canAutoLoadMore, onLoadMoreRuns]);

  const handleScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!canAutoLoadMore) return;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      if (contentSize.height <= 0) return;
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      if (distanceFromBottom <= PULL_UP_BOTTOM_THRESHOLD_PX) {
        onLoadMoreRuns?.();
      }
    },
    [canAutoLoadMore, onLoadMoreRuns],
  );

  const keyExtractor = useCallback((run: RemoteScheduleRun) => run.id, []);

  const unreadLabel = t('automations.detail.unread');
  const deleteFallbackLabel = t('automations.actions.delete');
  const hasFooterSlice = Boolean(hasMoreRuns && online && onLoadMoreRuns);

  const renderRunItem = useCallback(
    ({ item: run, index }: ListRenderItemInfo<RemoteScheduleRun>) => (
      <AutomationRunRow
        run={run}
        isFirst={index === 0}
        isLast={index === visibleRuns.length - 1 && !hasFooterSlice}
        online={online}
        unreadLabel={unreadLabel}
        deleteFallbackLabel={deleteFallbackLabel}
        onOpenSession={onOpenSession}
        onDeleteRun={onDeleteRun}
      />
    ),
    [
      deleteFallbackLabel,
      hasFooterSlice,
      onDeleteRun,
      onOpenSession,
      online,
      unreadLabel,
      visibleRuns.length,
    ],
  );

  const listHeader = useMemo(
    () => (
      <View style={styles.headerBody} testID="automations.detail">
        <View style={styles.headerCard}>
          {!hideHeaderTitle ? (
            <View style={styles.headerTitleRow}>
              <StatusDot
                tone={tone === 'running' ? 'busy' : tone === 'active' ? 'ready' : 'muted'}
                pulsing={tone === 'running'}
              />
              <Text style={styles.title} numberOfLines={2}>{summary.title}</Text>
            </View>
          ) : null}
          <View style={styles.metaLine}>
            {hideHeaderTitle ? (
              <StatusDot
                tone={tone === 'running' ? 'busy' : tone === 'active' ? 'ready' : 'muted'}
                pulsing={tone === 'running'}
              />
            ) : null}
            <Monitor color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
            <Text style={styles.metaText} numberOfLines={1}>
              {deviceName}
              {!online ? ` · ${t('automations.offline')}` : ''}
              {` · ${summary.statusLabel}`}
            </Text>
          </View>
          <Text style={styles.summaryText}>{summary.subtitle}</Text>
          {summary.detail ? <Text style={styles.metaText}>{summary.detail}</Text> : null}
        </View>

        <MainWindowActionGroup
          primaryActions={[
            {
              label: t('automations.actions.runNow'),
              tone: 'primary',
              busy,
              disabled: !online || busy,
              onPress: onRunNow,
              testID: 'automations.detail.runNow',
            },
          ]}
          secondaryActions={[
            ...(canToggle
              ? [
                  {
                    label: t(schedule.status === 'paused' ? 'automations.actions.resume' : 'automations.actions.pause'),
                    tone: 'secondary' as const,
                    disabled: !online || busy,
                    onPress: () => onToggleStatus(schedule.status === 'paused'),
                    testID: 'automations.detail.toggleStatus',
                  },
                ]
              : []),
            ...(!isProjectManaged
              ? [
                  {
                    label: t('automations.actions.edit'),
                    tone: 'secondary' as const,
                    disabled: !online || busy || (Boolean(schedule.summaryOnly) && detailLoading),
                    onPress: onEdit,
                    testID: 'automations.detail.edit',
                  },
                ]
              : []),
          ]}
          dangerActions={[
            {
              label: t('automations.actions.delete'),
              tone: 'danger',
              disabled: !online || busy,
              onPress: onDelete,
              testID: 'automations.detail.delete',
            },
          ]}
        />

        {isProjectManaged ? (
          <Text style={styles.footnote}>{t('automations.projectManagedHint')}</Text>
        ) : null}

        {schedule.targetSessionId ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.detail.linkedTask')}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenSession(schedule.targetSessionId!)}
              style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}
              testID="automations.detail.openBoundSession"
            >
              <Text style={styles.rowTitle} numberOfLines={1}>
                {summary.runSessionDetail ?? summary.runSessionLabel}
              </Text>
              <ChevronRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </Pressable>
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>{t('automations.detail.configuration')}</Text>
          <View style={styles.card}>
            {schedule.summaryOnly && detailLoading ? (
              <View style={styles.configBlock} testID="automations.detail.configLoading">
                <Text style={styles.configLabel}>{t('automations.form.prompt')}</Text>
                <ActivityIndicator color={colors.textSecondary} size="small" />
              </View>
            ) : schedule.summaryOnly && detailError ? (
              <View style={styles.configBlock} testID="automations.detail.configError">
                <Text style={styles.configLabel}>{t('automations.form.prompt')}</Text>
                <ErrorNotice message={detailError} />
                {onRetryDetail ? (
                  <MainWindowActionButton
                    action={{
                      label: t('automations.actions.retry'),
                      tone: 'secondary',
                      onPress: onRetryDetail,
                    }}
                    density="compact"
                  />
                ) : null}
              </View>
            ) : schedule.prompt ? (
              <View style={styles.configBlock}>
                <Text style={styles.configLabel}>{t('automations.form.prompt')}</Text>
                <Text
                  style={styles.promptText}
                  numberOfLines={promptCollapsible && !promptExpanded ? PROMPT_COLLAPSED_LINES : undefined}
                  testID="automations.detail.prompt"
                >
                  {schedule.prompt}
                </Text>
                {promptCollapsible ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: promptExpanded }}
                    hitSlop={spacing.sm}
                    onPress={() => setPromptExpanded((prev) => !prev)}
                    style={({ pressed }) => [styles.promptToggle, pressed && styles.pressed]}
                    testID="automations.detail.togglePrompt"
                  >
                    <Text style={styles.promptToggleText}>
                      {t(promptExpanded ? 'automations.detail.collapsePrompt' : 'automations.detail.expandPrompt')}
                    </Text>
                    {promptExpanded ? (
                      <ChevronUp color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                    ) : (
                      <ChevronDown color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                    )}
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {schedule.workingDir ? (
              <>
                {schedule.prompt || (schedule.summaryOnly && (detailLoading || detailError)) ? (
                  <View style={styles.divider} />
                ) : null}
                <View style={styles.infoRow}>
                  <Folder color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  <Text style={styles.infoValue} numberOfLines={2}>{schedule.workingDir}</Text>
                </View>
              </>
            ) : null}
            {schedule.timezone ? (
              <>
                {schedule.workingDir || schedule.prompt || (schedule.summaryOnly && (detailLoading || detailError)) ? (
                  <View style={styles.divider} />
                ) : null}
                <View style={styles.infoRow}>
                  <Globe color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                  <Text style={styles.infoValue} numberOfLines={1}>{schedule.timezone}</Text>
                </View>
              </>
            ) : null}
          </View>
        </View>

        <View style={styles.runsSectionHeader}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionLabel}>{t('automations.detail.runs')}</Text>
            {unreadCount > 0 && online ? (
              <Pressable
                accessibilityRole="button"
                onPress={onMarkAllRead}
                style={({ pressed }) => [styles.inlineButton, pressed && styles.pressed]}
                testID="automations.detail.markAllRead"
              >
                <Text style={styles.inlineButtonText}>{t('automations.actions.markAllRead')}</Text>
              </Pressable>
            ) : null}
          </View>

          {runsError ? (
            <View style={styles.errorStack}>
              <ErrorNotice message={runsError} />
              <MainWindowActionButton
                action={{
                  label: t('automations.actions.retry'),
                  tone: 'secondary',
                  onPress: onRetryRuns,
                }}
                density="compact"
              />
            </View>
          ) : null}
        </View>
      </View>
    ),
    [
      busy,
      canToggle,
      colors.textSecondary,
      colors.textTertiary,
      detailError,
      detailLoading,
      deviceName,
      hideHeaderTitle,
      isProjectManaged,
      onDelete,
      onEdit,
      onMarkAllRead,
      onOpenSession,
      onRetryDetail,
      onRetryRuns,
      onRunNow,
      onToggleStatus,
      online,
      promptCollapsible,
      promptExpanded,
      runsError,
      schedule.prompt,
      schedule.status,
      schedule.summaryOnly,
      schedule.targetSessionId,
      schedule.timezone,
      schedule.workingDir,
      styles,
      summary,
      t,
      tone,
      unreadCount,
    ],
  );

  const listEmpty = useMemo(() => {
    if (runsLoading) {
      return (
        <View style={styles.loadingBox}>
          <ActivityIndicator color={colors.textSecondary} />
        </View>
      );
    }
    return (
      <View style={styles.emptyCard}>
        <Text style={styles.emptyText}>{t('automations.detail.noRuns')}</Text>
      </View>
    );
  }, [colors.textSecondary, runsLoading, styles.emptyCard, styles.emptyText, styles.loadingBox, t]);

  const listFooter = useMemo(() => {
    if (visibleRuns.length === 0 || !hasMoreRuns || !online || !onLoadMoreRuns) {
      return <View style={styles.bottomSpacer} />;
    }
    return (
      <View style={[styles.runCardSlice, styles.runCardSliceLast, styles.footerWrap]}>
        <View style={styles.divider} />
        <Pressable
          accessibilityRole="button"
          disabled={runsLoadingMore}
          onPress={onLoadMoreRuns}
          style={({ pressed }) => [styles.loadMoreRow, pressed && styles.pressed]}
          testID="automations.detail.loadMoreRuns"
        >
          {runsLoadingMore ? (
            <ActivityIndicator color={colors.textSecondary} size="small" />
          ) : (
            <Text style={styles.loadMoreText}>{t('automations.detail.loadMoreRuns')}</Text>
          )}
        </Pressable>
      </View>
    );
  }, [
    colors.textSecondary,
    hasMoreRuns,
    onLoadMoreRuns,
    online,
    runsLoadingMore,
    styles,
    t,
    visibleRuns.length,
  ]);

  return (
    <FlatList
      data={visibleRuns}
      keyExtractor={keyExtractor}
      renderItem={renderRunItem}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={listFooter}
      onEndReached={triggerLoadMore}
      onEndReachedThreshold={0.25}
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollEnd={handleScrollEndDrag}
      initialNumToRender={12}
      maxToRenderPerBatch={10}
      windowSize={7}
      removeClippedSubviews={Platform.OS === 'android'}
      showsVerticalScrollIndicator={false}
      style={scrollProps?.style}
      contentContainerStyle={scrollProps?.contentContainerStyle ?? styles.paneContent}
      keyboardShouldPersistTaps={scrollProps?.keyboardShouldPersistTaps ?? 'handled'}
      testID={scrollProps?.testID ?? 'automations.detail.scroll'}
    />
  );
}

export function AutomationDetailBody(props: AutomationDetailProps) {
  return <AutomationDetailList {...props} />;
}

/** Non-iOS SheetModal does not require deferring follow-up modal presentation to native onDismiss. */
export const defersFollowupModalUntilDetailClosed = false;

export function AutomationDetailModal({
  visible,
  snap,
  onSnapChange,
  onClose,
  onClosed: _onClosed,
  item,
  ...detailProps
}: Omit<AutomationDetailProps, 'item'> & {
  item: AutomationDetailProps['item'] | null;
  visible: boolean;
  snap: ContextSheetSnap;
  onSnapChange(snap: ContextSheetSnap): void;
  onClose(): void;
  onClosed?(): void;
}) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const heights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        screenHeight: height,
        safeAreaTopInset: insets.top,
      }),
    [height, insets.top],
  );

  if (!item) return null;

  return (
    <SheetModal
      nativePresentation
      visible={visible}
      onRequestClose={onClose}
      onBackdropPress={onClose}
    >
      <SheetSurface
        title={item.schedule.name || item.schedule.id}
        onClose={onClose}
        heights={heights}
        snap={snap}
        onSnapChange={onSnapChange}
        bottomInset={insets.bottom}
        testID="automations.detailSheet"
        renderScrollContent={(scrollProps) => (
          <AutomationDetailList
            {...detailProps}
            item={item}
            hideHeaderTitle
            scrollProps={scrollProps}
          />
        )}
      >
        {null}
      </SheetSurface>
    </SheetModal>
  );
}

export function AutomationDetailPane(props: AutomationDetailProps) {
  return <AutomationDetailList {...props} />;
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    paneContent: {
      padding: spacing.lg,
      paddingBottom: spacing.xxl,
    },
    headerBody: {
      gap: spacing.lg,
      marginBottom: spacing.sm,
    },
    runsSectionHeader: {
      gap: spacing.sm,
    },
    headerCard: {
      backgroundColor: c.surfaceElevated,
      borderRadius: radius.container,
      gap: spacing.xs,
      padding: spacing.md,
    },
    headerTitleRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    title: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.subtitle,
      lineHeight: lineHeight.subtitle,
      fontWeight: fontWeight.medium,
    },
    metaLine: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    metaText: {
      color: c.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    summaryText: {
      color: c.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    footnote: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingHorizontal: spacing.xs,
    },
    section: {
      gap: spacing.sm,
    },
    sectionHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.xs,
    },
    sectionLabel: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    inlineButton: {
      paddingHorizontal: spacing.xs,
      paddingVertical: spacing.xs,
    },
    inlineButtonText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    card: {
      backgroundColor: c.surfaceElevated,
      borderRadius: radius.container,
      overflow: 'hidden',
    },
    cardRow: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 48,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    rowTitle: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    configBlock: {
      gap: spacing.xs,
      padding: spacing.md,
    },
    configLabel: {
      color: c.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    promptText: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    promptToggle: {
      alignItems: 'center',
      alignSelf: 'flex-start',
      flexDirection: 'row',
      gap: spacing.xs,
      marginTop: spacing.xs,
      paddingVertical: spacing.xs,
    },
    promptToggleText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    infoRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    infoValue: {
      color: c.textSecondary,
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    divider: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
      marginLeft: spacing.md,
    },
    errorStack: {
      gap: spacing.sm,
    },
    loadingBox: {
      alignItems: 'center',
      paddingVertical: spacing.xl,
    },
    emptyCard: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      borderRadius: radius.container,
      padding: spacing.lg,
    },
    emptyText: {
      color: c.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    runCardSlice: {
      backgroundColor: c.surfaceElevated,
      overflow: 'hidden',
    },
    runCardSliceFirst: {
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
    },
    runCardSliceLast: {
      borderBottomLeftRadius: radius.container,
      borderBottomRightRadius: radius.container,
    },
    footerWrap: {
      marginBottom: spacing.lg,
    },
    bottomSpacer: {
      height: spacing.lg,
    },
    runRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    runMain: {
      flex: 1,
      gap: spacing.xs,
    },
    runTopLine: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    runTitle: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    unreadBadge: {
      backgroundColor: c.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.sm,
      paddingVertical: 2,
    },
    unreadBadgeText: {
      color: c.textSecondary,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.medium,
    },
    runChevron: {
      marginLeft: 'auto',
    },
    runMeta: {
      color: c.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    runDetail: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    runDeleteButton: {
      alignItems: 'center',
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    loadMoreRow: {
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    loadMoreText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    pressed: mobileInteractionStyles.pressed,
  });
