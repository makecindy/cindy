import { memo, useCallback, useMemo } from 'react';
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
import { ChevronDown, Monitor, Search, X } from 'lucide-react-native';
import { summarizeSchedule } from '@cindy/maker-shared/schedule-model';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import {
  MainWindowActionButton,
  MainWindowEmptyState,
  StatusDot,
} from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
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
  type AutomationHostTarget,
  type AutomationsStatusFilter,
  type HostedAutomationItem,
} from './automationsModel';
import type { DeviceAutomationsState } from './useAutomationsData';

const LIST_PULL_UP_BOTTOM_THRESHOLD_PX = 120;
const SWITCH_HIT_SLOP = { top: 10, bottom: 10, left: 6, right: 6 };
const SEGMENT_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 };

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
  onOpen(item: HostedAutomationItem): void;
  onToggle(item: HostedAutomationItem, nextActive: boolean): void;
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
  onOpen,
  onToggle,
}: AutomationRowProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { schedule, deviceName, online } = item;
  const summary = useMemo(
    () => summarizeSchedule(schedule, [], nowMs, automationsPresentationLocalizer),
    [schedule, nowMs],
  );
  const tone = automationStatusTone(schedule.status, isRunning);
  const isPaused = schedule.status === 'paused';
  const subtitle = online ? summary.subtitle : `${summary.subtitle} · ${offlineLabel}`;

  return (
    <View
      style={[
        styles.rowCard,
        isFirst && styles.rowCardFirst,
        isLast && styles.rowCardLast,
        selected && styles.rowSelected,
      ]}
    >
      {!isFirst ? <View style={styles.divider} /> : null}
      <View style={styles.rowInner}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${summary.title}, ${summary.statusLabel}`}
          onPress={() => onOpen(item)}
          style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
          testID={`automations.row.${schedule.id}`}
        >
          <View style={styles.dotSlot}>
            <StatusDot
              tone={tone === 'running' ? 'busy' : tone === 'active' ? 'ready' : 'muted'}
              pulsing={tone === 'running'}
            />
          </View>
          <View style={styles.rowTextCol}>
            <Text
              style={[styles.rowTitle, isPaused && styles.rowTitlePaused]}
              numberOfLines={1}
            >
              {summary.title}
            </Text>
            <View style={styles.rowMetaLine}>
              <Text style={styles.rowSubtitle} numberOfLines={1}>
                {subtitle}
              </Text>
              {showDeviceBadge ? (
                <View style={styles.deviceTag}>
                  <Text style={styles.deviceTagText} numberOfLines={1}>
                    {deviceName}
                  </Text>
                </View>
              ) : null}
            </View>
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
    </View>
  );
});

export function AutomationsDirectoryView({
  wide,
  targets,
  onlineTargetsCount,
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
  onOpenComputerPicker,
  onRefresh,
  onRetryFailedDevices,
  onLoadMoreItems,
  onOpenItem,
  onToggleItem,
  onConnectComputer,
  onCreate,
  onClearFilters,
}: AutomationsDirectoryViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const offlineLabel = t('automations.offline');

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
        onOpen={onOpenItem}
        onToggle={onToggleItem}
      />
    ),
    [
      busyKeys,
      hasMoreListItems,
      nowMs,
      offlineLabel,
      onOpenItem,
      onToggleItem,
      pagedItems.length,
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
      );
    }

    if (onlineTargetsCount === 0 && scopedTotalItems === 0) {
      return (
        <MainWindowEmptyState
          title={t('automations.empty.offlineTitle')}
          copy={t('automations.empty.offlineCopy')}
        />
      );
    }

    if (scopedTotalItems === 0) {
      return (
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
      );
    }

    return (
      <MainWindowEmptyState
        title={t('automations.empty.filteredTitle')}
        copy={t('automations.empty.filteredCopy')}
      >
        <MainWindowActionButton
          action={{
            label: t('automations.empty.clearFilters'),
            tone: 'secondary',
            onPress: onClearFilters,
          }}
          density="compact"
        />
      </MainWindowEmptyState>
    );
  }, [
    canCreate,
    colors.textSecondary,
    onClearFilters,
    onConnectComputer,
    onCreate,
    onlineTargetsCount,
    scopeInitialLoading,
    scopedTotalItems,
    styles.loadingWrap,
    t,
    targets.length,
  ]);

  const listHeaderNotices = useMemo(() => {
    const showSyncing = !scopeInitialLoading && scopedLoadingDevices.length > 0;
    if (!devicesError && !showSyncing && scopedDeviceErrors.length === 0) {
      return undefined;
    }
    return (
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
    );
  }, [
    colors.textSecondary,
    devicesError,
    onRetryFailedDevices,
    scopeInitialLoading,
    scopedDeviceErrors,
    scopedLoadingDevices,
    styles,
    t,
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
        <View style={styles.toolbarRow}>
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

          {targets.length > 1 ? (
            <Pressable
              accessibilityLabel={t('automations.a11y.chooseComputer')}
              accessibilityRole="button"
              onPress={onOpenComputerPicker}
              style={({ pressed }) => [
                styles.computerButton,
                deviceFilter ? styles.computerButtonFiltered : null,
                pressed && styles.pressed,
              ]}
              testID="automations.computerButton"
            >
              <Monitor
                color={deviceFilter ? colors.textPrimary : colors.textSecondary}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
              />
              <Text
                style={[
                  styles.computerButtonText,
                  deviceFilter ? styles.computerButtonTextFiltered : null,
                ]}
                numberOfLines={1}
              >
                {activeDeviceName}
              </Text>
              <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
        </View>

        <View style={styles.segmentedBar} accessibilityRole="tablist">
          {(['all', 'active', 'paused'] as const).map((filter) => {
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
        ListHeaderComponent={listHeaderNotices}
        ListEmptyComponent={renderEmptyComponent}
        ListFooterComponent={listFooter}
        onEndReached={onLoadMoreItems}
        onEndReachedThreshold={0.35}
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
      paddingTop: spacing.sm,
    },
    toolbarRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    searchBox: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flex: 1,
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
    computerButton: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.xs,
      maxWidth: 148,
      minHeight: 40,
      paddingHorizontal: spacing.md,
    },
    computerButtonFiltered: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    computerButtonText: {
      color: c.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    computerButtonTextFiltered: {
      color: c.textPrimary,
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
    noticesWrap: {
      gap: spacing.sm,
      marginBottom: spacing.md,
    },
    syncNoticeRow: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 36,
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
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'space-between',
      minHeight: 40,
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
      backgroundColor: c.surfaceElevated,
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
    loadingWrap: {
      alignItems: 'center',
      paddingVertical: spacing.xxl,
    },
    rowCard: {
      backgroundColor: c.surfaceElevated,
      overflow: 'hidden',
    },
    rowCardFirst: {
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
    },
    rowCardLast: {
      borderBottomLeftRadius: radius.container,
      borderBottomRightRadius: radius.container,
    },
    rowSelected: {
      backgroundColor: c.surfaceChip,
    },
    rowInner: {
      alignItems: 'center',
      flexDirection: 'row',
      minHeight: 64,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    rowMain: {
      alignItems: 'flex-start',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.sm,
      paddingRight: spacing.md,
    },
    dotSlot: {
      alignItems: 'center',
      height: lineHeight.body,
      justifyContent: 'center',
      width: 12,
    },
    rowTextCol: {
      flex: 1,
      gap: spacing.xs,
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
    rowMetaLine: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    rowSubtitle: {
      color: c.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    deviceTag: {
      backgroundColor: c.surfaceChip,
      borderRadius: radius.micro,
      maxWidth: 112,
      paddingHorizontal: spacing.xs + 2,
      paddingVertical: 1,
    },
    deviceTagText: {
      color: c.textTertiary,
      fontSize: typeScale.micro,
      lineHeight: lineHeight.micro,
      fontWeight: fontWeight.regular,
    },
    rowTrailing: {
      alignItems: 'center',
      justifyContent: 'center',
      minWidth: 40,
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
      marginLeft: spacing.lg + 12 + spacing.sm,
    },
    pressed: mobileInteractionStyles.pressed,
  });
