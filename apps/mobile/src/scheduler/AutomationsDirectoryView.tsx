import { memo, useCallback, useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  ChevronsUpDown,
  Clock,
  Monitor,
  Play,
  Search,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import { summarizeSchedule } from '@cindy/maker-shared/schedule-model';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import {
  MainWindowActionButton,
  MainWindowEmptyState,
} from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  NativePullDownMenu,
  usesNativePullDownMenu,
  type NativePullDownAction,
} from '@/platform/chrome';
import {
  ClassicSwipeable,
  type ClassicSwipeableMethods,
} from '@/platform/gestureHandler';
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
  type AutomationHostTarget,
  type AutomationsStatusFilter,
  type HostedAutomationItem,
} from './automationsModel';
import type { DeviceAutomationsState } from './useAutomationsData';

const LIST_PULL_UP_BOTTOM_THRESHOLD_PX = 120;
const SWITCH_HIT_SLOP = { top: 10, bottom: 10, left: 6, right: 6 };
const SEGMENT_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 };
const STATUS_FILTERS: readonly AutomationsStatusFilter[] = ['all', 'active', 'paused'];

export interface AutomationsDirectoryViewProps {
  wide: boolean;
  targets: readonly AutomationHostTarget[];
  onlineTargetsCount: number;
  byDevice: Readonly<Record<string, DeviceAutomationsState>>;
  deviceFilter: string;
  activeDeviceName: string;
  statusFilter: AutomationsStatusFilter;
  counts: { all: number; active: number; paused: number };
  query: string;
  pagedItems: readonly HostedAutomationItem[];
  totalFilteredCount: number;
  hasMoreListItems: boolean;
  scopedTotalItems: number;
  scopeInitialLoading: boolean;
  refreshing: boolean;
  devicesError: string | null;
  scopedLoadingDevices: readonly { deviceId: string; deviceName: string }[];
  scopedDeviceErrors: readonly { deviceId: string; deviceName: string; error: string }[];
  busyKeys: ReadonlySet<string>;
  runningKeys: ReadonlySet<string>;
  selectedKey: string | null;
  showDeviceBadge: boolean;
  canCreate: boolean;
  nowMs: number;
  onQueryChange(next: string): void;
  onStatusFilterChange(next: AutomationsStatusFilter): void;
  onDeviceFilterChange(next: string): void;
  onOpenComputerPicker(): void;
  onRefresh(): Promise<void>;
  onRetryFailedDevices(): void;
  onLoadMoreItems(): void;
  onOpenItem(item: HostedAutomationItem): void;
  onToggleItem(item: HostedAutomationItem, nextActive: boolean): void;
  onRunNowItem(item: HostedAutomationItem): void;
  onDeleteItem(item: HostedAutomationItem): void;
  onConnectComputer(): void;
  onCreate(): void;
  onClearFilters(): void;
}

function statusDotColor(
  tone: ReturnType<typeof automationStatusTone>,
  colors: ThemeColors,
  executor?: ReturnType<typeof deriveAutomationExecutor>,
): string {
  if (executor?.supported) {
    if (executor.state === 'circuit_open' || executor.state === 'unresponsive') return colors.statusError;
    if (executor.state === 'running' || executor.state === 'starting' || executor.state === 'restarting') {
      return colors.statusAccent;
    }
  }
  if (tone === 'running') return colors.statusAccent;
  if (tone === 'active') return colors.statusReady;
  return colors.borderStrong;
}

/**
 * Lightweight, theme-native grayscale pill switch for virtualized automation lists on non-iOS.
 * Avoids instantiating a native Jetpack Compose Host per list item while
 * keeping a 44pt touch target and full switch accessibility semantics.
 */
const CompactAutomationSwitch = memo(function CompactAutomationSwitch({
  accessibilityLabel,
  disabled,
  onValueChange,
  testID,
  value,
}: {
  accessibilityLabel: string;
  disabled?: boolean;
  onValueChange(next: boolean): void;
  testID?: string;
  value: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: Boolean(disabled) }}
      disabled={disabled}
      hitSlop={SWITCH_HIT_SLOP}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => [
        styles.switchTrack,
        value ? styles.switchTrackOn : styles.switchTrackOff,
        pressed && !disabled && styles.pressed,
        disabled && styles.switchDisabled,
      ]}
      testID={testID}
    >
      <View
        style={[
          styles.switchThumb,
          value ? styles.switchThumbOn : styles.switchThumbOff,
        ]}
      />
    </Pressable>
  );
});

interface AutomationRowProps {
  item: HostedAutomationItem;
  isFirst: boolean;
  isLast: boolean;
  isBusy: boolean;
  isRunning: boolean;
  selected: boolean;
  showDeviceBadge: boolean;
  nowMs: number;
  offlineLabel: string;
  toggleA11yLabel: string;
  runNowLabel: string;
  deleteLabel: string;
  onWillOpenSwipe(ref: ClassicSwipeableMethods | null): void;
  onOpen(item: HostedAutomationItem): void;
  onToggle(item: HostedAutomationItem, nextActive: boolean): void;
  onRunNow(item: HostedAutomationItem): void;
  onDelete(item: HostedAutomationItem): void;
}

const AutomationRow = memo(function AutomationRow({
  item,
  isFirst,
  isLast,
  isBusy,
  isRunning,
  selected,
  showDeviceBadge,
  nowMs,
  offlineLabel,
  toggleA11yLabel,
  runNowLabel,
  deleteLabel,
  onWillOpenSwipe,
  onOpen,
  onToggle,
  onRunNow,
  onDelete,
}: AutomationRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const swipeRef = useRef<ClassicSwipeableMethods | null>(null);
  const { schedule, deviceName, online } = item;
  const summary = useMemo(
    () => summarizeSchedule(schedule, [], nowMs, automationsPresentationLocalizer),
    [schedule, nowMs],
  );
  const tone = automationStatusTone(schedule.status, isRunning);
  const executor = deriveAutomationExecutor(schedule);
  const isPaused = schedule.status === 'paused';
  const subtitleLine = [
    summary.subtitle,
    !online ? offlineLabel : '',
    showDeviceBadge ? deviceName : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const actionDisabled = !online || isBusy;

  const renderLeadingRunAction = () => (
    <Pressable
      accessibilityLabel={runNowLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: actionDisabled }}
      disabled={actionDisabled}
      onPress={() => {
        swipeRef.current?.close();
        onRunNow(item);
      }}
      style={({ pressed }) => [
        styles.swipeAction,
        pressed && !actionDisabled && styles.pressed,
        actionDisabled && styles.swipeActionDisabled,
      ]}
      testID={`automations.swipeRun.${schedule.id}`}
    >
      <Play color={colors.statusReady} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    </Pressable>
  );

  const renderTrailingDeleteAction = () => (
    <Pressable
      accessibilityLabel={deleteLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: actionDisabled }}
      disabled={actionDisabled}
      onPress={() => {
        swipeRef.current?.close();
        onDelete(item);
      }}
      style={({ pressed }) => [
        styles.swipeAction,
        pressed && !actionDisabled && styles.pressed,
        actionDisabled && styles.swipeActionDisabled,
      ]}
      testID={`automations.swipeDelete.${schedule.id}`}
    >
      <Trash2 color={colors.destructive} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    </Pressable>
  );

  return (
    <View
      style={[
        styles.rowCard,
        isFirst && styles.rowCardFirst,
        isLast && styles.rowCardLast,
      ]}
    >
      {!isFirst ? <View style={styles.divider} /> : null}
      <ClassicSwipeable
        ref={swipeRef}
        renderLeftActions={renderLeadingRunAction}
        renderRightActions={renderTrailingDeleteAction}
        overshootLeft={false}
        overshootRight={false}
        onSwipeableWillOpen={() => onWillOpenSwipe(swipeRef.current)}
      >
        <View style={[styles.rowInner, selected && styles.rowSelected]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${summary.title}, ${summary.statusLabel}`}
            onPress={() => {
              swipeRef.current?.close();
              onOpen(item);
            }}
            style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
            testID={`automations.row.${schedule.id}`}
          >
            <View style={styles.dotSlot}>
              <View style={[styles.statusDot, { backgroundColor: statusDotColor(tone, colors, executor) }]} />
            </View>
            <View style={styles.rowTextCol}>
              <Text
                style={[styles.rowTitle, isPaused && styles.rowTitlePaused]}
                numberOfLines={1}
              >
                {summary.title}
              </Text>
              <Text style={styles.rowSubtitle} numberOfLines={1}>
                {subtitleLine}
              </Text>
            </View>
          </Pressable>

          {schedule.status !== 'expired' ? (
            <View style={styles.rowTrailing}>
              {isBusy ? (
                <ActivityIndicator color={colors.textSecondary} size="small" />
              ) : (
                <CompactAutomationSwitch
                  accessibilityLabel={toggleA11yLabel}
                  disabled={!online || isBusy}
                  onValueChange={(next) => onToggle(item, next)}
                  testID={`automations.switch.${schedule.id}`}
                  value={schedule.status === 'active'}
                />
              )}
            </View>
          ) : null}
        </View>
      </ClassicSwipeable>
    </View>
  );
});

/**
 * Android / cross-platform automations directory aligned with iOS hierarchy:
 * - Full-width search bar stacked directly above the 3-segment status filter bar.
 * - Grouped list section header showing filtered count on the left and an inline
 *   anchored pull-down computer Menu on the right (with fallback to the sheet picker).
 * - Clean dot-separated row metadata, lightweight grayscale Toggle switch, and
 *   leading Run Now / trailing Delete SwipeActions via `ClassicSwipeable`.
 */
export function AutomationsDirectoryView({
  wide,
  targets,
  onlineTargetsCount,
  byDevice,
  deviceFilter,
  activeDeviceName,
  statusFilter,
  counts,
  query,
  pagedItems,
  totalFilteredCount,
  hasMoreListItems,
  scopedTotalItems,
  scopeInitialLoading,
  refreshing,
  devicesError,
  scopedLoadingDevices,
  scopedDeviceErrors,
  busyKeys,
  runningKeys,
  selectedKey,
  showDeviceBadge,
  canCreate,
  nowMs,
  onQueryChange,
  onStatusFilterChange,
  onDeviceFilterChange,
  onOpenComputerPicker,
  onRefresh,
  onRetryFailedDevices,
  onLoadMoreItems,
  onOpenItem,
  onToggleItem,
  onRunNowItem,
  onDeleteItem,
  onConnectComputer,
  onCreate,
  onClearFilters,
}: AutomationsDirectoryViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const openSwipeRef = useRef<ClassicSwipeableMethods | null>(null);
  const offlineLabel = t('automations.offline');
  const runNowLabel = t('automations.actions.runNow');
  const deleteLabel = t('automations.actions.delete');
  const nativeMenu = usesNativePullDownMenu();

  const handleWillOpenSwipe = useCallback((ref: ClassicSwipeableMethods | null) => {
    if (openSwipeRef.current && openSwipeRef.current !== ref) {
      openSwipeRef.current.close();
    }
    openSwipeRef.current = ref;
  }, []);

  const closeOpenSwipe = useCallback(() => {
    openSwipeRef.current?.close();
    openSwipeRef.current = null;
  }, []);

  const keyExtractor = useCallback((item: HostedAutomationItem) => item.key, []);

  const handleListScrollNearEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!hasMoreListItems) return;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      if (contentSize.height <= 0) return;
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      if (distanceFromBottom <= LIST_PULL_UP_BOTTOM_THRESHOLD_PX) {
        onLoadMoreItems();
      }
    },
    [hasMoreListItems, onLoadMoreItems],
  );

  const computerMenuActions = useMemo<NativePullDownAction[]>(() => {
    const items: NativePullDownAction[] = [
      {
        id: '__all__',
        title: t('automations.allComputers'),
        state: !deviceFilter ? 'on' : 'off',
      },
    ];
    for (const target of targets) {
      const deviceState = byDevice[target.deviceId];
      const subtitle = !target.online
        ? t('automations.offline')
        : deviceState?.loading
          ? t('automations.computerStatus.syncing')
          : deviceState?.error
            ? t('automations.computerStatus.failed')
            : deviceState?.loadedOnce
              ? t('automations.computerStatus.count', { count: deviceState.schedules.length })
              : undefined;
      items.push({
        id: target.deviceId,
        title: target.deviceName,
        subtitle,
        state: deviceFilter === target.deviceId ? 'on' : 'off',
      });
    }
    return items;
  }, [byDevice, deviceFilter, t, targets]);

  const handleComputerMenuSelect = useCallback(
    (id: string) => {
      onDeviceFilterChange(id === '__all__' ? '' : id);
    },
    [onDeviceFilterChange],
  );

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<HostedAutomationItem>) => (
      <AutomationRow
        item={item}
        isFirst={index === 0}
        isLast={index === pagedItems.length - 1 && !hasMoreListItems}
        isBusy={busyKeys.has(item.key)}
        isRunning={runningKeys.has(item.key)}
        selected={wide && selectedKey === item.key}
        showDeviceBadge={showDeviceBadge}
        nowMs={nowMs}
        offlineLabel={offlineLabel}
        toggleA11yLabel={t('automations.a11y.toggleSchedule', {
          name: item.schedule.name || item.schedule.id,
        })}
        runNowLabel={runNowLabel}
        deleteLabel={deleteLabel}
        onWillOpenSwipe={handleWillOpenSwipe}
        onOpen={onOpenItem}
        onToggle={onToggleItem}
        onRunNow={onRunNowItem}
        onDelete={onDeleteItem}
      />
    ),
    [
      busyKeys,
      deleteLabel,
      handleWillOpenSwipe,
      hasMoreListItems,
      nowMs,
      offlineLabel,
      onDeleteItem,
      onOpenItem,
      onRunNowItem,
      onToggleItem,
      pagedItems.length,
      runNowLabel,
      runningKeys,
      selectedKey,
      showDeviceBadge,
      t,
      wide,
    ],
  );

  const renderEmptyComponent = useCallback(() => {
    if (scopeInitialLoading) {
      return (
        <View style={styles.loadingWrap}>
          <ActivityIndicator color={colors.textSecondary} />
        </View>
      );
    }

    if (targets.length === 0) {
      return (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyIconBadge}>
            <Monitor color={colors.textTertiary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
          </View>
          <MainWindowEmptyState
            title={t('automations.empty.noComputerTitle')}
            copy={t('automations.empty.noComputerCopy')}
          >
            <MainWindowActionButton
              action={{
                label: t('automations.empty.connectComputer'),
                tone: 'primary',
                onPress: onConnectComputer,
                testID: 'automations.empty.connectComputer',
              }}
              density="compact"
            />
          </MainWindowEmptyState>
        </View>
      );
    }

    if (onlineTargetsCount === 0 && scopedTotalItems === 0) {
      return (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyIconBadge}>
            <WifiOff color={colors.textTertiary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
          </View>
          <MainWindowEmptyState
            title={t('automations.empty.offlineTitle')}
            copy={t('automations.empty.offlineCopy')}
          />
        </View>
      );
    }

    if (scopedTotalItems === 0) {
      return (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyIconBadge}>
            <Clock color={colors.textTertiary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
          </View>
          <MainWindowEmptyState
            title={t('automations.empty.noneTitle')}
            copy={t('automations.empty.noneCopy')}
          >
            {canCreate ? (
              <MainWindowActionButton
                action={{
                  label: t('automations.create'),
                  tone: 'primary',
                  onPress: onCreate,
                  testID: 'automations.empty.create',
                }}
                density="compact"
              />
            ) : null}
          </MainWindowEmptyState>
        </View>
      );
    }

    return (
      <View style={styles.emptyWrap}>
        <View style={styles.emptyIconBadge}>
          <Search color={colors.textTertiary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
        </View>
        <MainWindowEmptyState
          title={t('automations.empty.filteredTitle')}
          copy={t('automations.empty.filteredCopy')}
        >
          <MainWindowActionButton
            action={{
              label: t('automations.empty.clearFilters'),
              tone: 'secondary',
              onPress: onClearFilters,
              testID: 'automations.empty.clearFilters',
            }}
            density="compact"
          />
        </MainWindowEmptyState>
      </View>
    );
  }, [
    canCreate,
    colors.textSecondary,
    colors.textTertiary,
    onClearFilters,
    onConnectComputer,
    onCreate,
    onlineTargetsCount,
    scopeInitialLoading,
    scopedTotalItems,
    styles.emptyIconBadge,
    styles.emptyWrap,
    styles.loadingWrap,
    t,
    targets.length,
  ]);

  const listHeader = useMemo(() => {
    const showSyncing = !scopeInitialLoading && scopedLoadingDevices.length > 0;
    const hasNotices = Boolean(devicesError || showSyncing || scopedDeviceErrors.length > 0);
    const showSectionHeader = targets.length > 1 || (!scopeInitialLoading && totalFilteredCount > 0);
    if (!hasNotices && !showSectionHeader) return undefined;

    const computerTrigger = (
      <Pressable
        accessibilityLabel={t('automations.a11y.chooseComputer')}
        accessibilityRole="button"
        hitSlop={spacing.xs}
        onPress={nativeMenu ? undefined : onOpenComputerPicker}
        style={({ pressed }) => [styles.computerMenuTrigger, pressed && styles.pressed]}
        testID="automations.computerButton"
      >
        <Monitor
          color={deviceFilter ? colors.textPrimary : colors.textSecondary}
          size={iconSize.xs}
          strokeWidth={iconStroke.regular}
        />
        <Text
          style={[
            styles.computerMenuText,
            deviceFilter ? styles.computerMenuTextActive : null,
          ]}
          numberOfLines={1}
        >
          {activeDeviceName}
        </Text>
        <ChevronsUpDown
          color={colors.textTertiary}
          size={iconSize.xs}
          strokeWidth={iconStroke.regular}
        />
      </Pressable>
    );

    return (
      <View style={styles.listHeaderWrap}>
        {hasNotices ? (
          <View style={styles.noticesWrap}>
            {devicesError ? <ErrorNotice message={devicesError} /> : null}
            {showSyncing ? (
              <View style={styles.syncNoticeRow} testID="automations.syncingDevices">
                <ActivityIndicator color={colors.textSecondary} size="small" />
                <Text style={styles.syncNoticeText} numberOfLines={1}>
                  {t('automations.syncingDevices', {
                    devices: scopedLoadingDevices.map((entry) => entry.deviceName).join(', '),
                  })}
                </Text>
              </View>
            ) : null}
            {scopedDeviceErrors.length > 0 ? (
              <View style={styles.partialErrorRow} testID="automations.partialLoadError">
                <AlertCircle
                  color={colors.statusError}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.regular}
                />
                <Text style={styles.partialErrorNote} numberOfLines={2}>
                  {t('automations.partialLoadError', {
                    devices: scopedDeviceErrors.map((entry) => entry.deviceName).join(', '),
                  })}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  hitSlop={spacing.sm}
                  onPress={onRetryFailedDevices}
                  style={({ pressed }) => [styles.retryPill, pressed && styles.pressed]}
                  testID="automations.retryFailedDevices"
                >
                  <Text style={styles.retryPillText}>{t('automations.actions.retry')}</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}

        {showSectionHeader ? (
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionHeaderCount} numberOfLines={1}>
              {t('automations.computerStatus.count', { count: totalFilteredCount })}
            </Text>
            {targets.length > 1 ? (
              nativeMenu ? (
                <NativePullDownMenu
                  accessibilityLabel={t('automations.a11y.chooseComputer')}
                  actions={computerMenuActions}
                  onAction={handleComputerMenuSelect}
                  testID="automations.computerButton"
                >
                  {computerTrigger}
                </NativePullDownMenu>
              ) : (
                computerTrigger
              )
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }, [
    activeDeviceName,
    colors.statusError,
    colors.textPrimary,
    colors.textSecondary,
    colors.textTertiary,
    computerMenuActions,
    deviceFilter,
    devicesError,
    handleComputerMenuSelect,
    nativeMenu,
    onOpenComputerPicker,
    onRetryFailedDevices,
    scopeInitialLoading,
    scopedDeviceErrors,
    scopedLoadingDevices,
    styles,
    t,
    targets.length,
    totalFilteredCount,
  ]);

  const listFooter = useMemo(() => {
    if (scopeInitialLoading || !hasMoreListItems) return undefined;
    return (
      <View style={[styles.rowCard, styles.rowCardLast]}>
        <View style={styles.divider} />
        <Pressable
          accessibilityRole="button"
          onPress={onLoadMoreItems}
          style={({ pressed }) => [styles.listLoadMoreRow, pressed && styles.pressed]}
          testID="automations.list.loadMore"
        >
          <Text style={styles.listLoadMoreText}>
            {t('automations.loadMoreItems', {
              shown: pagedItems.length,
              total: totalFilteredCount,
            })}
          </Text>
        </Pressable>
      </View>
    );
  }, [
    hasMoreListItems,
    onLoadMoreItems,
    pagedItems.length,
    scopeInitialLoading,
    styles,
    t,
    totalFilteredCount,
  ]);

  return (
    <View style={[styles.directory, wide && styles.sidebar]}>
      <View style={styles.toolbar}>
        <View style={styles.searchBox}>
          <Search color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          <TextInput
            value={query}
            onChangeText={onQueryChange}
            placeholder={t('automations.searchPlaceholder')}
            placeholderTextColor={colors.textPlaceholder}
            returnKeyType="search"
            style={styles.searchInput}
            testID="automations.search"
          />
          {query ? (
            <Pressable
              accessibilityLabel={t('automations.a11y.clearSearch')}
              accessibilityRole="button"
              hitSlop={spacing.sm}
              onPress={() => onQueryChange('')}
              style={styles.clearSearchButton}
            >
              <X color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
        </View>

        <View style={styles.segmentedBar} accessibilityRole="tablist">
          {STATUS_FILTERS.map((filter) => {
            const isSelected = statusFilter === filter;
            const count = counts[filter];
            return (
              <Pressable
                key={filter}
                accessibilityLabel={
                  count > 0
                    ? `${t(`automations.filters.${filter}`)} ${count}`
                    : t(`automations.filters.${filter}`)
                }
                accessibilityRole="tab"
                accessibilityState={{ selected: isSelected }}
                hitSlop={SEGMENT_HIT_SLOP}
                onPress={() => onStatusFilterChange(filter)}
                style={({ pressed }) => [
                  styles.segmentItem,
                  isSelected && styles.segmentItemSelected,
                  pressed && styles.pressed,
                ]}
                testID={`automations.filter.${filter}`}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.segmentLabel,
                    isSelected && styles.segmentLabelSelected,
                  ]}
                >
                  {t(`automations.filters.${filter}`)}
                </Text>
                {count > 0 ? (
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.segmentCount,
                      isSelected && styles.segmentCountSelected,
                    ]}
                  >
                    {count}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>

      <FlatList
        data={scopeInitialLoading ? [] : pagedItems}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={renderEmptyComponent}
        ListFooterComponent={listFooter}
        onEndReached={onLoadMoreItems}
        onEndReachedThreshold={0.35}
        onScrollBeginDrag={closeOpenSwipe}
        onScrollEndDrag={handleListScrollNearEnd}
        onMomentumScrollEnd={handleListScrollNearEnd}
        contentContainerStyle={styles.listContent}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        initialNumToRender={14}
        maxToRenderPerBatch={10}
        windowSize={7}
        removeClippedSubviews={Platform.OS === 'android'}
        refreshControl={
          <RefreshControl
            colors={[colors.textSecondary]}
            progressBackgroundColor={colors.surfaceElevated}
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={colors.textSecondary}
          />
        }
        testID="automations.list"
      />
    </View>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    directory: {
      flex: 1,
    },
    sidebar: {
      borderRightColor: c.border,
      borderRightWidth: StyleSheet.hairlineWidth,
      flex: 0,
      width: 340,
    },
    toolbar: {
      gap: spacing.sm,
      paddingBottom: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.xs,
    },
    searchBox: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 40,
      paddingHorizontal: spacing.md,
    },
    searchInput: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
      paddingVertical: spacing.xs,
    },
    clearSearchButton: {
      alignItems: 'center',
      height: 24,
      justifyContent: 'center',
      width: 24,
    },
    segmentedBar: {
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.xs,
      padding: 3,
    },
    segmentItem: {
      alignItems: 'center',
      borderRadius: radius.control,
      flex: 1,
      flexDirection: 'row',
      gap: spacing.xs,
      justifyContent: 'center',
      minHeight: 34,
      paddingHorizontal: spacing.xs,
    },
    segmentItemSelected: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    segmentLabel: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    segmentLabelSelected: {
      color: c.textPrimary,
      fontWeight: fontWeight.medium,
    },
    segmentCount: {
      color: c.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontVariant: ['tabular-nums'],
      fontWeight: fontWeight.regular,
    },
    segmentCountSelected: {
      color: c.textSecondary,
      fontWeight: fontWeight.medium,
    },
    listContent: {
      flexGrow: 1,
      paddingBottom: spacing.xxl,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.xs,
    },
    listHeaderWrap: {
      gap: spacing.sm,
      marginBottom: spacing.sm,
    },
    noticesWrap: {
      gap: spacing.sm,
    },
    syncNoticeRow: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 40,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    syncNoticeText: {
      color: c.textSecondary,
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    partialErrorRow: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'space-between',
      minHeight: 44,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    partialErrorNote: {
      color: c.textSecondary,
      flex: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    retryPill: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.control,
      justifyContent: 'center',
      minHeight: 30,
      paddingHorizontal: spacing.md,
    },
    retryPillText: {
      color: c.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    sectionHeaderRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      minHeight: 32,
      paddingHorizontal: spacing.xs,
    },
    sectionHeaderCount: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    computerMenuTrigger: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
      maxWidth: 180,
      minHeight: 32,
      paddingHorizontal: spacing.xs,
    },
    computerMenuText: {
      color: c.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    computerMenuTextActive: {
      color: c.textPrimary,
      fontWeight: fontWeight.medium,
    },
    loadingWrap: {
      alignItems: 'center',
      paddingVertical: spacing.xxl,
    },
    emptyWrap: {
      alignItems: 'center',
      paddingTop: spacing.xl,
    },
    emptyIconBadge: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.pill,
      height: 52,
      justifyContent: 'center',
      marginBottom: spacing.xs,
      width: 52,
    },
    rowCard: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderLeftWidth: StyleSheet.hairlineWidth,
      borderRightWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    rowCardFirst: {
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    rowCardLast: {
      borderBottomLeftRadius: radius.container,
      borderBottomRightRadius: radius.container,
      borderBottomWidth: StyleSheet.hairlineWidth,
    },
    rowSelected: {
      backgroundColor: c.surfaceChip,
    },
    rowInner: {
      alignItems: 'center',
      backgroundColor: c.surfaceElevated,
      flexDirection: 'row',
      minHeight: 62,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm + 2,
    },
    rowMain: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.sm + 2,
      paddingRight: spacing.md,
    },
    dotSlot: {
      alignItems: 'center',
      justifyContent: 'center',
      width: 10,
    },
    statusDot: {
      borderRadius: radius.pill,
      height: 8,
      width: 8,
    },
    rowTextCol: {
      flex: 1,
      gap: 3,
    },
    rowTitle: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    rowTitlePaused: {
      color: c.textSecondary,
      fontWeight: fontWeight.regular,
    },
    rowSubtitle: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    rowTrailing: {
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: 40,
    },
    swipeAction: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      justifyContent: 'center',
      width: 68,
    },
    swipeActionDisabled: {
      opacity: 0.4,
    },
    switchTrack: {
      borderRadius: radius.pill,
      height: 24,
      justifyContent: 'center',
      paddingHorizontal: 3,
      width: 40,
    },
    switchTrackOn: {
      backgroundColor: c.cta,
    },
    switchTrackOff: {
      backgroundColor: c.surfaceChip,
      borderColor: c.borderStrong,
      borderWidth: StyleSheet.hairlineWidth,
    },
    switchDisabled: {
      opacity: 0.45,
    },
    switchThumb: {
      borderRadius: radius.pill,
      height: 18,
      width: 18,
    },
    switchThumbOn: {
      alignSelf: 'flex-end',
      backgroundColor: c.ctaText,
    },
    switchThumbOff: {
      alignSelf: 'flex-start',
      backgroundColor: c.surfaceElevated,
    },
    divider: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
      marginLeft: spacing.lg + 10 + spacing.sm + 2,
    },
    listLoadMoreRow: {
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    listLoadMoreText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    pressed: mobileInteractionStyles.pressed,
  });
