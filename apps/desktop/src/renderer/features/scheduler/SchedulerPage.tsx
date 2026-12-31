import { SCHEDULE_STATUS_RANK } from '@cindy/maker-shared/schedule-model';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, Plus, RefreshCw, Sparkles, Timer, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { sanitizeDuplicateFormValues } from './lib/scheduleFormLogic';
import { makeFormFromSchedule } from './hooks/useScheduleForm';
import { isUnknownRunNowOutcome } from './lib/runNowOutcome';
import { cn } from '@/lib/utils';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { toast } from '@/lib/toast';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { normalizeWorkingDir } from '@/features/cc-agent/lib/projectGrouping';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import type {
  Schedule,
  CreateScheduleInput,
  ScheduleTemplate,
  UpdateScheduleInput,
} from '@cindy/maker-scheduler';
import { schedulePrTriggers } from '@cindy/maker-scheduler/pr-trigger';
import { parseSessionPrUrl, prStatusKey, type PrStatusResult } from '@cindy/maker-shared';

import { useHorizontalResize } from '@/hooks/useHorizontalResize';

import { useMultiDeviceSchedules } from './hooks/useMultiDeviceSchedules';
import { useDeleteScheduleWithSessions } from './hooks/useDeleteScheduleWithSessions';
import {
  markScopedSchedulesRead,
  useMultiDeviceScheduleUnreadRunCounts,
} from './hooks/useScheduleUnreadRunCounts';
import { useRunNowBusyGuard } from './hooks/useRunNowBusyGuard';
import { ScheduleFormDialog } from './components/ScheduleFormDialog';
import { SchedulerDevicePicker } from './components/SchedulerDevicePicker';
import { TemplateGallery } from './components/TemplateGallery';
import {
  TaskListPane,
  flattenVisualScheduleKeys,
  type TaskListDeviceSection,
} from './components/TaskListPane';
import { RunHistoryPane } from './components/RunHistoryPane';
import type { StatusFilter } from './lib/statusFilter';
import { loadStatusFilter, persistStatusFilter } from './lib/statusFilterStorage';
import {
  loadDeviceScope,
  persistDeviceScope,
} from './lib/deviceScopeStorage';
import {
  ALL_SCHEDULE_DEVICES,
  LOCAL_SCHEDULE_DEVICE,
  createScheduleOnDevice,
  deleteScheduleOnDevice,
  getScheduleInflightCountOnDevice,
  listSchedulesOnDevice,
  pauseScheduleOnDevice,
  reconcileProjectAutomationOnDevice,
  removeProjectAutomationOnDevice,
  resumeScheduleOnDevice,
  runNowScheduleOnDevice,
  scheduleItemKey,
  updateScheduleOnDevice,
  upsertProjectAutomationOnDevice,
  type ScopedSchedule,
  type SchedulerDeviceScope,
} from './lib/schedulerTransport';
import {
  ScheduleConversionError,
  copyProjectScheduleToUser,
  demoteProjectScheduleToUser,
  getPromoteUnsupportedFeatures,
  projectAutomationConfigPath,
  promoteScheduleToProject,
  type ScheduleConversionErrorCode,
} from './lib/projectAutomationConfig';
import type { ScheduleFormState } from './lib/scheduleFormLogic';
import {
  buildPluginScheduleFormOverrides,
  readPluginScheduleCreateIntent,
} from './lib/pluginScheduleCreateIntent';

function conversionErrorKey(code: ScheduleConversionErrorCode): string {
  return code === 'PAUSE_FAILED_ROLLED_BACK'
    ? 'scheduler.list.convert.pauseFailedRolledBack'
    : 'scheduler.list.convert.incompleteConversion';
}

function sortByStatusThenLastRun(list: ScopedSchedule[]): ScopedSchedule[] {
  return [...list].sort((a, b) => {
    const r = SCHEDULE_STATUS_RANK[a.schedule.status] - SCHEDULE_STATUS_RANK[b.schedule.status];
    if (r !== 0) return r;
    const aT = a.schedule.lastFiredAt ?? 0;
    const bT = b.schedule.lastFiredAt ?? 0;
    if (aT !== bT) return bT - aT;
    return b.schedule.updatedAt - a.schedule.updatedAt;
  });
}

interface FormModalState {
  open: boolean;
  editingItem: ScopedSchedule | null;
  targetDeviceId: string | null;
  lockDevice: boolean;
  initialTemplate: ScheduleTemplate | null;
  initialValues: Partial<ScheduleFormState> | null;
  prefillWorkingDir: string | null;
  pluginOrigin: { ghostId: string; ghostName: string } | null;
}

const CLOSED_FORM_STATE: FormModalState = {
  open: false,
  editingItem: null,
  targetDeviceId: null,
  lockDevice: false,
  initialTemplate: null,
  initialValues: null,
  prefillWorkingDir: null,
  pluginOrigin: null,
};

export function getFocusedScheduleStatusFilter(
  focused: Pick<Schedule, 'status'> | undefined,
): StatusFilter | null {
  if (!focused) return null;
  return focused.status === 'expired' ? 'all' : focused.status;
}

export function SchedulerPage() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();

  const params = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const urlDeviceParam = params.get('device');
  const filterWorkingDir = params.get('workingDir');
  const focusId = params.get('focus');
  const editToken = params.get('edit');

  const urlExplicitScope = useMemo<SchedulerDeviceScope | null>(() => {
    if (urlDeviceParam?.trim()) return urlDeviceParam.trim();
    if (focusId || filterWorkingDir) return LOCAL_SCHEDULE_DEVICE;
    return null;
  }, [filterWorkingDir, focusId, urlDeviceParam]);
  const [savedScope, setSavedScope] = useState<SchedulerDeviceScope>(loadDeviceScope);
  const [urlScopeOverride, setUrlScopeOverride] = useState<SchedulerDeviceScope | null>(
    () => urlExplicitScope,
  );
  useEffect(() => {
    setUrlScopeOverride(urlExplicitScope);
  }, [urlExplicitScope]);

  const rawScope = urlScopeOverride ?? savedScope;

  const {
    effectiveScope,
    items,
    localSchedules,
    localLoading,
    localError,
    localDevice,
    remoteDevices,
    devicesLoaded,
    runtimeSnapshotsByDevice,
    refreshDevice,
    refreshScope,
    getCachedFullSchedule,
    hydrateSchedule,
  } = useMultiDeviceSchedules(rawScope);

  const selectedRemoteDevice = useMemo(() => {
    if (effectiveScope === LOCAL_SCHEDULE_DEVICE || effectiveScope === ALL_SCHEDULE_DEVICES) {
      return null;
    }
    return remoteDevices.find((d) => d.deviceId === effectiveScope) ?? null;
  }, [effectiveScope, remoteDevices]);

  const selectableDevicesForForm = useMemo(
    () =>
      remoteDevices
        .filter((d) => !d.revoked)
        .map((d) => ({
          deviceId: d.deviceId,
          name: d.name,
          platform: d.platform,
          online: d.online,
        })),
    [remoteDevices],
  );

  const handleSelectDeviceScope = useCallback((next: SchedulerDeviceScope) => {
    setUrlScopeOverride(null);
    setSavedScope(next);
    persistDeviceScope(next);
    setSearchQuery('');
  }, []);

  const { confirm, confirmThree } = useConfirmDialog();
  const { requestDeleteSchedule, deleteScheduleDialog } = useDeleteScheduleWithSessions({
    onDeleted: ({ target }) => refreshDevice(target.deviceId ?? null),
  });

  const {
    busyIds: runNowBusyKeys,
    begin: beginRunNowBusy,
    release: releaseRunNowBusy,
  } = useRunNowBusyGuard();

  const [formState, setFormState] = useState<FormModalState>(CLOSED_FORM_STATE);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(loadStatusFilter);
  const [searchQuery, setSearchQuery] = useState('');
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [hydratedSelected, setHydratedSelected] = useState<{
    cacheKey: string;
    schedule: Schedule;
  } | null>(null);
  const [pausedPrBusy, setPausedPrBusy] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const pendingSelectKeyRef = useRef<string | null>(null);
  const statusSyncedFocusKeyRef = useRef<string | null>(null);
  const handledEditTokenRef = useRef<string | null>(null);
  const handledScheduleCreateRequestRef = useRef<string | null>(null);
  const formHydrateSeqRef = useRef(0);

  const openForm = useCallback(
    (patch: Partial<Omit<FormModalState, 'open'>>, opts?: { bumpSeq?: boolean }) => {
      if (opts?.bumpSeq !== false) formHydrateSeqRef.current += 1;
      setFormState({ ...CLOSED_FORM_STATE, ...patch, open: true });
    },
    [],
  );

  const closeForm = useCallback(() => {
    formHydrateSeqRef.current += 1;
    setFormState((prev) => ({ ...prev, open: false }));
  }, []);

  const {
    width: taskListWidth,
    isDragging: isResizing,
    handleDragStart: handlePaneResizeStart,
    resetWidth: handlePaneResizeReset,
  } = useHorizontalResize({
    storageKey: 'scheduler.taskListPaneWidth',
    defaultWidth: 300,
    minWidth: 240,
    maxWidth: 480,
  });

  const targetFocusDeviceId = useMemo(() => {
    const explicitDevice = urlDeviceParam?.trim() || null;
    if (explicitDevice) {
      return explicitDevice !== LOCAL_SCHEDULE_DEVICE && explicitDevice !== ALL_SCHEDULE_DEVICES
        ? explicitDevice
        : null;
    }
    if (focusId) {
      return null;
    }
    return effectiveScope !== LOCAL_SCHEDULE_DEVICE && effectiveScope !== ALL_SCHEDULE_DEVICES
      ? effectiveScope
      : null;
  }, [effectiveScope, focusId, urlDeviceParam]);

  const matchFocusedItem = useCallback(
    (list: readonly ScopedSchedule[]): ScopedSchedule | undefined => {
      if (!focusId) return undefined;
      if (targetFocusDeviceId) {
        return list.find(
          (item) => item.deviceId === targetFocusDeviceId && item.schedule.id === focusId,
        );
      }
      if (!urlDeviceParam?.trim() || urlDeviceParam.trim() === LOCAL_SCHEDULE_DEVICE) {
        return list.find((item) => item.deviceId === null && item.schedule.id === focusId);
      }
      return list.find((item) => item.schedule.id === focusId);
    },
    [focusId, targetFocusDeviceId, urlDeviceParam],
  );

  useEffect(() => {
    const focusCompositeKey = focusId ? `${targetFocusDeviceId ?? 'any'}:${focusId}` : null;
    if (!focusCompositeKey) {
      statusSyncedFocusKeyRef.current = null;
      return;
    }
    if (statusSyncedFocusKeyRef.current === focusCompositeKey) return;
    const focused = matchFocusedItem(items);
    if (!focused) return;
    statusSyncedFocusKeyRef.current = focusCompositeKey;
    const focusedStatusFilter = getFocusedScheduleStatusFilter(focused.schedule);
    if (!focusedStatusFilter || statusFilter === 'all' || statusFilter === focusedStatusFilter) return;
    setStatusFilter(focusedStatusFilter);
  }, [focusId, items, matchFocusedItem, statusFilter, targetFocusDeviceId]);

  const hydrateItemForForm = useCallback(
    async (
      item: ScopedSchedule,
      errorKey: 'scheduler.toast.actionFailed' | 'scheduler.toast.hydrateFailed',
    ): Promise<Schedule | null> => {
      const seq = ++formHydrateSeqRef.current;
      const cached = getCachedFullSchedule(item.deviceId, item.schedule);
      if (cached) return cached;
      if (!item.deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return null;
      }
      try {
        const full = await hydrateSchedule(item.deviceId, item.schedule);
        return formHydrateSeqRef.current === seq ? full : null;
      } catch (err) {
        if (formHydrateSeqRef.current === seq) {
          toast.error(t(errorKey, { error: err instanceof Error ? err.message : String(err) }));
        }
        return null;
      }
    },
    [getCachedFullSchedule, hydrateSchedule, t],
  );

  const openEditDialog = useCallback(
    async (item: ScopedSchedule) => {
      if (!item.deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      const resolvedSchedule = await hydrateItemForForm(item, 'scheduler.toast.actionFailed');
      if (!resolvedSchedule) return;
      openForm(
        {
          targetDeviceId: item.deviceId,
          lockDevice: true,
          editingItem: { ...item, schedule: resolvedSchedule, summaryOnly: false },
        },
        { bumpSeq: false },
      );
    },
    [hydrateItemForForm, openForm, t],
  );

  useEffect(() => {
    if (!focusId || !editToken) {
      handledEditTokenRef.current = null;
      return;
    }
    if (handledEditTokenRef.current === editToken) return;
    const focused = matchFocusedItem(items);
    if (!focused) return;
    handledEditTokenRef.current = editToken;
    void openEditDialog(focused);
  }, [editToken, focusId, items, matchFocusedItem, openEditDialog]);

  useEffect(() => {
    const intent = readPluginScheduleCreateIntent(location.state);
    if (!intent || handledScheduleCreateRequestRef.current === intent.requestId) return;
    handledScheduleCreateRequestRef.current = intent.requestId;
    const consumeState = () => {
      const path = `${location.pathname || '/cc-agent/scheduled'}${location.search}`;
      navigate(path, { replace: true, state: null });
    };
    if (formState.open) {
      toast.warning(t('scheduler.toast.pluginDraftIgnoredFormOpen', { name: intent.ghostName }));
      consumeState();
      return;
    }
    openForm({
      targetDeviceId: null,
      lockDevice: true,
      initialValues: buildPluginScheduleFormOverrides(intent),
      pluginOrigin: { ghostId: intent.ghostId, ghostName: intent.ghostName },
    });
    consumeState();
  }, [formState.open, location.pathname, location.search, location.state, navigate, openForm, t]);

  const scopedByDir = useMemo(() => {
    if (!filterWorkingDir) return items;
    const target = normalizeWorkingDir(filterWorkingDir);
    return items.filter(
      (item) => normalizeWorkingDir(item.schedule.workingDir ?? null) === target,
    );
  }, [items, filterWorkingDir]);

  const pausedPrSchedules = useMemo(
    () =>
      scopedByDir.filter(
        (item) =>
          item.deviceOnline &&
          item.schedule.status === 'paused' &&
          schedulePrTriggers(item.schedule).length > 0,
      ),
    [scopedByDir],
  );

  const filtered = useMemo(() => {
    let list = scopedByDir;
    if (statusFilter !== 'all') {
      list = list.filter((item) => item.schedule.status === statusFilter);
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((item) => {
        const s = item.schedule;
        return (
          s.name.toLowerCase().includes(q) ||
          (s.workingDir?.toLowerCase().includes(q) ?? false) ||
          (s.prompt?.toLowerCase().includes(q) ?? false) ||
          (item.deviceName?.toLowerCase().includes(q) ?? false)
        );
      });
    }
    return list;
  }, [scopedByDir, searchQuery, statusFilter]);

  const sorted = useMemo(() => sortByStatusThenLastRun(filtered), [filtered]);

  useEffect(() => {
    if (sorted.length === 0) {
      setSelectedKey(null);
      return;
    }
    const pending = pendingSelectKeyRef.current;
    if (pending && sorted.some((item) => item.key === pending)) {
      pendingSelectKeyRef.current = null;
      setSelectedKey(pending);
      return;
    }
    const focused = matchFocusedItem(sorted);
    if (focused) {
      setSelectedKey(focused.key);
      return;
    }
    setSelectedKey((prev) => {
      if (prev && sorted.some((item) => item.key === prev)) return prev;
      return sorted[0].key;
    });
  }, [sorted, matchFocusedItem]);

  const selected = useMemo(
    () => sorted.find((item) => item.key === selectedKey) ?? null,
    [sorted, selectedKey],
  );

  useEffect(() => {
    if (!selected || !selected.summaryOnly || !selected.deviceId) {
      setHydratedSelected(null);
      return;
    }
    const cacheKey = `${selected.key}:${selected.schedule.updatedAt}`;
    const cached = getCachedFullSchedule(selected.deviceId, selected.schedule);
    if (cached) {
      setHydratedSelected((prev) =>
        prev?.cacheKey === cacheKey ? prev : { cacheKey, schedule: cached },
      );
      return;
    }
    if (!selected.deviceOnline) {
      setHydratedSelected(null);
      return;
    }
    if (hydratedSelected?.cacheKey === cacheKey) return;
    let cancelled = false;
    void hydrateSchedule(selected.deviceId, selected.schedule)
      .then((full) => {
        if (cancelled) return;
        setHydratedSelected({ cacheKey, schedule: full });
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [getCachedFullSchedule, hydrateSchedule, hydratedSelected?.cacheKey, selected]);

  const selectedSchedule = useMemo(() => {
    if (!selected) return null;
    if (!selected.summaryOnly) return selected.schedule;
    const cacheKey = `${selected.key}:${selected.schedule.updatedAt}`;
    return hydratedSelected?.cacheKey === cacheKey ? hydratedSelected.schedule : selected.schedule;
  }, [hydratedSelected, selected]);

  const unreadRunCounts = useMultiDeviceScheduleUnreadRunCounts(items);

  const deviceSections = useMemo<TaskListDeviceSection[] | undefined>(() => {
    if (effectiveScope !== ALL_SCHEDULE_DEVICES) return undefined;
    const byDeviceKey = new Map<string, ScopedSchedule[]>();
    for (const item of sorted) {
      const k = item.deviceId ?? LOCAL_SCHEDULE_DEVICE;
      const bucket = byDeviceKey.get(k);
      if (bucket) bucket.push(item);
      else byDeviceKey.set(k, [item]);
    }
    const sections: TaskListDeviceSection[] = [
      {
        sectionKey: LOCAL_SCHEDULE_DEVICE,
        deviceId: null,
        name: localDevice.name
          ? t('scheduler.devicePicker.thisComputerNamed', { name: localDevice.name })
          : t('scheduler.devicePicker.thisComputer'),
        platform: localDevice.platform,
        online: true,
        loading: localLoading,
        loadedOnce: !localLoading,
        error: localError,
        items: byDeviceKey.get(LOCAL_SCHEDULE_DEVICE) ?? [],
      },
    ];
    for (const device of remoteDevices) {
      if (device.revoked) continue;
      const deviceItems = byDeviceKey.get(device.deviceId) ?? [];
      if (!device.online && deviceItems.length === 0) continue;
      sections.push({
        sectionKey: device.deviceId,
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform,
        online: device.online,
        loading: device.loading,
        loadedOnce: device.loadedOnce,
        error: device.error,
        items: deviceItems,
      });
    }
    return sections;
  }, [effectiveScope, localDevice, localError, localLoading, remoteDevices, sorted, t]);

  const visualOrderKeys = useMemo(
    () =>
      flattenVisualScheduleKeys(sorted, effectiveScope === ALL_SCHEDULE_DEVICES, deviceSections),
    [deviceSections, effectiveScope, sorted],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (formState.open || templatesOpen) return;
      const target = e.target as HTMLElement | null;
      const isTextInput =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable === true;

      if (e.key === 'Escape') {
        if (searchQuery) {
          e.preventDefault();
          setSearchQuery('');
          return;
        }
        if (target === searchInputRef.current) {
          searchInputRef.current?.blur();
        }
        return;
      }
      if (isTextInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '/') {
        if (searchInputRef.current) {
          e.preventDefault();
          searchInputRef.current.focus();
          searchInputRef.current.select();
        }
        return;
      }
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && visualOrderKeys.length > 0) {
        e.preventDefault();
        const idx = selectedKey ? visualOrderKeys.indexOf(selectedKey) : -1;
        const nextIdx =
          idx < 0
            ? 0
            : e.key === 'ArrowDown'
              ? (idx + 1) % visualOrderKeys.length
              : (idx - 1 + visualOrderKeys.length) % visualOrderKeys.length;
        setSelectedKey(visualOrderKeys[nextIdx]!);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [formState.open, searchQuery, selectedKey, templatesOpen, visualOrderKeys]);

  const handleStatusFilterChange = useCallback((v: StatusFilter) => {
    setStatusFilter(v);
    persistStatusFilter(v);
  }, []);

  const defaultCreateTargetDeviceId = selectedRemoteDevice?.online
    ? selectedRemoteDevice.deviceId
    : null;

  const handleCreate = useCallback(() => {
    openForm({
      targetDeviceId: defaultCreateTargetDeviceId,
      prefillWorkingDir: filterWorkingDir || null,
    });
  }, [defaultCreateTargetDeviceId, filterWorkingDir, openForm]);

  const handleCreateFromTemplate = useCallback(
    (template: ScheduleTemplate) => {
      openForm({
        targetDeviceId: defaultCreateTargetDeviceId,
        initialTemplate: template,
        prefillWorkingDir: filterWorkingDir || null,
      });
    },
    [defaultCreateTargetDeviceId, filterWorkingDir, openForm],
  );

  const handleDuplicate = useCallback(
    async (item: ScopedSchedule) => {
      const full = await hydrateItemForForm(item, 'scheduler.toast.hydrateFailed');
      if (!full) return;
      const targetDeviceId = item.deviceOnline ? item.deviceId : null;
      const crossDevice = targetDeviceId !== item.deviceId;
      const duplicateValues = sanitizeDuplicateFormValues(
        makeFormFromSchedule(full),
        t('scheduler.duplicate.nameCopy', { name: full.name }),
        crossDevice,
      );
      openForm(
        {
          targetDeviceId,
          initialValues: duplicateValues,
        },
        { bumpSeq: false },
      );
    },
    [hydrateItemForForm, openForm, t],
  );

  const handleMarkAllRead = useCallback(async () => {
    if (markingAllRead) return;
    setMarkingAllRead(true);
    try {
      const result = await markScopedSchedulesRead(sorted, unreadRunCounts);
      if (result.processed > 0 && result.failed > 0) {
        toast.warning(
          t('scheduler.toast.markAllReadPartial', {
            processed: result.processed,
            failed: result.failed,
          }),
        );
      } else if (result.processed > 0) {
        toast.success(t('scheduler.toast.markedAllRead'));
      } else if (result.failed > 0) {
        toast.error(t('scheduler.toast.markAllReadFailed'));
      }
    } finally {
      setMarkingAllRead(false);
    }
  }, [markingAllRead, sorted, t, unreadRunCounts]);

  const handleCreateProjectSchedule = useCallback(
    (workingDir: string, deviceId: string | null) => {
      openForm({
        targetDeviceId: deviceId,
        lockDevice: true,
        prefillWorkingDir: workingDir,
      });
    },
    [openForm],
  );

  const handleSubmit = useCallback(
    async (
      input: CreateScheduleInput | UpdateScheduleInput,
      isEdit: boolean,
      targetDeviceId: string | null = formState.targetDeviceId,
    ) => {
      if (isEdit && formState.editingItem) {
        await updateScheduleOnDevice(
          formState.editingItem.deviceId,
          formState.editingItem.schedule.id,
          input,
          formState.editingItem.schedule,
        );
        toast.success(t('scheduler.toast.updated'));
        void refreshDevice(formState.editingItem.deviceId);
        return;
      }
      const created = await createScheduleOnDevice(
        targetDeviceId,
        input as CreateScheduleInput,
      );
      toast.success(t('scheduler.toast.created'));
      if (statusFilter !== 'all' && statusFilter !== 'active') {
        setStatusFilter('active');
      }
      pendingSelectKeyRef.current = scheduleItemKey(targetDeviceId, created.id);
      const targetScope: SchedulerDeviceScope = targetDeviceId ?? LOCAL_SCHEDULE_DEVICE;
      if (effectiveScope !== ALL_SCHEDULE_DEVICES && effectiveScope !== targetScope) {
        setUrlScopeOverride(null);
        setSavedScope(targetScope);
        persistDeviceScope(targetScope);
      }
      void refreshDevice(targetDeviceId);
    },
    [effectiveScope, formState.editingItem, formState.targetDeviceId, refreshDevice, statusFilter, t],
  );

  const handleRunNow = useCallback(
    async (item: ScopedSchedule) => {
      if (!item.deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      if (!beginRunNowBusy(item.key)) return;
      try {
        await runNowScheduleOnDevice(item.deviceId, item.schedule.id);
      } catch (e) {
        if (isUnknownRunNowOutcome(e)) {
          toast.info(t('scheduler.toast.runOutcomeUnknown'));
          void refreshDevice(item.deviceId);
        } else {
          toast.error(
            t('scheduler.toast.runFailed', { error: e instanceof Error ? e.message : String(e) }),
          );
        }
      } finally {
        releaseRunNowBusy(item.key);
      }
    },
    [t, beginRunNowBusy, refreshDevice, releaseRunNowBusy],
  );

  const handleTogglePause = useCallback(
    async (item: ScopedSchedule) => {
      if (!item.deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      const s = item.schedule;
      try {
        if (s.status === 'paused') {
          await resumeScheduleOnDevice(item.deviceId, s.id);
          void refreshDevice(item.deviceId);
          return;
        }
        const inflight = await getScheduleInflightCountOnDevice(item.deviceId, s.id).catch(() => 0);
        if (inflight > 0) {
          const ok = await confirm({
            title: t('scheduler.confirm.pause.title', { name: s.name }),
            description: t('scheduler.confirm.pause.withInflight', { count: inflight }),
            confirmText: t('scheduler.confirm.pause.confirm'),
            cancelText: t('scheduler.confirm.pause.cancel'),
          });
          if (!ok) return;
        }
        await pauseScheduleOnDevice(item.deviceId, s.id);
        void refreshDevice(item.deviceId);
      } catch (e) {
        toast.error(
          t('scheduler.toast.actionFailed', { error: e instanceof Error ? e.message : String(e) }),
        );
      }
    },
    [confirm, refreshDevice, t],
  );

  const handleRename = useCallback(
    async (item: ScopedSchedule, newName: string) => {
      if (!item.deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      try {
        await updateScheduleOnDevice(item.deviceId, item.schedule.id, { name: newName });
        void refreshDevice(item.deviceId);
      } catch (e) {
        toast.error(
          t('scheduler.toast.renameFailed', { error: e instanceof Error ? e.message : String(e) }),
        );
      }
    },
    [refreshDevice, t],
  );

  const handleOpenProjectConfig = useCallback(
    async (workingDir: string, deviceId: string | null) => {
      const filePath = projectAutomationConfigPath(workingDir);
      if (deviceId) {
        try {
          await navigator.clipboard.writeText(filePath);
          toast.success(t('scheduler.detail.remotePathCopied'));
        } catch {
          toast.error(t('scheduler.detail.remotePathCopyFailed'));
        }
        return;
      }
      try {
        const result = await window.electronAPI.openPath(filePath);
        if (shouldShowOpenPathError(result))
          toast.error(result.error || t('scheduler.list.section.openConfigFailed'));
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    },
    [t],
  );

  const handleReloadProject = useCallback(
    async (workingDir: string, deviceId: string | null) => {
      try {
        await reconcileProjectAutomationOnDevice(deviceId, { workingDir });
        void refreshDevice(deviceId);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
    },
    [refreshDevice],
  );

  const copyDepsForDevice = (deviceId: string | null) => ({
    createSchedule: (input: CreateScheduleInput) => createScheduleOnDevice(deviceId, input),
    pauseSchedule: (scheduleId: string) => pauseScheduleOnDevice(deviceId, scheduleId),
    updateSchedule: (scheduleId: string, patch: UpdateScheduleInput) =>
      updateScheduleOnDevice(deviceId, scheduleId, patch),
    deleteSchedule: (scheduleId: string) => deleteScheduleOnDevice(deviceId, scheduleId),
  });
  const toastConversionError = useCallback((e: unknown) => {
    toast.error(
      e instanceof ScheduleConversionError
        ? t(conversionErrorKey(e.code), { error: e.causeMessage })
        : e instanceof Error ? e.message : String(e),
    );
  }, [t]);

  const handlePromoteToProject = useCallback(
    async (item: ScopedSchedule) => {
      const s = item.schedule;
      if (!s.workingDir) {
        toast.warning(t('scheduler.list.promote.noWorkingDir'));
        return;
      }
      try {
        const full = item.deviceId && item.summaryOnly
          ? await hydrateSchedule(item.deviceId, s)
          : s;
        if (full.executionMode === 'script') {
          toast.warning(t('scheduler.list.promote.script'));
          return;
        }
        const unsupported = getPromoteUnsupportedFeatures(full);
        if (unsupported.length > 0) {
          const items = unsupported
            .map((feature) => t(`scheduler.list.promote.unsupported.${feature}`))
            .join(t('scheduler.list.promote.unsupportedSeparator'));
          const ok = await confirm({
            title: t('scheduler.list.promote.confirmDropTitle'),
            description: t('scheduler.list.promote.confirmDropDescription', { items }),
            confirmText: t('scheduler.list.promote.confirmDropAction'),
            cancelText: t('scheduler.confirm.delete.cancel'),
          });
          if (!ok) return;
        }
        await promoteScheduleToProject(full, {
          upsertProjectAutomation: (params) => upsertProjectAutomationOnDevice(item.deviceId, params),
          removeProjectAutomation: (params) => removeProjectAutomationOnDevice(item.deviceId, params),
          listSchedules: () => listSchedulesOnDevice(item.deviceId, { summaryOnly: true }),
          pauseSchedule: (scheduleId) => pauseScheduleOnDevice(item.deviceId, scheduleId),
          deleteSchedule: (scheduleId) => deleteScheduleOnDevice(item.deviceId, scheduleId),
        });
        void refreshDevice(item.deviceId);
        toast.success(t('scheduler.list.promote.success'));
      } catch (e) {
        void refreshDevice(item.deviceId);
        toastConversionError(e);
      }
    },
    [confirm, hydrateSchedule, refreshDevice, t, toastConversionError],
  );

  const handleCloneToUser = useCallback(
    async (item: ScopedSchedule) => {
      const s = item.schedule;
      try {
        const full = item.deviceId && item.summaryOnly
          ? await hydrateSchedule(item.deviceId, s)
          : s;
        await copyProjectScheduleToUser(full, copyDepsForDevice(item.deviceId), {
          name: t('scheduler.list.cloneToUser.namePrefix', { name: full.name }),
        });
        void refreshDevice(item.deviceId);
        toast.success(t('scheduler.list.cloneToUser.success'));
      } catch (e) {
        void refreshDevice(item.deviceId);
        toastConversionError(e);
      }
    },
    [hydrateSchedule, refreshDevice, t, toastConversionError],
  );

  const handleRemoveProjectSchedule = useCallback(
    async (item: ScopedSchedule) => {
      const s = item.schedule;
      if (!s.workingDir || !s.projectConfigId) return;
      const result = await confirmThree({
        title: t('scheduler.list.removeProject.confirmTitle'),
        description: t('scheduler.list.removeProject.confirmDescription', { name: s.name }),
        confirmText: t('scheduler.list.removeProject.confirm'),
        tertiaryText: t('scheduler.list.removeProject.demote'),
        cancelText: t('scheduler.confirm.delete.cancel'),
      });
      if (result === 'cancel') return;
      try {
        if (result === 'tertiary') {
          const full = item.deviceId && item.summaryOnly
            ? await hydrateSchedule(item.deviceId, s)
            : s;
          await demoteProjectScheduleToUser(full, {
            createSchedule: (input) => createScheduleOnDevice(item.deviceId, input),
            pauseSchedule: (scheduleId) => pauseScheduleOnDevice(item.deviceId, scheduleId),
            deleteSchedule: (scheduleId) => deleteScheduleOnDevice(item.deviceId, scheduleId),
            removeProjectAutomation: (params) =>
              removeProjectAutomationOnDevice(item.deviceId, params),
          });
          void refreshDevice(item.deviceId);
          toast.success(t('scheduler.list.removeProject.demoteSuccess'));
          return;
        }
        await removeProjectAutomationOnDevice(item.deviceId, {
          workingDir: s.workingDir,
          id: s.projectConfigId,
        });
        void refreshDevice(item.deviceId);
      } catch (e) {
        void refreshDevice(item.deviceId);
        toast.error(
          e instanceof ScheduleConversionError
            ? t(conversionErrorKey(e.code), { error: e.causeMessage })
            : e instanceof Error
              ? e.message
              : String(e),
        );
      }
    },
    [confirmThree, hydrateSchedule, refreshDevice, t],
  );

  const handleDelete = useCallback(
    (item: ScopedSchedule) => {
      const s = item.schedule;
      if (s.source === 'bot') return;
      if (!item.deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      requestDeleteSchedule({
        id: s.id,
        name: s.name,
        deviceId: item.deviceId,
        source: s.source,
        workingDir: s.workingDir ?? undefined,
        projectConfigId: s.projectConfigId ?? undefined,
        targetSessionId: s.targetSessionId,
      });
    },
    [requestDeleteSchedule, t],
  );

  const handleResumeAllPausedPrs = useCallback(async () => {
    const targets = pausedPrSchedules;
    if (targets.length === 0 || pausedPrBusy) return;
    if (targets.length > 1) {
      const ok = await confirm({
        title: t('scheduler.pause.resumeAllConfirmTitle', { count: targets.length }),
        description: t('scheduler.pause.resumeAllConfirmDescription'),
        confirmText: t('scheduler.pause.resumeAllConfirmAction'),
        cancelText: t('scheduler.confirm.pause.cancel'),
      });
      if (!ok) return;
    }
    setPausedPrBusy(true);
    try {
      const results = await Promise.allSettled(
        targets.map((item) => resumeScheduleOnDevice(item.deviceId, item.schedule.id)),
      );
      const resumed = results.filter((r) => r.status === 'fulfilled').length;
      const failed = results.length - resumed;
      if (failed === 0) {
        toast.success(t('scheduler.pause.resumeAllDone', { count: resumed }));
      } else {
        toast.warning(t('scheduler.pause.resumeAllPartial', { resumed, failed }));
      }
      void refreshScope();
    } finally {
      setPausedPrBusy(false);
    }
  }, [confirm, pausedPrBusy, pausedPrSchedules, refreshScope, t]);

  const handleCleanMergedPausedPrs = useCallback(async () => {
    const candidates = pausedPrSchedules.filter((item) => item.schedule.source !== 'project');
    if (candidates.length === 0 || pausedPrBusy) return;
    setPausedPrBusy(true);
    try {
      const refsByKey = new Map<string, NonNullable<ReturnType<typeof parseSessionPrUrl>>[]>();
      const uniqueQueries = new Map<string, NonNullable<ReturnType<typeof parseSessionPrUrl>>>();
      for (const item of candidates) {
        const refs = schedulePrTriggers(item.schedule)
          .map((rule) => parseSessionPrUrl(rule.url))
          .filter((ref): ref is NonNullable<ReturnType<typeof parseSessionPrUrl>> => ref !== null);
        if (refs.length === 0) continue;
        refsByKey.set(item.key, refs);
        for (const ref of refs) uniqueQueries.set(prStatusKey(ref), ref);
      }
      const queryList = [...uniqueQueries.values()];
      if (queryList.length === 0) {
        toast.info(t('scheduler.pause.noMergedFound'));
        return;
      }
      const statusMap = new Map<string, PrStatusResult>();
      let okCount = 0;
      for (let i = 0; i < queryList.length; i += 10) {
        const batch = queryList.slice(i, i + 10).map((ref) => ({
          owner: ref.owner,
          repo: ref.repo,
          prNumber: ref.prNumber,
          ...(ref.provider === 'gitlab' ? { provider: ref.provider, host: ref.host } : {}),
        }));
        const results = (await window.electronAPI.gitContext.getPrStatuses(batch, {
          refresh: true,
        })) as PrStatusResult[];
        for (const result of results) {
          statusMap.set(prStatusKey(result), result);
          if (result.ok) okCount += 1;
        }
      }
      if (okCount === 0) {
        toast.error(t('scheduler.pause.checkFailed'));
        return;
      }
      const completed = candidates.filter((item) => {
        const refs = refsByKey.get(item.key);
        if (!refs || refs.length === 0) return false;
        return refs.every((ref) => {
          const st = statusMap.get(prStatusKey(ref));
          return Boolean(st?.ok && (st.status === 'merged' || st.status === 'closed'));
        });
      });
      if (completed.length === 0) {
        toast.info(t('scheduler.pause.noMergedFound'));
        return;
      }
      const previewNames = completed
        .slice(0, 5)
        .map((item) => item.schedule.name)
        .join(', ');
      const namesText =
        completed.length > 5 ? `${previewNames} (+${completed.length - 5})` : previewNames;
      const ok = await confirm({
        title: t('scheduler.pause.cleanMergedConfirmTitle', { count: completed.length }),
        description: t('scheduler.pause.cleanMergedConfirmDescription', { names: namesText }),
        confirmText: t('scheduler.pause.cleanMergedConfirmAction'),
        cancelText: t('scheduler.confirm.delete.cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      const deleted = await Promise.allSettled(
        completed.map((item) => deleteScheduleOnDevice(item.deviceId, item.schedule.id)),
      );
      const count = deleted.filter((r) => r.status === 'fulfilled').length;
      if (count > 0) {
        toast.success(t('scheduler.pause.cleanMergedDone', { count }));
        void refreshScope();
      }
    } catch {
      toast.error(t('scheduler.pause.checkFailed'));
    } finally {
      setPausedPrBusy(false);
    }
  }, [confirm, pausedPrBusy, pausedPrSchedules, refreshScope, t]);

  const isSingleRemoteOfflineEmpty = Boolean(
    selectedRemoteDevice &&
      !selectedRemoteDevice.online &&
      selectedRemoteDevice.schedules.length === 0,
  );
  const isSingleRemoteError = Boolean(
    selectedRemoteDevice &&
      selectedRemoteDevice.online &&
      selectedRemoteDevice.error &&
      !selectedRemoteDevice.loadedOnce,
  );
  const isSingleRemoteLoading = Boolean(
    selectedRemoteDevice &&
      selectedRemoteDevice.online &&
      !selectedRemoteDevice.loadedOnce &&
      !selectedRemoteDevice.error,
  );
  const isLocalError = effectiveScope === LOCAL_SCHEDULE_DEVICE && Boolean(localError);
  const anyAllModePendingOrErrored =
    effectiveScope === ALL_SCHEDULE_DEVICES &&
    remoteDevices.some(
      (d) => !d.revoked && d.online && (!d.loadedOnce || Boolean(d.error)),
    );

  const isEmpty =
    !isSingleRemoteOfflineEmpty &&
    !isSingleRemoteError &&
    !isSingleRemoteLoading &&
    !isLocalError &&
    !(effectiveScope === LOCAL_SCHEDULE_DEVICE && localLoading) &&
    !(effectiveScope === ALL_SCHEDULE_DEVICES && (localLoading || anyAllModePendingOrErrored)) &&
    items.length === 0;

  const canCreateInHeader =
    !isLocalError &&
    !isEmpty &&
    !isSingleRemoteOfflineEmpty &&
    !isSingleRemoteError &&
    !(selectedRemoteDevice && !selectedRemoteDevice.online);

  const selectedDeferral = useMemo(() => {
    if (!selected) return undefined;
    const snap = runtimeSnapshotsByDevice.get(selected.deviceId ?? LOCAL_SCHEDULE_DEVICE);
    return snap?.deferredSchedules?.find((item) => item.scheduleId === selected.schedule.id);
  }, [runtimeSnapshotsByDevice, selected]);

  const formTargetDeviceName = useMemo(() => {
    if (!formState.targetDeviceId) return null;
    return (
      remoteDevices.find((d) => d.deviceId === formState.targetDeviceId)?.name ??
      formState.targetDeviceId
    );
  }, [formState.targetDeviceId, remoteDevices]);

  const localNonBotCount = useMemo(
    () => localSchedules.filter((s) => s.source !== 'bot').length,
    [localSchedules],
  );

  const showDevicePicker =
    remoteDevices.length > 0 || effectiveScope !== LOCAL_SCHEDULE_DEVICE;

  return (
    <div className="app-wallpaper-surface flex h-full w-full flex-col bg-[hsl(var(--content-area))]">
      <header
        className="flex min-h-[52px] shrink-0 items-center justify-between gap-4 border-b border-[var(--cmd-palette-border)] px-5 py-2.5"
        style={WINDOW_DRAG_STYLE}
      >
        <div className="flex min-w-0 items-center gap-2.5" style={WINDOW_NO_DRAG_STYLE}>
          <Timer
            size={17}
            strokeWidth={1.75}
            className="shrink-0 text-[var(--settings-section-desc)]"
            aria-hidden
          />
          <h1 className="shrink-0 text-base font-medium leading-none text-[var(--msg-assistant-text)]">
            {t('scheduler.page.title')}
          </h1>
          {showDevicePicker && (
            <>
              <span
                aria-hidden
                className="select-none text-sm text-[var(--text-placeholder)]"
              >
                /
              </span>
              <SchedulerDevicePicker
                scope={effectiveScope}
                onSelect={handleSelectDeviceScope}
                localDevice={localDevice}
                localCount={localNonBotCount}
                remoteDevices={remoteDevices}
              />
            </>
          )}
          {filterWorkingDir && (
            <span className="truncate rounded-lg bg-[var(--chat-input-chip-bg)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
              {filterWorkingDir}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2" style={WINDOW_NO_DRAG_STYLE}>
          {canCreateInHeader && (
            <NewAutomationButton
              onClick={handleCreate}
              onOpenTemplates={() => setTemplatesOpen(true)}
            />
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-hidden">
        {isLocalError && (
          <p className="px-6 py-5 text-sm text-[var(--cmd-palette-item-meta)]">
            {t('scheduler.page.loadFailed', { error: localError })}
          </p>
        )}

        {isSingleRemoteOfflineEmpty && selectedRemoteDevice && (
          <RemoteDeviceStatusState
            device={selectedRemoteDevice}
            title={t('scheduler.devicePicker.offlineStateTitle', {
              device: selectedRemoteDevice.name,
            })}
            description={t('scheduler.devicePicker.offlineStateDesc')}
            action={
              <Button
                variant="secondary"
                size="lg"
                type="button"
                onClick={() => handleSelectDeviceScope(LOCAL_SCHEDULE_DEVICE)}
              >
                {t('scheduler.devicePicker.backToThisComputer')}
              </Button>
            }
          />
        )}

        {isSingleRemoteError && selectedRemoteDevice && (
          <RemoteDeviceStatusState
            device={selectedRemoteDevice}
            title={t('scheduler.devicePicker.errorStateTitle', {
              device: selectedRemoteDevice.name,
            })}
            description={selectedRemoteDevice.error ?? t('scheduler.devicePicker.deviceLoadFailed')}
            action={
              <Button
                variant="secondary"
                size="lg"
                type="button"
                onClick={() => void refreshDevice(selectedRemoteDevice.deviceId)}
              >
                <RefreshCw size={13} aria-hidden />
                {t('scheduler.devicePicker.retry')}
              </Button>
            }
          />
        )}

        {isSingleRemoteLoading && selectedRemoteDevice && (
          <div className="flex h-full items-center justify-center gap-2 text-13 text-[var(--text-secondary)]">
            <Spinner size={15} />
            <span>
              {t('scheduler.devicePicker.loadingDevice', { device: selectedRemoteDevice.name })}
            </span>
          </div>
        )}

        {isEmpty && (
          <EmptyState
            deviceId={defaultCreateTargetDeviceId}
            deviceName={selectedRemoteDevice?.name ?? null}
            onCreate={handleCreate}
            onCreateFromTemplate={handleCreateFromTemplate}
          />
        )}

        {!isLocalError &&
          !isSingleRemoteOfflineEmpty &&
          !isSingleRemoteError &&
          !isSingleRemoteLoading &&
          !isEmpty && (
            <div className={cn('flex h-full', isResizing && 'cursor-col-resize select-none')}>
              <TaskListPane
                items={sorted}
                showDeviceHeaders={effectiveScope === ALL_SCHEDULE_DEVICES}
                deviceSections={deviceSections}
                selectedKey={selectedKey}
                unreadRunCounts={unreadRunCounts}
                onSelect={(item) => setSelectedKey(item.key)}
                statusFilter={statusFilter}
                onStatusFilterChange={handleStatusFilterChange}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                searchInputRef={searchInputRef}
                onMarkAllRead={handleMarkAllRead}
                markingAllRead={markingAllRead}
                onTogglePause={handleTogglePause}
                onDuplicate={handleDuplicate}
                onDelete={handleDelete}
                onRename={handleRename}
                onOpenProjectConfig={handleOpenProjectConfig}
                onReloadProject={handleReloadProject}
                onCreateProjectSchedule={handleCreateProjectSchedule}
                onPromoteToProject={handlePromoteToProject}
                onEditProjectSchedule={openEditDialog}
                onCloneToUser={handleCloneToUser}
                onRemoveProjectSchedule={handleRemoveProjectSchedule}
                onRunNow={handleRunNow}
                runNowBusyKeys={runNowBusyKeys}
                runtimeSnapshotsByDevice={runtimeSnapshotsByDevice}
                onRetryDevice={(deviceId) => void refreshDevice(deviceId)}
                offlineBannerDeviceName={
                  selectedRemoteDevice && !selectedRemoteDevice.online
                    ? selectedRemoteDevice.name
                    : null
                }
                width={taskListWidth}
                onResizeStart={handlePaneResizeStart}
                onResizeReset={handlePaneResizeReset}
                pausedPrCount={pausedPrSchedules.length}
                pausedPrBusy={pausedPrBusy}
                onResumeAllPausedPrs={handleResumeAllPausedPrs}
                onCleanMergedPausedPrs={handleCleanMergedPausedPrs}
              />
              {selected && selectedSchedule ? (
                <RunHistoryPane
                  schedule={selectedSchedule}
                  deviceId={selected.deviceId}
                  deviceName={selected.deviceName}
                  deviceOnline={selected.deviceOnline}
                  devicePlatform={selected.devicePlatform}
                  showDeviceInSubtitle={effectiveScope === ALL_SCHEDULE_DEVICES}
                  deferral={selectedDeferral}
                  connectionSetupVisible={!formState.open && !templatesOpen}
                  onRunNow={() => handleRunNow(selected)}
                  onTogglePause={() => handleTogglePause(selected)}
                  onEdit={() => void openEditDialog(selected)}
                  onDuplicate={() => handleDuplicate(selected)}
                  onDelete={() => handleDelete(selected)}
                  runNowBusy={runNowBusyKeys.has(selected.key)}
                />
              ) : (
                <div className="flex flex-1 items-center justify-center px-6 text-13 text-[var(--text-tertiary)]">
                  {searchQuery.trim()
                    ? t('scheduler.list.noSearchResults')
                    : t('scheduler.detail.selectPrompt')}
                </div>
              )}
            </div>
          )}
      </div>

      <Dialog.Root open={templatesOpen} onOpenChange={setTemplatesOpen}>
        <Dialog.Portal>
          <Dialog.Overlay
            className="modal-scrim fixed inset-0 z-modal"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          />
          <Dialog.Content
            aria-describedby={undefined}
            onPointerDownOutside={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
            className={cn(
              'modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[82vh] w-[min(720px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col',
              'overflow-hidden outline-none',
            )}
          >
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3.5">
              <Dialog.Title className="text-15 font-medium text-[var(--msg-assistant-text)]">
                {t('scheduler.template.dialogTitle')}
              </Dialog.Title>
              <button
                type="button"
                aria-label={t('scheduler.button.close')}
                onClick={() => setTemplatesOpen(false)}
                className="flex size-7 items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--msg-assistant-text)]"
              >
                <X size={15} strokeWidth={2} aria-hidden />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              <TemplateGallery
                deviceId={defaultCreateTargetDeviceId}
                onSelect={(template) => {
                  setTemplatesOpen(false);
                  handleCreateFromTemplate(template);
                }}
              />
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ScheduleFormDialog
        open={formState.open}
        onOpenChange={(open) => {
          if (!open) closeForm();
        }}
        initial={formState.editingItem?.schedule ?? null}
        targetDeviceId={formState.targetDeviceId}
        targetDeviceName={formTargetDeviceName}
        selectableDevices={selectableDevicesForForm}
        lockTargetDevice={formState.lockDevice}
        onTargetDeviceChange={(deviceId) =>
          setFormState((prev) => ({ ...prev, targetDeviceId: deviceId }))
        }
        initialTemplate={formState.initialTemplate}
        initialValues={formState.initialValues}
        initialWorkingDir={formState.prefillWorkingDir}
        requestedByGhostName={formState.pluginOrigin?.ghostName ?? null}
        editProjectSchedule={formState.editingItem?.schedule.source === 'project'}
        onSubmit={handleSubmit}
      />
      {deleteScheduleDialog}
    </div>
  );
}

function NewAutomationButton({
  onClick,
  onOpenTemplates,
}: {
  onClick: () => void;
  onOpenTemplates?: () => void;
}) {
  const { t } = useTranslation();
  if (!onOpenTemplates) {
    return (
      <Button variant="cta" size="lg" type="button" onClick={onClick}>
        <Plus size={14} strokeWidth={2.5} />
        {t('scheduler.button.newAutomation')}
      </Button>
    );
  }
  return (
    <div className="inline-flex h-8 items-center overflow-hidden rounded-full bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)]">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'inline-flex h-full items-center gap-1.5 pl-3.5 pr-2.5 text-13 font-medium transition-colors',
          'hover:bg-[var(--button-cta-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
        )}
      >
        <Plus size={13} strokeWidth={2.5} aria-hidden />
        <span>{t('scheduler.button.newAutomation')}</span>
      </button>
      <span aria-hidden className="h-3.5 w-px bg-current opacity-20" />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t('scheduler.button.moreCreateOptionsAria')}
            className={cn(
              'inline-flex h-full items-center justify-center pl-2 pr-2.5 transition-colors',
              'hover:bg-[var(--button-cta-hover)] data-[state=open]:bg-[var(--button-cta-hover)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
            )}
          >
            <ChevronDown size={12} strokeWidth={2.25} aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="min-w-[180px]">
          <DropdownMenuItem onSelect={onClick}>
            <Plus size={13} strokeWidth={2} className="mr-2" aria-hidden />
            {t('scheduler.button.newBlankAutomation')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onOpenTemplates}>
            <Sparkles size={13} strokeWidth={2} className="mr-2" aria-hidden />
            {t('scheduler.button.createFromTemplate')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function RemoteDeviceStatusState({
  device,
  title,
  description,
  action,
}: {
  device: { deviceId: string; name: string; platform: string | null };
  title: string;
  description: string;
  action: React.ReactNode;
}) {
  return (
    <div className="flex h-full w-full items-center justify-center px-8">
      <div className="flex max-w-md flex-col items-center gap-3 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)] text-[var(--text-secondary)]">
          <DeviceIcon
            deviceId={device.deviceId}
            platform={device.platform}
            name={device.name}
            size={24}
          />
        </div>
        <h2 className="text-base font-medium text-[var(--msg-assistant-text)]">{title}</h2>
        <p className="text-sm text-[var(--cmd-palette-item-meta)]">{description}</p>
        <div className="pt-1">{action}</div>
      </div>
    </div>
  );
}

function EmptyState({
  deviceId,
  deviceName,
  onCreate,
  onCreateFromTemplate,
}: {
  deviceId: string | null;
  deviceName: string | null;
  onCreate: () => void;
  onCreateFromTemplate: (template: ScheduleTemplate) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex h-full w-full flex-col overflow-y-auto px-8 pt-12 pb-8 [scrollbar-gutter:stable_both-edges]">
      <div className="mx-auto flex w-full max-w-[800px] flex-col gap-8">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)]">
            <Timer size={28} strokeWidth={1.5} className="text-[var(--cmd-palette-item-meta)]" />
          </div>
          <h2 className="text-lg font-medium text-[var(--msg-assistant-text)]">
            {deviceName
              ? t('scheduler.empty.remoteHeading', { device: deviceName })
              : t('scheduler.empty.promptHeading')}
          </h2>
          <p className="max-w-md text-sm text-[var(--cmd-palette-item-meta)]">
            {t('scheduler.empty.promptDescription')}
          </p>
          <NewAutomationButton onClick={onCreate} />
        </div>
        <div className="flex flex-col gap-2">
          <h3 className="text-xs font-medium uppercase tracking-wider text-[var(--cmd-palette-item-meta)]">
            {t('scheduler.template.gallery.heading')}
          </h3>
          <TemplateGallery onSelect={onCreateFromTemplate} deviceId={deviceId} />
        </div>
      </div>
    </div>
  );
}
