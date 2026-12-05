import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Alert,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useIsFocused, useRouter } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Timer } from 'lucide-react-native';
import { describeScheduleDeletePreview } from '@cindy/maker-shared/schedule-delete';
import type { RemoteScheduleRun, RemoteScheduleWriteInput } from '@cindy/maker-shared/schedule-types';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { simpleScreenSafeAreaEdges } from '@/platform/chrome/SimpleStackHeader';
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
  defersFollowupModalUntilDetailClosed,
} from './AutomationDetailSheet';
import { AutomationFormSheet } from './AutomationFormSheet';
import { AutomationsDirectoryView } from './AutomationsDirectoryView';
import {
  AutomationsNativeHeader,
  usesNativeAutomationsSearchBar,
} from './AutomationsNativeHeader';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  LIST_INITIAL_VISIBLE_COUNT,
  LIST_VISIBLE_PAGE_STEP,
  countHostedAutomationsByStatus,
  isHydratedScheduleFresh,
  mergeHydratedSchedule,
  selectHostedAutomations,
  type AutomationsStatusFilter,
  type HostedAutomationItem,
} from './automationsModel';
import { remoteScheduleEventStore } from './remoteScheduleEvents';
import { useAutomationsData } from './useAutomationsData';

const NOW_TICK_INTERVAL_MS = 30_000;
const RUNS_EVENT_DEBOUNCE_MS = 800;
const EMPTY_RUNS: readonly RemoteScheduleRun[] = [];

function subscribeScheduleStore(listener: () => void): () => void {
  return remoteScheduleEventStore.subscribe(listener);
}

export default function AutomationsScreen({ initialDeviceId = '' }: { initialDeviceId?: string }) {
  const auth = useAuth();
  return <AutomationsDirectory key={auth.accountGeneration} initialDeviceId={initialDeviceId} />;
}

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
    loadDesktopNotifySupport,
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
  const [searchResetToken, setSearchResetToken] = useState(0);
  const deferredQuery = useDeferredValue(query);
  const [visibleLimit, setVisibleLimit] = useState(LIST_INITIAL_VISIBLE_COUNT);
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  const [devicePickerSnap, setDevicePickerSnap] = useState<ContextSheetSnap>('half');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [modalDetailItem, setModalDetailItem] = useState<HostedAutomationItem | null>(null);
  const [detailSnap, setDetailSnap] = useState<ContextSheetSnap>('half');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [formState, setFormState] = useState<{
    mode: 'create' | 'edit';
    item?: HostedAutomationItem;
  } | null>(null);

  const pendingEditRef = useRef<HostedAutomationItem | null>(null);
  const selectedKeyRef = useRef<string | null>(selectedKey);
  selectedKeyRef.current = selectedKey;
  const openEditRequestIdRef = useRef(0);
  const lastRunsEventVersionRef = useRef<number | null>(null);
  const runsEventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Invalidate any in-flight edit open request whenever detail selection changes, closes, or unmounts.
  useEffect(() => {
    openEditRequestIdRef.current += 1;
    return () => {
      openEditRequestIdRef.current += 1;
    };
  }, [selectedKey]);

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

  // Keep the last selected item mounted while iOS native BottomSheet runs its dismiss animation
  // so `onClosed` (`onDismiss`) fires reliably and hands off to queued sheets cleanly.
  useEffect(() => {
    if (selectedItem) {
      setModalDetailItem(selectedItem);
    } else if (!defersFollowupModalUntilDetailClosed) {
      setModalDetailItem(null);
    }
  }, [selectedItem]);

  // Auto-select first item on wide layouts when selection is empty or deleted.
  useEffect(() => {
    if (!wide) return;
    if (rawSelectedItem) return;
    if (visibleItems[0]) setSelectedKey(visibleItems[0].key);
  }, [rawSelectedItem, visibleItems, wide]);

  const selectedDeviceId = rawSelectedItem?.deviceId ?? null;
  const selectedScheduleId = rawSelectedItem?.schedule.id ?? null;
  const selectedOnline = Boolean(rawSelectedItem?.online);

  // Subscribe only to the currently selected computer's runsVersion so events on other
  // computers (or timing patches on the same item) never cancel a pending runs refresh.
  const selectedDeviceRunsVersion = useSyncExternalStore(
    subscribeScheduleStore,
    () => (selectedDeviceId ? remoteScheduleEventStore.getSnapshot(selectedDeviceId).runsVersion : 0),
    () => 0,
  );

  // Hydrate full schedule config (`prompt`, `preRunHook`, `notify`, model routing) on demand
  // whenever opening a `summaryOnly` item or when cached detail lags behind the list `updatedAt`.
  useEffect(() => {
    if (!rawSelectedItem || !rawSelectedItem.online || !rawSelectedItem.schedule.summaryOnly) return;
    const cached = data.detailByKey[rawSelectedItem.key]?.schedule;
    if (isHydratedScheduleFresh(rawSelectedItem.schedule, cached)) return;
    void data.loadScheduleDetail(rawSelectedItem.deviceId, rawSelectedItem.schedule.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawSelectedItem?.key, rawSelectedItem?.online, rawSelectedItem?.schedule.summaryOnly, rawSelectedItem?.schedule.updatedAt]);

  // Load initial page of run history on demand when selection changes and own the debounce
  // timer's cancellation lifecycle (cancelling only on selection change, offline, or unmount).
  useEffect(() => {
    if (!selectedDeviceId || !selectedScheduleId || !selectedOnline) {
      lastRunsEventVersionRef.current = null;
      return;
    }
    lastRunsEventVersionRef.current = remoteScheduleEventStore.getSnapshot(selectedDeviceId).runsVersion;
    const key = rawSelectedItem?.key ?? '';
    const hasCachedRuns = Boolean(key && data.runsByKey[key]?.runs.length);
    void data.loadRuns(selectedDeviceId, selectedScheduleId, { silent: hasCachedRuns });
    return () => {
      if (runsEventTimerRef.current) {
        clearTimeout(runsEventTimerRef.current);
        runsEventTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDeviceId, selectedScheduleId, selectedOnline]);

  // Coalesce real-time run events strictly for the selected computer without cancelling
  // pending timers when unrelated devices emit events or `rawSelectedItem` re-projects.
  useEffect(() => {
    if (!selectedDeviceId || !selectedScheduleId || !selectedOnline) return;
    if (lastRunsEventVersionRef.current === selectedDeviceRunsVersion) return;
    lastRunsEventVersionRef.current = selectedDeviceRunsVersion;
    if (runsEventTimerRef.current) clearTimeout(runsEventTimerRef.current);
    runsEventTimerRef.current = setTimeout(() => {
      runsEventTimerRef.current = null;
      void loadRuns(selectedDeviceId, selectedScheduleId, { silent: true });
    }, RUNS_EVENT_DEBOUNCE_MS);
  }, [selectedDeviceId, selectedScheduleId, selectedOnline, selectedDeviceRunsVersion, loadRuns]);

  const onlineTargets = useMemo(
    () => data.targets.filter((target) => target.online),
    [data.targets],
  );

  const canCreate = onlineTargets.length > 0;

  const openDetail = useCallback((item: HostedAutomationItem) => {
    pendingEditRef.current = null;
    setDetailSnap('half');
    setModalDetailItem(item);
    setSelectedKey(item.key);
  }, []);

  const handleDetailClosed = useCallback(() => {
    const queuedEdit = pendingEditRef.current;
    pendingEditRef.current = null;
    setModalDetailItem(null);
    if (queuedEdit) {
      setFormState({ mode: 'edit', item: queuedEdit });
    }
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
      const requestId = ++openEditRequestIdRef.current;
      const expectedKey = target.key;
      const isStale = () =>
        openEditRequestIdRef.current !== requestId || selectedKeyRef.current !== expectedKey;
      let resolved = target;
      if (target.schedule.summaryOnly) {
        let hydrated = await loadScheduleDetail(target.deviceId, target.schedule.id);
        if (isStale()) return;
        if (hydrated && !isHydratedScheduleFresh(target.schedule, hydrated)) {
          hydrated = await loadScheduleDetail(target.deviceId, target.schedule.id, { force: true });
          if (isStale()) return;
        }
        if (!hydrated || !isHydratedScheduleFresh(target.schedule, hydrated)) {
          Alert.alert(t('automations.title'), t('automations.detail.loadConfigError'));
          return;
        }
        resolved = mergeHydratedSchedule(target, hydrated);
      }
      if (
        resolved.online &&
        resolved.schedule.notify?.cindy === undefined &&
        resolved.schedule.notify?.desktop === false
      ) {
        const preferredAgentKind =
          resolved.schedule.agentKind === 'claude-code' ||
          resolved.schedule.agentKind === 'codex' ||
          resolved.schedule.agentKind === 'pi'
            ? resolved.schedule.agentKind
            : undefined;
        await loadDesktopNotifySupport(resolved.deviceId, preferredAgentKind);
        if (isStale()) return;
      }
      if (closeDetailFirst && defersFollowupModalUntilDetailClosed) {
        pendingEditRef.current = resolved;
        setSelectedKey(null);
        return;
      }
      if (closeDetailFirst) setSelectedKey(null);
      setFormState({ mode: 'edit', item: resolved });
    },
    [loadDesktopNotifySupport, loadScheduleDetail, t],
  );

  const handleToggleRow = useCallback(
    (target: HostedAutomationItem, next: boolean) => {
      void handleToggleStatus(target, next);
    },
    [handleToggleStatus],
  );

  const handleRunNowRow = useCallback(
    (target: HostedAutomationItem) => {
      void handleRunNow(target);
    },
    [handleRunNow],
  );

  const handleDeleteRow = useCallback(
    (target: HostedAutomationItem) => {
      void handleDelete(target);
    },
    [handleDelete],
  );

  const handleLoadMoreItems = useCallback(() => {
    if (!hasMoreListItems) return;
    setVisibleLimit((prev) => prev + LIST_VISIBLE_PAGE_STEP);
  }, [hasMoreListItems]);

  const handleClearFilters = useCallback(() => {
    setQuery('');
    setStatusFilter('all');
    setDeviceFilter('');
    setSearchResetToken((prev) => prev + 1);
  }, []);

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

  const activeModalItem = selectedItem ?? modalDetailItem;
  const activeModalDetailState = activeModalItem ? data.detailByKey[activeModalItem.key] : undefined;
  const selectedRunsState = activeModalItem ? data.runsByKey[activeModalItem.key] : undefined;
  const selectedRuns = selectedRunsState?.runs ?? EMPTY_RUNS;
  const handleSelectedOpenSession = useCallback(
    (sessionId: string, runId?: string) => {
      if (!activeModalItem) return;
      handleOpenSession(activeModalItem, sessionId, runId);
    },
    [activeModalItem, handleOpenSession],
  );
  const handleSelectedDeleteRun = useCallback(
    (runId: string) => {
      if (!activeModalItem) return;
      void deleteRun(activeModalItem.deviceId, activeModalItem.schedule.id, runId);
    },
    [activeModalItem, deleteRun],
  );
  const handleSelectedLoadMoreRuns = useCallback(() => {
    if (!activeModalItem) return;
    void loadMoreRuns(activeModalItem.deviceId, activeModalItem.schedule.id);
  }, [activeModalItem, loadMoreRuns]);
  const handleSelectedMarkAllRead = useCallback(() => {
    if (!activeModalItem) return;
    void markScheduleRunsRead(activeModalItem.deviceId, activeModalItem.schedule.id);
  }, [activeModalItem, markScheduleRunsRead]);
  const handleSelectedRetryDetail = useCallback(() => {
    if (!activeModalItem) return;
    void loadScheduleDetail(activeModalItem.deviceId, activeModalItem.schedule.id, { force: true });
  }, [activeModalItem, loadScheduleDetail]);
  const handleSelectedRetryRuns = useCallback(() => {
    if (!activeModalItem) return;
    void loadRuns(activeModalItem.deviceId, activeModalItem.schedule.id);
  }, [activeModalItem, loadRuns]);
  const showDeviceBadge = !deviceFilter && data.targets.length > 1;

  const handleRefresh = useCallback(
    () => refresh(deviceFilter || undefined),
    [deviceFilter, refresh],
  );

  const handleRetryFailed = useCallback(
    () => retryFailedDevices(deviceFilter || undefined),
    [deviceFilter, retryFailedDevices],
  );

  const handleOpenCreate = useCallback(() => {
    openEditRequestIdRef.current += 1;
    setFormState({ mode: 'create' });
  }, []);

  const handleOpenConnectComputer = useCallback(() => {
    router.push('/devices/manage');
  }, [router]);

  const handleOpenComputerPicker = useCallback(() => {
    setDevicePickerSnap('half');
    setDevicePickerOpen(true);
  }, []);

  const backgroundSyncing = !scopeInitialLoading && scopedLoadingDevices.length > 0;

  return (
    <SafeAreaView
      edges={simpleScreenSafeAreaEdges()}
      style={styles.screen}
      testID="automations.screen"
    >
      <WallpaperBackdrop />
      <AutomationsNativeHeader
        title={t('automations.title')}
        createLabel={t('automations.create')}
        searchPlaceholder={t('automations.searchPlaceholder')}
        query={query}
        searchResetToken={searchResetToken}
        canCreate={canCreate}
        syncing={backgroundSyncing ? true : undefined}
        showSearch={data.targets.length > 0}
        onBack={() => goBackGuarded(router)}
        onCreate={handleOpenCreate}
        onQueryChange={setQuery}
      />

      <View style={[styles.workspace, wide && styles.workspaceWide]}>
        <AutomationsDirectoryView
          wide={wide}
          targets={data.targets}
          onlineTargetsCount={onlineTargets.length}
          byDevice={data.byDevice}
          deviceFilter={deviceFilter}
          activeDeviceName={activeDeviceName}
          statusFilter={statusFilter}
          counts={counts}
          query={query}
          pagedItems={pagedItems}
          totalFilteredCount={visibleItems.length}
          hasMoreListItems={hasMoreListItems}
          scopedTotalItems={scopedTotalItems}
          scopeInitialLoading={scopeInitialLoading}
          refreshing={data.refreshing}
          devicesError={data.devicesError}
          scopedLoadingDevices={scopedLoadingDevices}
          scopedDeviceErrors={scopedDeviceErrors}
          busyKeys={data.busyKeys}
          runningKeys={data.runningKeys}
          selectedKey={selectedItem?.key ?? null}
          showDeviceBadge={showDeviceBadge}
          canCreate={canCreate}
          nowMs={nowMs}
          onQueryChange={setQuery}
          onStatusFilterChange={setStatusFilter}
          onDeviceFilterChange={setDeviceFilter}
          onOpenComputerPicker={handleOpenComputerPicker}
          onRefresh={handleRefresh}
          onRetryFailedDevices={handleRetryFailed}
          onLoadMoreItems={handleLoadMoreItems}
          onOpenItem={openDetail}
          onToggleItem={handleToggleRow}
          onRunNowItem={handleRunNowRow}
          onDeleteItem={handleDeleteRow}
          onConnectComputer={handleOpenConnectComputer}
          onCreate={handleOpenCreate}
          onClearFilters={handleClearFilters}
        />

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

      {!wide ? (
        <AutomationDetailModal
          visible={Boolean(selectedItem)}
          snap={detailSnap}
          onSnapChange={setDetailSnap}
          onClose={() => setSelectedKey(null)}
          onClosed={handleDetailClosed}
          item={activeModalItem}
          detailLoading={activeModalDetailState?.loading ?? false}
          detailError={activeModalDetailState?.error ?? null}
          runs={selectedRuns}
          runsLoading={selectedRunsState?.loading ?? false}
          runsLoadingMore={selectedRunsState?.loadingMore ?? false}
          hasMoreRuns={selectedRunsState?.hasMore ?? false}
          runsError={selectedRunsState?.error ?? null}
          busy={activeModalItem ? data.busyKeys.has(activeModalItem.key) : false}
          onRunNow={() => {
            if (activeModalItem) void handleRunNow(activeModalItem);
          }}
          onToggleStatus={(next) => {
            if (activeModalItem) void handleToggleStatus(activeModalItem, next);
          }}
          onEdit={() => {
            if (activeModalItem) void handleOpenEdit(activeModalItem, true);
          }}
          onDelete={() => {
            if (activeModalItem) void handleDelete(activeModalItem);
          }}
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

      {!usesNativeAutomationsSearchBar ? (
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
      ) : null}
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
  });
