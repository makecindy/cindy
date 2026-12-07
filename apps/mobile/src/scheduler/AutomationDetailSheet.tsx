import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  MessageSquare,
  Monitor,
  PauseCircle,
  Pencil,
  Play,
  PlayCircle,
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
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  ClassicSwipeable,
  type ClassicSwipeableMethods,
} from '@/platform/gestureHandler';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from '@/session/contextSheetModel';
import { monoFont } from '@/theme/monoFont';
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
import {
  automationStatusTone,
  deriveAutomationExecutor,
  formatExecutorUptime,
  type HostedAutomationItem,
} from './automationsModel';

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

function scheduleDotColor(
  tone: ReturnType<typeof automationStatusTone>,
  colors: ThemeColors,
): string {
  if (tone === 'running') return colors.statusAccent;
  if (tone === 'active') return colors.statusReady;
  return colors.borderStrong;
}

function runDotColor(status: RemoteScheduleRun['status'], colors: ThemeColors): string {
  if (status === 'running') return colors.statusAccent;
  if (status === 'success') return colors.statusReady;
  if (status === 'failed') return colors.statusError;
  return colors.borderStrong;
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

interface AutomationRunRowProps {
  run: RemoteScheduleRun;
  isFirst: boolean;
  isLast: boolean;
  online: boolean;
  unreadLabel: string;
  deleteFallbackLabel: string;
  onWillOpenSwipe(ref: ClassicSwipeableMethods | null): void;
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
  onWillOpenSwipe,
  onOpenSession,
  onDeleteRun,
}: AutomationRunRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const swipeRef = useRef<ClassicSwipeableMethods | null>(null);
  const runSummary = useMemo(
    () => summarizeRun(run, Date.now(), automationsPresentationLocalizer),
    [run],
  );
  const canOpen = Boolean(run.sessionId);
  const canDelete = runSummary.canDelete && online;

  const rowContent = (
    <View style={styles.runRow} testID={`automations.run.${run.id}`}>
      <Pressable
        accessibilityRole={canOpen ? 'button' : undefined}
        disabled={!canOpen}
        onPress={
          canOpen
            ? () => {
                swipeRef.current?.close();
                onOpenSession(run.sessionId!, runSummary.canMarkRead ? run.id : undefined);
              }
            : undefined
        }
        style={({ pressed }) => [styles.runMain, canOpen && pressed && styles.pressed]}
      >
        <View style={styles.runTopLine}>
          <View style={[styles.runDot, { backgroundColor: runDotColor(run.status, colors) }]} />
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
    </View>
  );

  return (
    <View
      style={[
        styles.runCardSlice,
        isFirst && styles.runCardSliceFirst,
        isLast && styles.runCardSliceLast,
      ]}
    >
      {!isFirst ? <View style={styles.divider} /> : null}
      {canDelete ? (
        <ClassicSwipeable
          ref={swipeRef}
          overshootRight={false}
          onSwipeableWillOpen={() => onWillOpenSwipe(swipeRef.current)}
          renderRightActions={() => (
            <Pressable
              accessibilityLabel={runSummary.deleteLabel ?? deleteFallbackLabel}
              accessibilityRole="button"
              onPress={() => {
                swipeRef.current?.close();
                onDeleteRun(run.id);
              }}
              style={({ pressed }) => [styles.runSwipeDelete, pressed && styles.pressed]}
              testID={`automations.run.delete.${run.id}`}
            >
              <Trash2 color={colors.destructive} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </Pressable>
          )}
        >
          {rowContent}
        </ClassicSwipeable>
      ) : (
        rowContent
      )}
    </View>
  );
});

type DetailScrollContainerProps = Pick<
  ScrollViewProps,
  'style' | 'contentContainerStyle' | 'keyboardShouldPersistTaps' | 'testID'
>;

/**
 * Virtualized detail list shared by Android/non-iOS bottom-sheet modal and wide-screen side pane,
 * aligned with iOS section architecture:
 * Hero summary -> Prominent Run Now CTA -> Grouped Pause/Edit rows -> Linked task ->
 * Configuration -> Virtualized Recent Runs (swipe-to-delete + pull-up pagination) ->
 * Separate bottom Delete danger section.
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
  const openRunSwipeRef = useRef<ClassicSwipeableMethods | null>(null);

  const [promptExpanded, setPromptExpanded] = useState(false);

  const { schedule, deviceName, online } = item;

  // Collapse prompt again whenever switching to a different automation.
  useEffect(() => {
    setPromptExpanded(false);
    openRunSwipeRef.current?.close();
    openRunSwipeRef.current = null;
  }, [item.key]);

  const handleWillOpenRunSwipe = useCallback((ref: ClassicSwipeableMethods | null) => {
    if (openRunSwipeRef.current && openRunSwipeRef.current !== ref) {
      openRunSwipeRef.current.close();
    }
    openRunSwipeRef.current = ref;
  }, []);

  const closeOpenRunSwipe = useCallback(() => {
    openRunSwipeRef.current?.close();
    openRunSwipeRef.current = null;
  }, []);

  const visibleRuns = useMemo(() => displayRunsForMobile(runs), [runs]);
  const unreadCount = useMemo(() => countUnreadRuns(runs), [runs]);
  const isRunning = runs.some((run) => run.status === 'running');
  const summary = useMemo(
    () => summarizeSchedule(schedule, runs, Date.now(), automationsPresentationLocalizer),
    [schedule, runs],
  );
  const tone = automationStatusTone(schedule.status, isRunning);
  const executor = useMemo(
    () => deriveAutomationExecutor(schedule),
    [schedule.lifecycle, schedule.residentExecutor],
  );
  const executorUptime = executor?.supported
    ? formatExecutorUptime(executor.startedAt, Date.now(), t)
    : null;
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
        onWillOpenSwipe={handleWillOpenRunSwipe}
        onOpenSession={onOpenSession}
        onDeleteRun={onDeleteRun}
      />
    ),
    [
      deleteFallbackLabel,
      handleWillOpenRunSwipe,
      hasFooterSlice,
      onDeleteRun,
      onOpenSession,
      online,
      unreadLabel,
      visibleRuns.length,
    ],
  );

  const editDisabled = !online || busy || (Boolean(schedule.summaryOnly) && detailLoading);
  const toggleDisabled = !online || busy;
  const runNowDisabled = !online || busy;
  const deleteDisabled = !online || busy;

  const listHeader = useMemo(
    () => (
      <View style={styles.headerBody} testID="automations.detail">
        <View style={styles.section}>
          <View style={styles.headerCard}>
            {!hideHeaderTitle ? (
              <View style={styles.headerTitleRow}>
                <View style={[styles.scheduleDot, { backgroundColor: scheduleDotColor(tone, colors) }]} />
                <Text style={styles.title} numberOfLines={2}>{summary.title}</Text>
              </View>
            ) : null}
            <View style={styles.metaLine}>
              {hideHeaderTitle ? (
                <View style={[styles.scheduleDotSmall, { backgroundColor: scheduleDotColor(tone, colors) }]} />
              ) : null}
              <Monitor color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              <Text style={styles.metaText} numberOfLines={1}>
                {[deviceName, !online ? t('automations.offline') : '', summary.statusLabel]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
            <Text style={styles.summaryText}>{summary.subtitle}</Text>
            {summary.detail ? <Text style={styles.metaText}>{summary.detail}</Text> : null}
          </View>
          {isProjectManaged ? (
            <Text style={styles.footnote}>{t('automations.projectManagedHint')}</Text>
          ) : null}
        </View>

        <Pressable
          accessibilityLabel={t('automations.actions.runNow')}
          accessibilityRole="button"
          accessibilityState={{ disabled: runNowDisabled, busy }}
          disabled={runNowDisabled}
          onPress={onRunNow}
          style={({ pressed }) => [
            styles.runNowCta,
            pressed && !runNowDisabled && styles.pressed,
            runNowDisabled && styles.actionRowDisabled,
          ]}
          testID="automations.detail.runNow"
        >
          {busy ? (
            <ActivityIndicator color={colors.ctaText} size="small" />
          ) : (
            <>
              <Play color={colors.ctaText} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              <Text style={styles.runNowCtaText}>{t('automations.actions.runNow')}</Text>
            </>
          )}
        </Pressable>

        <View style={styles.card}>
          {canToggle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: toggleDisabled }}
              disabled={toggleDisabled}
              onPress={() => onToggleStatus(schedule.status === 'paused')}
              style={({ pressed }) => [
                styles.actionRow,
                pressed && !toggleDisabled && styles.pressed,
                toggleDisabled && styles.actionRowDisabled,
              ]}
              testID="automations.detail.toggleStatus"
            >
              {schedule.status === 'paused' ? (
                <PlayCircle color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              ) : (
                <PauseCircle color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              )}
              <Text style={styles.actionRowLabel}>
                {t(schedule.status === 'paused' ? 'automations.actions.resume' : 'automations.actions.pause')}
              </Text>
            </Pressable>
          ) : null}
          {canToggle && !isProjectManaged ? <View style={styles.divider} /> : null}
          {!isProjectManaged ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: editDisabled }}
              disabled={editDisabled}
              onPress={onEdit}
              style={({ pressed }) => [
                styles.actionRow,
                pressed && !editDisabled && styles.pressed,
                editDisabled && styles.actionRowDisabled,
              ]}
              testID="automations.detail.edit"
            >
              <Pencil color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text style={styles.actionRowLabel}>{t('automations.actions.edit')}</Text>
            </Pressable>
          ) : null}
          {canToggle || !isProjectManaged ? <View style={styles.divider} /> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: deleteDisabled }}
            disabled={deleteDisabled}
            onPress={onDelete}
            style={({ pressed }) => [
              styles.actionRow,
              pressed && !deleteDisabled && styles.pressed,
              deleteDisabled && styles.actionRowDisabled,
            ]}
            testID="automations.detail.delete"
          >
            <Trash2 color={colors.destructive} size={iconSize.md} strokeWidth={iconStroke.regular} />
            <Text style={styles.dangerRowLabel}>{t('automations.actions.delete')}</Text>
          </Pressable>
        </View>

        {schedule.targetSessionId ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.detail.linkedTask')}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenSession(schedule.targetSessionId!)}
              style={({ pressed }) => [styles.cardRow, pressed && styles.pressed]}
              testID="automations.detail.openBoundSession"
            >
              <MessageSquare color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
              <Text style={styles.rowTitle} numberOfLines={1}>
                {summary.runSessionDetail ?? summary.runSessionLabel}
              </Text>
              <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            </Pressable>
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>{t('automations.detail.configuration')}</Text>
          <View style={styles.card}>
            {schedule.summaryOnly && detailLoading ? (
              <View style={styles.configLoadingRow} testID="automations.detail.configLoading">
                <Text style={styles.labeledTitle}>{t('automations.form.prompt')}</Text>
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
                      testID: 'automations.detail.retryConfig',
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
                  <Text style={styles.infoPathValue} numberOfLines={2}>{schedule.workingDir}</Text>
                </View>
              </>
            ) : null}
            {schedule.timezone ? (
              <>
                {schedule.workingDir || schedule.prompt || (schedule.summaryOnly && (detailLoading || detailError)) ? (
                  <View style={styles.divider} />
                ) : null}
                <View style={styles.labeledRow}>
                  <Text style={styles.labeledTitle}>{t('automations.form.timezone')}</Text>
                  <Text style={styles.labeledValue} numberOfLines={1}>{schedule.timezone}</Text>
                </View>
              </>
            ) : null}
            {executor ? (
          <>
            <View style={styles.divider} />
            <View style={styles.labeledRow}>
              <Text style={styles.labeledTitle}>{t('automations.presentation.executor.title')}</Text>
              <Text style={styles.labeledValue} numberOfLines={2} testID="automations.detail.executor">
                {executor.supported ? t(`automations.presentation.executor.states.${executor.state}`) : t('automations.presentation.executor.unsupported')}
                {executorUptime ? ` · ${executorUptime}` : ''}
                {executor.supported && executor.restartCount > 0
                  ? ` · ${t('automations.presentation.executor.restarts', { count: executor.restartCount })}`
                  : ''}
              </Text>
            </View>
          </>
        ) : null}
        {schedule.groupDelivery ? (
              <>
                {schedule.timezone || schedule.workingDir || schedule.prompt || (schedule.summaryOnly && (detailLoading || detailError)) ? (
                  <View style={styles.divider} />
                ) : null}
                <View style={styles.labeledRow}>
                  <Text style={styles.labeledTitle}>{t('automations.detail.groupDelivery')}</Text>
                  <Text style={styles.labeledValue} numberOfLines={1}>
                    {`${schedule.groupDelivery.groupName || schedule.groupDelivery.groupId.slice(0, 8)} · ${t(
                      schedule.groupDelivery.sender === 'assistant'
                        ? 'automations.detail.groupSenderAssistant'
                        : 'automations.detail.groupSenderBot',
                    )}`}
                  </Text>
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
                hitSlop={spacing.sm}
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
                  testID: 'automations.detail.retryRuns',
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
      colors,
      deleteDisabled,
      detailError,
      detailLoading,
      deviceName,
      editDisabled,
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
      runNowDisabled,
      runsError,
      executor,
      executorUptime,
      schedule.groupDelivery,
      schedule.prompt,
      schedule.status,
      schedule.summaryOnly,
      schedule.targetSessionId,
      schedule.timezone,
      schedule.workingDir,
      styles,
      summary,
      t,
      toggleDisabled,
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
    const showLoadMore = visibleRuns.length > 0 && hasMoreRuns && online && Boolean(onLoadMoreRuns);
    if (!showLoadMore) return undefined;
    return (
      <View style={styles.footerContainer}>
        <View style={[styles.runCardSlice, styles.runCardSliceLast]}>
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
      onScrollBeginDrag={closeOpenRunSwipe}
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
      paddingTop: spacing.xs,
    },
    headerCard: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.xs,
      padding: spacing.lg,
    },
    headerTitleRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    scheduleDot: {
      borderRadius: radius.pill,
      height: 8,
      width: 8,
    },
    scheduleDotSmall: {
      borderRadius: radius.pill,
      height: 7,
      width: 7,
    },
    title: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.title,
      lineHeight: lineHeight.title,
      fontWeight: fontWeight.semibold,
    },
    metaLine: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    metaText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    summaryText: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    footnote: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingHorizontal: spacing.xs,
    },
    runNowCta: {
      alignItems: 'center',
      backgroundColor: c.cta,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'center',
      minHeight: 48,
      paddingHorizontal: spacing.lg,
    },
    runNowCtaText: {
      color: c.ctaText,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
    },
    actionRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 50,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    actionRowDisabled: {
      opacity: 0.45,
    },
    actionRowLabel: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    dangerRowLabel: {
      color: c.destructive,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    section: {
      gap: spacing.sm,
    },
    runsSectionHeader: {
      gap: spacing.sm,
      marginBottom: spacing.sm,
    },
    sectionHeader: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
    },
    sectionLabel: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      paddingHorizontal: spacing.xs,
    },
    inlineButton: {
      minHeight: 32,
      justifyContent: 'center',
      paddingHorizontal: spacing.xs,
    },
    inlineButtonText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    card: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    cardRow: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      minHeight: 50,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    rowTitle: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    configLoadingRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    configBlock: {
      gap: spacing.xs,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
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
      minHeight: 32,
      paddingTop: spacing.xs,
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
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    infoPathValue: {
      color: c.textSecondary,
      flex: 1,
      fontFamily: monoFont,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    labeledRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    labeledTitle: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    labeledValue: {
      color: c.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      textAlign: 'right',
    },
    divider: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
      marginLeft: spacing.lg,
    },
    loadingBox: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      paddingVertical: spacing.xl,
    },
    errorStack: {
      gap: spacing.sm,
    },
    emptyCard: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    emptyText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    runCardSlice: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderRightWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    runCardSliceFirst: {
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    runCardSliceLast: {
      borderBottomLeftRadius: radius.container,
      borderBottomRightRadius: radius.container,
      borderBottomWidth: StyleSheet.hairlineWidth,
    },
    runRow: {
      backgroundColor: c.surfaceElevated,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    runMain: {
      gap: spacing.xs,
    },
    runTopLine: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    runDot: {
      borderRadius: radius.pill,
      height: 7,
      width: 7,
    },
    runTitle: {
      color: c.textPrimary,
      flexShrink: 1,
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
    runSwipeDelete: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      justifyContent: 'center',
      width: 64,
    },
    footerContainer: {
      paddingBottom: spacing.xl,
    },
    loadMoreRow: {
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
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
