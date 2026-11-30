import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  Monitor,
  Plus,
  Search,
  Timer,
  X,
} from 'lucide-react-native';
import { describeScheduleDeletePreview } from '@cindy/maker-shared/schedule-delete';
import { summarizeSchedule } from '@cindy/maker-shared/schedule-model';
import type { RemoteScheduleRun, RemoteScheduleWriteInput } from '@cindy/maker-shared/schedule-types';
import { useAuth } from '@/auth/AuthContext';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import {
  MainWindowActionButton,
  MainWindowEmptyState,
  StatusDot,
} from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { formatRemoteError } from '@/device-link/remoteStatus';
import {
  SimpleStackHeader,
  simpleScreenSafeAreaEdges,
} from '@/platform/chrome/SimpleStackHeader';
import { NewTaskSelectionRow } from '@/session/NewTaskSelectionRow';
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
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { goBackGuarded } from '@/utils/backGuard';
import { useGuardedPush } from '@/utils/useGuardedPush';
import {
  AutomationDetailModal,
  AutomationDetailPane,
} from './AutomationDetailSheet';
import { AutomationFormSheet } from './AutomationFormSheet';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  LIST_INITIAL_VISIBLE_COUNT,
  LIST_VISIBLE_PAGE_STEP,
  automationStatusTone,
  countHostedAutomationsByStatus,
  mergeHydratedSchedule,
  selectHostedAutomations,
  type AutomationsStatusFilter,
  type HostedAutomationItem,
} from './automationsModel';
import { remoteScheduleEventStore } from './remoteScheduleEvents';
import { useAutomationsData } from './useAutomationsData';

const NOW_TICK_INTERVAL_MS = 30_000;
const RUNS_EVENT_DEBOUNCE_MS = 800;
const LIST_PULL_UP_BOTTOM_THRESHOLD_PX = 120;
const EMPTY_RUNS: readonly RemoteScheduleRun[] = [];
const SWITCH_HIT_SLOP = { top: 10, bottom: 10, left: 6, right: 6 };
const SEGMENT_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 };

export default function AutomationsScreen({ initialDeviceId = '' }: { initialDeviceId?: string }) {
  const auth = useAuth();
  return <AutomationsDirectory key={auth.accountGeneration} initialDeviceId={initialDeviceId} />;
}

/**
 * Lightweight, theme-native grayscale pill switch for virtualized automation lists.
 * Avoids instantiating a native Jetpack Compose / SwiftUI Host per list item while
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

function AutomationsDirectory({ initialDeviceId }: { initialDeviceId: string }) {
  const router = useRouter();
  const guardedPush = useGuardedPush();
  const focused = useIsFocused();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const wide = width >= 768;

  const data = useAutomationsData(focused);
  const {
    createAutomation,
    deleteAutomation,
    deleteRun,
    loadMoreRuns,
    loadRuns,
    loadScheduleDetail,
    markRunRead,
    markScheduleRunsRead,
    previewDelete,
    refresh,
    retryFailedDevices,
    runNow,
    toggleStatus,
    updateAutomation,
  } = data;

  const [deviceFilter, setDeviceFilter] = useState(initialDeviceId);
  const [statusFilter, setStatusFilter] = useState<AutomationsStatusFilter>('all');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [visibleLimit, setVisibleLimit] = useState(LIST_INITIAL_VISIBLE_COUNT);
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  const [devicePickerSnap, setDevicePickerSnap] = useState<ContextSheetSnap>('half');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detailSnap, setDetailSnap] = useState<ContextSheetSnap>('half');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [formState, setFormState] = useState<{
    mode: 'create' | 'edit';
    item?: HostedAutomationItem;
  } | null>(null);

  const lastRunsEventVersionRef = useRef<number | null>(null);
  const runsEventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset progressive list window whenever filters or search query change.
  useEffect(() => {
    setVisibleLimit(LIST_INITIAL_VISIBLE_COUNT);
  }, [deviceFilter, statusFilter, deferredQuery]);

  // Refresh relative timestamps on a calm 30s cadence only while focused.
  useEffect(() => {
    if (!focused) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), NOW_TICK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [focused]);

  // Sync device filter if initialDeviceId changes (e.g., navigating from a deep link).
  useEffect(() => {
    if (initialDeviceId) setDeviceFilter(initialDeviceId);
  }, [initialDeviceId]);

  // Clear stale device filter if the selected device disappears after roster refresh.
  useEffect(() => {
    if (
      deviceFilter &&
      data.targets.length > 0 &&
      !data.targets.some((target) => target.deviceId === deviceFilter)
    ) {
      setDeviceFilter('');
    }
  }, [data.targets, deviceFilter]);

  const counts = useMemo(
    () => countHostedAutomationsByStatus(data.items, deviceFilter),
    [data.items, deviceFilter],
  );

  const visibleItems = useMemo(
    () =>
      selectHostedAutomations({
        items: data.items,
        deviceId: deviceFilter,
        statusFilter,
        query: deferredQuery,
      }),
    [data.items, deferredQuery, deviceFilter, statusFilter],
  );

  const pagedItems = useMemo(
    () => (visibleItems.length > visibleLimit ? visibleItems.slice(0, visibleLimit) : visibleItems),
    [visibleItems, visibleLimit],
  );
  const hasMoreListItems = visibleItems.length > pagedItems.length;

  const rawSelectedItem = useMemo(
    () => data.items.find((item) => item.key === selectedKey) ?? null,
    [data.items, selectedKey],
  );

  const selectedDetailState = rawSelectedItem ? data.detailByKey[rawSelectedItem.key] : undefined;

  const selectedItem = useMemo(
    () => (rawSelectedItem ? mergeHydratedSchedule(rawSelectedItem, selectedDetailState?.schedule) : null),
    [rawSelectedItem, selectedDetailState?.schedule],
  );

  // Auto-select first item on wide layouts when selection is empty or deleted.
  useEffect(() => {
    if (!wide) return;
    if (rawSelectedItem) return;
    if (visibleItems[0]) setSelectedKey(visibleItems[0].key);
  }, [rawSelectedItem, visibleItems, wide]);

  // Hydrate full schedule config (`prompt`, `preRunHook`, `notify`, model routing) on demand
  // whenever opening a `summaryOnly` item from the lightweight directory projection.
  useEffect(() => {
    if (!rawSelectedItem || !rawSelectedItem.online || !rawSelectedItem.schedule.summaryOnly) return;
    const cached = data.detailByKey[rawSelectedItem.key]?.schedule;
    const isFresh = Boolean(cached && cached.updatedAt === rawSelectedItem.schedule.updatedAt);
    if (isFresh) return;
    void data.loadScheduleDetail(rawSelectedItem.deviceId, rawSelectedItem.schedule.id, {
      silent: Boolean(cached),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawSelectedItem?.key, rawSelectedItem?.online, rawSelectedItem?.schedule.summaryOnly, rawSelectedItem?.schedule.updatedAt]);

  // Load initial page of run history on demand when an automation is selected.
  useEffect(() => {
    if (runsEventTimerRef.current) {
      clearTimeout(runsEventTimerRef.current);
      runsEventTimerRef.current = null;
    }
    if (!rawSelectedItem || !rawSelectedItem.online) return;
    lastRunsEventVersionRef.current = remoteScheduleEventStore.getSnapshot(rawSelectedItem.deviceId).runsVersion;
    const hasCachedRuns = Boolean(data.runsByKey[rawSelectedItem.key]?.runs.length);
    void data.loadRuns(rawSelectedItem.deviceId, rawSelectedItem.schedule.id, { silent: hasCachedRuns });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawSelectedItem?.key, rawSelectedItem?.online]);

  // Coalesce real-time run events for the currently open detail sheet.
  useEffect(() => {
    if (!rawSelectedItem || !rawSelectedItem.online) return;
    const currentVersion = remoteScheduleEventStore.getSnapshot(rawSelectedItem.deviceId).runsVersion;
    if (lastRunsEventVersionRef.current === currentVersion) return;
    lastRunsEventVersionRef.current = currentVersion;
    if (runsEventTimerRef.current) clearTimeout(runsEventTimerRef.current);
    const { deviceId, schedule } = rawSelectedItem;
    runsEventTimerRef.current = setTimeout(() => {
      runsEventTimerRef.current = null;
      void loadRuns(deviceId, schedule.id, { silent: true });
    }, RUNS_EVENT_DEBOUNCE_MS);
    return () => {
      if (runsEventTimerRef.current) {
        clearTimeout(runsEventTimerRef.current);
        runsEventTimerRef.current = null;
      }
    };
  }, [data.eventStateKey, loadRuns, rawSelectedItem]);

  const onlineTargets = useMemo(
    () => data.targets.filter((target) => target.online),
    [data.targets],
  );

  const canCreate = onlineTargets.length > 0;

  const openDetail = useCallback((item: HostedAutomationItem) => {
    setDetailSnap('half');
    setSelectedKey(item.key);
  }, []);

  const handleToggleStatus = useCallback(
    async (item: HostedAutomationItem, nextActive: boolean) => {
      try {
        const result = await toggleStatus(item, nextActive);
        if (result.status === 'confirm') {
          Alert.alert(
            result.confirmation.title,
            result.confirmation.detail,
            [
              { text: t('automations.actions.cancel'), style: 'cancel' },
              {
                text: t('automations.actions.pause'),
                style: 'destructive',
                onPress: () => {
                  void toggleStatus(item, false, { confirmed: true }).catch((err) => {
                    Alert.alert(t('automations.title'), formatRemoteError(err));
                  });
                },
              },
            ],
          );
        }
      } catch (err) {
        Alert.alert(t('automations.title'), formatRemoteError(err));
      }
    },
    [t, toggleStatus],
  );

  const handleRunNow = useCallback(
    async (item: HostedAutomationItem) => {
      try {
        await runNow(item);
      } catch (err) {
        Alert.alert(t('automations.title'), formatRemoteError(err));
      }
    },
    [runNow, t],
  );

  const handleDelete = useCallback(
    async (item: HostedAutomationItem) => {
      try {
        const { preview } = await previewDelete(item);
        const detail = describeScheduleDeletePreview(preview, automationsPresentationLocalizer);
        Alert.alert(
          t('automations.delete.title', { name: item.schedule.name || item.schedule.id }),
          detail,
          [
            { text: t('automations.actions.cancel'), style: 'cancel' },
            {
              text: t('automations.actions.delete'),
              style: 'destructive',
              onPress: () => {
                void deleteAutomation(item)
                  .then(() => {
                    if (selectedKey === item.key) setSelectedKey(null);
                  })
                  .catch((err) => {
                    Alert.alert(t('automations.title'), formatRemoteError(err));
                  });
              },
            },
          ],
        );
      } catch (err) {
        Alert.alert(t('automations.title'), formatRemoteError(err));
      }
    },
    [deleteAutomation, previewDelete, selectedKey, t],
  );

  const handleOpenSession = useCallback(
    (item: HostedAutomationItem, sessionId: string, runId?: string) => {
      if (runId) {
        void markRunRead(item.deviceId, item.schedule.id, runId);
      }
      if (!wide) setSelectedKey(null);
      guardedPush({
        pathname: '/sessions/[sessionId]',
        params: {
          sessionId,
          deviceId: item.deviceId,
          deviceName: item.deviceName,
        },
      });
    },
    [guardedPush, markRunRead, wide],
  );

  const handleFormSubmit = useCallback(
    async (deviceId: string, payload: RemoteScheduleWriteInput) => {
      if (formState?.mode === 'edit' && formState.item) {
        await updateAutomation(deviceId, formState.item.schedule.id, payload);
      } else {
        await createAutomation(deviceId, payload);
      }
    },
    [createAutomation, formState, updateAutomation],
  );

  const handleOpenEdit = useCallback(
    async (target: HostedAutomationItem, closeDetailFirst: boolean) => {
      let resolved = target;
      if (target.schedule.summaryOnly) {
        const hydrated = await loadScheduleDetail(target.deviceId, target.schedule.id);
        if (!hydrated) {
          Alert.alert(t('automations.title'), t('automations.detail.loadConfigError'));
          return;
        }
        resolved = mergeHydratedSchedule(target, hydrated);
      }
      if (closeDetailFirst) setSelectedKey(null);
      setFormState({ mode: 'edit', item: resolved });
    },
    [loadScheduleDetail, t],
  );

  const handleToggleRow = useCallback(
    (target: HostedAutomationItem, next: boolean) => {
      void handleToggleStatus(target, next);
    },
    [handleToggleStatus],
  );

  const handleLoadMoreItems = useCallback(() => {
    if (!hasMoreListItems) return;
    setVisibleLimit((prev) => prev + LIST_VISIBLE_PAGE_STEP);
  }, [hasMoreListItems]);

  const handleListScrollNearEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!hasMoreListItems) return;
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      if (contentSize.height <= 0) return;
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      if (distanceFromBottom <= LIST_PULL_UP_BOTTOM_THRESHOLD_PX) {
        setVisibleLimit((prev) => prev + LIST_VISIBLE_PAGE_STEP);
      }
    },
    [hasMoreListItems],
  );

  const pickerHeights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        screenHeight: height,
        safeAreaTopInset: insets.top,
      }),
    [height, insets.top],
  );

  const activeDeviceName =
    data.targets.find((target) => target.deviceId === deviceFilter)?.deviceName ??
    t('automations.allComputers');

  const scopeInitialLoading = data.isScopeInitialLoading(deviceFilter);
  const scopedLoadingDevices = useMemo(
    () => data.loadingDevices.filter((entry) => !deviceFilter || entry.deviceId === deviceFilter),
    [data.loadingDevices, deviceFilter],
  );
  const scopedDeviceErrors = useMemo(
    () => data.deviceErrors.filter((entry) => !deviceFilter || entry.deviceId === deviceFilter),
    [data.deviceErrors, deviceFilter],
  );
  const scopedTotalItems = deviceFilter
    ? (data.byDevice[deviceFilter]?.schedules.length ?? 0)
    : data.items.length;

  const selectedRunsState = selectedItem ? data.runsByKey[selectedItem.key] : undefined;
  const selectedRuns = selectedRunsState?.runs ?? EMPTY_RUNS;
  const handleSelectedOpenSession = useCallback(
    (sessionId: string, runId?: string) => {
      if (!selectedItem) return;
      handleOpenSession(selectedItem, sessionId, runId);
    },
    [handleOpenSession, selectedItem],
  );
  const handleSelectedDeleteRun = useCallback(
    (runId: string) => {
      if (!selectedItem) return;
      void deleteRun(selectedItem.deviceId, selectedItem.schedule.id, runId);
    },
    [deleteRun, selectedItem],
  );
  const handleSelectedLoadMoreRuns = useCallback(() => {
    if (!selectedItem) return;
    void loadMoreRuns(selectedItem.deviceId, selectedItem.schedule.id);
  }, [loadMoreRuns, selectedItem]);
  const handleSelectedMarkAllRead = useCallback(() => {
    if (!selectedItem) return;
    void markScheduleRunsRead(selectedItem.deviceId, selectedItem.schedule.id);
  }, [markScheduleRunsRead, selectedItem]);
  const handleSelectedRetryDetail = useCallback(() => {
    if (!selectedItem) return;
    void loadScheduleDetail(selectedItem.deviceId, selectedItem.schedule.id, { force: true });
  }, [loadScheduleDetail, selectedItem]);
  const handleSelectedRetryRuns = useCallback(() => {
    if (!selectedItem) return;
    void loadRuns(selectedItem.deviceId, selectedItem.schedule.id);
  }, [loadRuns, selectedItem]);
  const showDeviceBadge = !deviceFilter && data.targets.length > 1;
  const offlineLabel = t('automations.offline');

  const handleRefresh = useCallback(() => {
    void refresh(deviceFilter || undefined);
  }, [deviceFilter, refresh]);

  const keyExtractor = useCallback((item: HostedAutomationItem) => item.key, []);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<HostedAutomationItem>) => (
      <AutomationRow
        item={item}
        isFirst={index === 0}
        isLast={index === pagedItems.length - 1 && !hasMoreListItems}
        isBusy={data.busyKeys.has(item.key)}
        isRunning={data.runningKeys.has(item.key)}
        selected={wide && selectedItem?.key === item.key}
        showDeviceBadge={showDeviceBadge}
        nowMs={nowMs}
        offlineLabel={offlineLabel}
        toggleA11yLabel={t('automations.a11y.toggleSchedule', {
          name: item.schedule.name || item.schedule.id,
        })}
        onOpen={openDetail}
        onToggle={handleToggleRow}
      />
    ),
    [
      data.busyKeys,
      data.runningKeys,
      handleToggleRow,
      hasMoreListItems,
      nowMs,
      offlineLabel,
      openDetail,
      pagedItems.length,
      selectedItem?.key,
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

    if (data.targets.length === 0) {
      return (
        <MainWindowEmptyState
          title={t('automations.empty.noComputerTitle')}
          copy={t('automations.empty.noComputerCopy')}
        >
          <MainWindowActionButton
            action={{
              label: t('automations.empty.connectComputer'),
              tone: 'primary',
              onPress: () => router.push('/devices/manage'),
              testID: 'automations.empty.connectComputer',
            }}
            density="compact"
          />
        </MainWindowEmptyState>
      );
    }

    if (onlineTargets.length === 0 && scopedTotalItems === 0) {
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
                onPress: () => setFormState({ mode: 'create' }),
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
            onPress: () => {
              setQuery('');
              setStatusFilter('all');
              setDeviceFilter('');
            },
          }}
          density="compact"
        />
      </MainWindowEmptyState>
    );
  }, [
    canCreate,
    colors.textSecondary,
    data.targets.length,
    onlineTargets.length,
    router,
    scopeInitialLoading,
    scopedTotalItems,
    styles.loadingWrap,
    t,
  ]);

  const listHeaderNotices = useMemo(() => {
    const showSyncing = !scopeInitialLoading && scopedLoadingDevices.length > 0;
    if (!data.devicesError && !showSyncing && scopedDeviceErrors.length === 0) {
      return undefined;
    }
    return (
      <View style={styles.noticesWrap}>
        {data.devicesError ? <ErrorNotice message={data.devicesError} /> : null}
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
              onPress={() => retryFailedDevices(deviceFilter || undefined)}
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
    data.devicesError,
    deviceFilter,
    retryFailedDevices,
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
          onPress={handleLoadMoreItems}
          style={({ pressed }) => [styles.listLoadMoreRow, pressed && styles.pressed]}
          testID="automations.list.loadMore"
        >
          <Text style={styles.listLoadMoreText}>
            {t('automations.loadMoreItems', {
              shown: pagedItems.length,
              total: visibleItems.length,
            })}
          </Text>
        </Pressable>
      </View>
    );
  }, [
    handleLoadMoreItems,
    hasMoreListItems,
    pagedItems.length,
    scopeInitialLoading,
    styles,
    t,
    visibleItems.length,
  ]);

  const listPane = (
    <View style={[styles.directory, wide && styles.sidebar]}>
      <View style={styles.toolbar}>
        <View style={styles.toolbarRow}>
          <View style={styles.searchBox}>
            <Search color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t('automations.searchPlaceholder')}
              placeholderTextColor={colors.textPlaceholder}
              returnKeyType="search"
              style={styles.searchInput}
              testID="automations.searchInput"
            />
            {query.length > 0 ? (
              <Pressable
                accessibilityLabel={t('automations.a11y.clearSearch')}
                accessibilityRole="button"
                hitSlop={spacing.sm}
                onPress={() => setQuery('')}
                style={({ pressed }) => [styles.clearSearchButton, pressed && styles.pressed]}
                testID="automations.clearSearch"
              >
                <X color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              </Pressable>
            ) : null}
          </View>

          {data.targets.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('automations.a11y.chooseComputer')}
              onPress={() => {
                setDevicePickerSnap('half');
                setDevicePickerOpen(true);
              }}
              style={({ pressed }) => [
                styles.computerButton,
                deviceFilter ? styles.computerButtonFiltered : null,
                pressed && styles.pressed,
              ]}
              testID="automations.computerFilter"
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
                onPress={() => setStatusFilter(filter)}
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
        onEndReached={handleLoadMoreItems}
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
            refreshing={data.refreshing}
            onRefresh={handleRefresh}
            tintColor={colors.textSecondary}
          />
        }
        testID="automations.list"
      />
    </View>
  );

  return (
    <SafeAreaView
      edges={simpleScreenSafeAreaEdges()}
      style={styles.screen}
      testID="automations.screen"
    >
      <WallpaperBackdrop />
      <SimpleStackHeader
        title={t('automations.title')}
        titleTestID="automations.title"
        backTestID="automations.back"
        onBack={() => goBackGuarded(router)}
        right={
          canCreate ? (
            <Pressable
              accessibilityLabel={t('automations.create')}
              accessibilityRole="button"
              hitSlop={spacing.sm}
              onPress={() => setFormState({ mode: 'create' })}
              style={({ pressed }) => [styles.headerAddButton, pressed && styles.pressed]}
              testID="automations.headerCreate"
            >
              <Plus color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : undefined
        }
      />

      <View style={[styles.workspace, wide && styles.workspaceWide]}>
        {listPane}
        {wide ? (
          <View style={styles.detailPane}>
            {selectedItem ? (
              <AutomationDetailPane
                item={selectedItem}
                detailLoading={selectedDetailState?.loading ?? false}
                detailError={selectedDetailState?.error ?? null}
                runs={selectedRuns}
                runsLoading={selectedRunsState?.loading ?? false}
                runsLoadingMore={selectedRunsState?.loadingMore ?? false}
                hasMoreRuns={selectedRunsState?.hasMore ?? false}
                runsError={selectedRunsState?.error ?? null}
                busy={data.busyKeys.has(selectedItem.key)}
                onRunNow={() => void handleRunNow(selectedItem)}
                onToggleStatus={(next) => void handleToggleStatus(selectedItem, next)}
                onEdit={() => void handleOpenEdit(selectedItem, false)}
                onDelete={() => void handleDelete(selectedItem)}
                onOpenSession={handleSelectedOpenSession}
                onMarkAllRead={handleSelectedMarkAllRead}
                onDeleteRun={handleSelectedDeleteRun}
                onRetryDetail={handleSelectedRetryDetail}
                onRetryRuns={handleSelectedRetryRuns}
                onLoadMoreRuns={handleSelectedLoadMoreRuns}
              />
            ) : (
              <View style={styles.detailEmpty}>
                <Timer color={colors.textTertiary} size={iconSize.xl} strokeWidth={iconStroke.regular} />
                <Text style={styles.detailEmptyText}>{t('automations.detail.selectPrompt')}</Text>
              </View>
            )}
          </View>
        ) : null}
      </View>

      {!wide && selectedItem ? (
        <AutomationDetailModal
          visible={Boolean(selectedItem)}
          snap={detailSnap}
          onSnapChange={setDetailSnap}
          onClose={() => setSelectedKey(null)}
          item={selectedItem}
          detailLoading={selectedDetailState?.loading ?? false}
          detailError={selectedDetailState?.error ?? null}
          runs={selectedRuns}
          runsLoading={selectedRunsState?.loading ?? false}
          runsLoadingMore={selectedRunsState?.loadingMore ?? false}
          hasMoreRuns={selectedRunsState?.hasMore ?? false}
          runsError={selectedRunsState?.error ?? null}
          busy={data.busyKeys.has(selectedItem.key)}
          onRunNow={() => void handleRunNow(selectedItem)}
          onToggleStatus={(next) => void handleToggleStatus(selectedItem, next)}
          onEdit={() => void handleOpenEdit(selectedItem, true)}
          onDelete={() => void handleDelete(selectedItem)}
          onOpenSession={handleSelectedOpenSession}
          onMarkAllRead={handleSelectedMarkAllRead}
          onDeleteRun={handleSelectedDeleteRun}
          onRetryDetail={handleSelectedRetryDetail}
          onRetryRuns={handleSelectedRetryRuns}
          onLoadMoreRuns={handleSelectedLoadMoreRuns}
        />
      ) : null}

      <AutomationFormSheet
        visible={formState !== null}
        mode={formState?.mode ?? 'create'}
        initialSchedule={formState?.item?.schedule ?? null}
        initialDeviceId={formState?.item?.deviceId ?? (deviceFilter || onlineTargets[0]?.deviceId)}
        targets={data.targets}
        onSubmit={handleFormSubmit}
        onClose={() => setFormState(null)}
      />

      <SheetModal
        nativePresentation
        visible={devicePickerOpen}
        onRequestClose={() => setDevicePickerOpen(false)}
        onBackdropPress={() => setDevicePickerOpen(false)}
      >
        <SheetSurface
          title={t('automations.computer')}
          onClose={() => setDevicePickerOpen(false)}
          heights={pickerHeights}
          snap={devicePickerSnap}
          onSnapChange={setDevicePickerSnap}
          bottomInset={insets.bottom}
          testID="automations.computerPicker"
        >
          <View>
            <NewTaskSelectionRow
              title={t('automations.allComputers')}
              selected={!deviceFilter}
              onPress={() => {
                setDeviceFilter('');
                setDevicePickerOpen(false);
              }}
              testID="automations.computerOption.all"
            />
            {data.targets.map((target) => {
              const deviceState = data.byDevice[target.deviceId];
              const subtitle = !target.online
                ? t('automations.offline')
                : deviceState?.loading
                  ? t('automations.computerStatus.syncing')
                  : deviceState?.error
                    ? t('automations.computerStatus.failed')
                    : deviceState?.loadedOnce
                      ? t('automations.computerStatus.count', {
                          count: deviceState.schedules.length,
                        })
                      : undefined;
              return (
                <NewTaskSelectionRow
                  key={target.deviceId}
                  title={target.deviceName}
                  subtitle={subtitle}
                  selected={deviceFilter === target.deviceId}
                  onPress={() => {
                    setDeviceFilter(target.deviceId);
                    setDevicePickerOpen(false);
                  }}
                  testID={`automations.computerOption.${target.deviceId}`}
                />
              );
            })}
          </View>
        </SheetSurface>
      </SheetModal>
    </SafeAreaView>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    screen: {
      backgroundColor: c.surface,
      flex: 1,
    },
    workspace: {
      flex: 1,
    },
    workspaceWide: {
      flexDirection: 'row',
    },
    directory: {
      flex: 1,
    },
    sidebar: {
      borderRightColor: c.border,
      borderRightWidth: StyleSheet.hairlineWidth,
      flex: 0,
      width: 340,
    },
    detailPane: {
      flex: 1,
    },
    detailEmpty: {
      alignItems: 'center',
      flex: 1,
      gap: spacing.sm,
      justifyContent: 'center',
      padding: spacing.xl,
    },
    detailEmptyText: {
      color: c.textSecondary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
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
      paddingHorizontal: spacing.sm,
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
    },
    listContent: {
      flexGrow: 1,
      paddingBottom: spacing.xxl,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.xs,
    },
    noticesWrap: {
      gap: spacing.xs,
      marginBottom: spacing.sm,
    },
    syncNoticeRow: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.control,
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
      borderRadius: radius.control,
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
    headerAddButton: {
      alignItems: 'center',
      height: 44,
      justifyContent: 'center',
      width: 44,
    },
    pressed: mobileInteractionStyles.pressed,
  });
