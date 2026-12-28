import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getSessionDeviceId, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useSearchParams } from 'react-router-dom';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { orcaWorkflowsFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { createSingleOrcaWorker } from '../createSingleOrcaWorker';
import { archiveOrcaWorker } from '../workerArchive';
import { extractIpcError } from '@/utils/ipcError';
import {
  parseConversationSearchJump,
  type ConversationSearchJump,
} from '../../../../shared/conversationSearchJump';
import type { CreateWorkerForm } from '../CreateWorkerPopover';
import type { EditWorkerForm } from '../EditWorkerPopover';
import { useWorkers } from './useWorkers';
import { clearWorkerAttention } from '../lib/workerAttentionStore';
import { switchOrcaWorkerFocus } from '../lib/workerSelectionActions';
import { getWorkerDisplayIdentity } from '../workerLabel';

export interface WorkerFocusSync {
  workerId: string;
  status: 'pending' | 'failed';
}

type FocusSelection = WorkerFocusSync & { scope: string };

const log = createLogger('OrcaWorkerSelection');

function parseSearchJump(state: unknown): ConversationSearchJump | null {
  if (!state || typeof state !== 'object') return null;
  return parseConversationSearchJump((state as { searchJump?: unknown }).searchJump);
}

export interface UseOrcaWorkerSelectionOptions {
  leadSessionId: string;
  deviceId?: string;
  viewVisible: boolean;
  focusWorkerSessionId?: string | null;
  focusWorkerHintRevision?: number;
  searchJump?: ConversationSearchJump | null;
  onFocusWorkerSessionIdConsumed?: (revision: number) => void;
  onSelectionIntentCleared?: (revision: number) => void;
}

export function useOrcaWorkerSelection({
  leadSessionId,
  deviceId,
  viewVisible,
  focusWorkerSessionId,
  focusWorkerHintRevision,
  searchJump: searchJumpProp,
  onFocusWorkerSessionIdConsumed,
  onSelectionIntentCleared,
}: UseOrcaWorkerSelectionOptions) {
  const { t } = useTranslation();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const {
    workers,
    focusedWorker,
    activeWorkerCount,
    softLimit,
    hardLimit,
    refresh,
    refreshCreationState,
  } = useWorkers(leadSessionId);
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const readLeadRoute = useCallback(() => getSessionDeviceId(leadSessionId) ?? null, [leadSessionId]);
  const leadRoute = useSyncExternalStore(remoteProjectsStore.subscribe, readLeadRoute);
  const focusScope = JSON.stringify([leadSessionId, deviceId ?? null, leadRoute, owner.dataOwnerId, owner.generation]);
  const [focusSelection, setFocusSelection] = useState<FocusSelection | null>(null);
  const focusIntent = useRef<FocusSelection | null>(null);
  const focusErrorToastIdRef = useRef<string | null>(null);
  const lastFocusedWorkerId = useRef(focusedWorker?.workerId);
  const dismissFocusErrorToast = useCallback(() => {
    const id = focusErrorToastIdRef.current;
    focusErrorToastIdRef.current = null;
    if (id !== null) toast.dismiss(id);
  }, []);
  const clearFocusSelection = useCallback(() => {
    focusIntent.current = null;
    setFocusSelection(null);
    dismissFocusErrorToast();
  }, [dismissFocusErrorToast]);
  const focusSync: WorkerFocusSync | null = focusSelection?.scope === focusScope && workers.some(
    worker => worker.workerId === focusSelection.workerId,
  ) ? { workerId: focusSelection.workerId, status: focusSelection.status } : null;
  const optimisticWorkerId = focusSync?.workerId;
  const focusedWorkerId = focusedWorker?.workerId;

  useLayoutEffect(() => () => {
    focusIntent.current = null;
    dismissFocusErrorToast();
  }, [dismissFocusErrorToast, focusScope]);

  useLayoutEffect(() => {
    if (focusSelection && !optimisticWorkerId) clearFocusSelection();
  }, [clearFocusSelection, focusSelection, optimisticWorkerId]);

  useLayoutEffect(() => {
    const changed = lastFocusedWorkerId.current !== focusedWorkerId;
    lastFocusedWorkerId.current = focusedWorkerId;
    if (changed && focusedWorkerId && focusIntent.current?.status === 'failed') clearFocusSelection();
  }, [clearFocusSelection, focusedWorkerId]);

  const [createOpen, setCreateOpen] = useState(false);
  const editIntent = useRef<{
    leadId: string;
    workerId: string;
    workflows: ReturnType<typeof orcaWorkflowsFor>;
    current(): boolean;
    dispose(): void;
  } | null>(null);
  const [editWorkerId, setEditWorkerId] = useState<string | null>(null);
  const [searchJumpPinnedWorkerSessionId, setSearchJumpPinnedWorkerSessionId] = useState<
    string | null
  >(null);
  const [focusWorkerPinnedSessionId, setFocusWorkerPinnedSessionId] = useState<string | null>(null);
  const activeFocusWorkerHintRevisionRef = useRef(0);
  const selectionIntentGenerationRef = useRef(0);
  const pendingFocusTimeoutRef = useRef<number | null>(null);
  const acknowledgingDoneWorkerIdsRef = useRef<Set<string>>(new Set());
  const focusWorkerSessionIdRef = useRef(focusWorkerSessionId);
  focusWorkerSessionIdRef.current = focusWorkerSessionId;
  const onFocusWorkerSessionIdConsumedRef = useRef(onFocusWorkerSessionIdConsumed);
  onFocusWorkerSessionIdConsumedRef.current = onFocusWorkerSessionIdConsumed;
  const workersRef = useRef(workers);
  workersRef.current = workers;
  const [pendingFocusWorkerSessionId, setPendingFocusWorkerSessionId] = useState<string | null>(
    null,
  );

  const urlWorkerSessionId = searchParams.get('worker');
  const focusWorkerHintSessionId = focusWorkerSessionId || focusWorkerPinnedSessionId;
  const explicitWorkerSessionId = focusWorkerHintSessionId || urlWorkerSessionId;
  const locationSearchJump = useMemo(() => parseSearchJump(location.state), [location.state]);
  const searchJump = searchJumpProp !== undefined ? searchJumpProp : locationSearchJump;
  const searchJumpSessionId = searchJump?.sessionId ?? null;
  const normalizedFocusWorkerHintRevision =
    focusWorkerHintRevision ?? (focusWorkerSessionId ? 1 : 0);

  useEffect(() => {
    selectionIntentGenerationRef.current += 1;
    if (pendingFocusTimeoutRef.current !== null) {
      window.clearTimeout(pendingFocusTimeoutRef.current);
      pendingFocusTimeoutRef.current = null;
    }
    activeFocusWorkerHintRevisionRef.current = 0;
    setSearchJumpPinnedWorkerSessionId(null);
    setFocusWorkerPinnedSessionId(null);
    setPendingFocusWorkerSessionId(null);
    setEditWorkerId(null);
  }, [leadSessionId]);

  const searchJumpWorkerSessionId = useMemo(
    () =>
      searchJumpSessionId && searchJumpSessionId === explicitWorkerSessionId
        ? searchJumpSessionId
        : null,
    [explicitWorkerSessionId, searchJumpSessionId],
  );
  const effectiveSearchJumpWorkerSessionId =
    searchJumpWorkerSessionId ??
    (searchJumpPinnedWorkerSessionId === explicitWorkerSessionId
      ? searchJumpPinnedWorkerSessionId
      : null);

  useEffect(() => {
    if (searchJumpWorkerSessionId) {
      setSearchJumpPinnedWorkerSessionId(searchJumpWorkerSessionId);
    }
  }, [searchJumpWorkerSessionId]);

  useEffect(() => {
    if (
      searchJumpPinnedWorkerSessionId &&
      explicitWorkerSessionId !== searchJumpPinnedWorkerSessionId
    ) {
      setSearchJumpPinnedWorkerSessionId(null);
    }
  }, [explicitWorkerSessionId, searchJumpPinnedWorkerSessionId]);

  useEffect(() => {
    if (
      normalizedFocusWorkerHintRevision === 0 ||
      activeFocusWorkerHintRevisionRef.current === normalizedFocusWorkerHintRevision
    ) {
      return;
    }
    const generation = selectionIntentGenerationRef.current + 1;
    selectionIntentGenerationRef.current = generation;
    if (pendingFocusTimeoutRef.current !== null) {
      window.clearTimeout(pendingFocusTimeoutRef.current);
      pendingFocusTimeoutRef.current = null;
    }
    activeFocusWorkerHintRevisionRef.current = normalizedFocusWorkerHintRevision;
    const focusIntentSessionId = focusWorkerSessionIdRef.current;
    if (!focusIntentSessionId) {
      setFocusWorkerPinnedSessionId(null);
      setPendingFocusWorkerSessionId(null);
      return;
    }
    const targetSessionId = focusIntentSessionId;
    setFocusWorkerPinnedSessionId(focusIntentSessionId);
    onFocusWorkerSessionIdConsumedRef.current?.(normalizedFocusWorkerHintRevision);

    if (workersRef.current.some((worker) => worker.sessionId === focusIntentSessionId)) {
      setPendingFocusWorkerSessionId(null);
      return;
    }

    setPendingFocusWorkerSessionId(focusIntentSessionId);

    let cancelled = false;
    const timeout = window.setTimeout(() => {
      if (pendingFocusTimeoutRef.current === timeout) pendingFocusTimeoutRef.current = null;
      if (
        !cancelled &&
        activeFocusWorkerHintRevisionRef.current === normalizedFocusWorkerHintRevision &&
        selectionIntentGenerationRef.current === generation &&
        !workersRef.current.some((worker) => worker.sessionId === targetSessionId)
      ) {
        setPendingFocusWorkerSessionId(null);
        setFocusWorkerPinnedSessionId(null);
      }
    }, 5000);
    pendingFocusTimeoutRef.current = timeout;
    void refresh().then((result) => {
      if (
        cancelled ||
        !result ||
        result.status !== 'applied' ||
        activeFocusWorkerHintRevisionRef.current !== normalizedFocusWorkerHintRevision ||
        selectionIntentGenerationRef.current !== generation
      ) {
        return;
      }
      setPendingFocusWorkerSessionId(null);
      if (result.workers.some((worker) => worker.sessionId === targetSessionId)) {
        setFocusWorkerPinnedSessionId(targetSessionId);
      } else {
        setFocusWorkerPinnedSessionId(null);
      }
      window.clearTimeout(timeout);
      if (pendingFocusTimeoutRef.current === timeout) pendingFocusTimeoutRef.current = null;
    });
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      if (pendingFocusTimeoutRef.current === timeout) pendingFocusTimeoutRef.current = null;
    };
  }, [leadSessionId, normalizedFocusWorkerHintRevision, refresh]);

  useEffect(() => {
    if (!pendingFocusWorkerSessionId) return;
    if (workers.some((worker) => worker.sessionId === pendingFocusWorkerSessionId)) {
      selectionIntentGenerationRef.current += 1;
      if (pendingFocusTimeoutRef.current !== null) {
        window.clearTimeout(pendingFocusTimeoutRef.current);
        pendingFocusTimeoutRef.current = null;
      }
      setPendingFocusWorkerSessionId(null);
    }
  }, [pendingFocusWorkerSessionId, workers]);

  const selectedWorkerRecord = useMemo(() => {
    if (effectiveSearchJumpWorkerSessionId) {
      const searchJumpWorkerRecord = workers.find(
        (w) => w.sessionId === effectiveSearchJumpWorkerSessionId,
      );
      if (searchJumpWorkerRecord) return searchJumpWorkerRecord;
    }
    if (focusWorkerHintSessionId) {
      const hintedWorkerRecord = workers.find((w) => w.sessionId === focusWorkerHintSessionId);
      if (hintedWorkerRecord) return hintedWorkerRecord;
      const shouldWaitForPendingFocusWorker =
        pendingFocusWorkerSessionId === focusWorkerHintSessionId;
      if (shouldWaitForPendingFocusWorker) return null;
    }
    if (optimisticWorkerId) {
      const optimisticWorker = workers.find(worker => worker.workerId === optimisticWorkerId);
      if (optimisticWorker) return optimisticWorker;
    }
    if (focusedWorker) return focusedWorker;
    if (urlWorkerSessionId) {
      const explicitWorkerRecord = workers.find((w) => w.sessionId === urlWorkerSessionId);
      if (explicitWorkerRecord) return explicitWorkerRecord;
    }
    return workers[0] ?? null;
  }, [
    effectiveSearchJumpWorkerSessionId,
    focusWorkerHintSessionId,
    focusedWorker,
    optimisticWorkerId,
    pendingFocusWorkerSessionId,
    urlWorkerSessionId,
    workers,
  ]);
  const selectedWorkerId = selectedWorkerRecord?.workerId ?? null;
  const workerSessionId = selectedWorkerRecord?.sessionId ?? null;
  const editWorker = useMemo(
    () => (editWorkerId ? workers.find((w) => w.workerId === editWorkerId) ?? null : null),
    [editWorkerId, workers],
  );

  const clearSelectionHints = useCallback(() => {
    selectionIntentGenerationRef.current += 1;
    if (pendingFocusTimeoutRef.current !== null) {
      window.clearTimeout(pendingFocusTimeoutRef.current);
      pendingFocusTimeoutRef.current = null;
    }
    setSearchJumpPinnedWorkerSessionId(null);
    setFocusWorkerPinnedSessionId(null);
    setPendingFocusWorkerSessionId(null);
    onSelectionIntentCleared?.(normalizedFocusWorkerHintRevision);
  }, [normalizedFocusWorkerHintRevision, onSelectionIntentCleared]);

  const acknowledgeDoneWorker = useCallback(
    async (workerId: string): Promise<boolean> => {
      const key = JSON.stringify([focusScope, workerId]);
      if (acknowledgingDoneWorkerIdsRef.current.has(key)) return false;
      acknowledgingDoneWorkerIdsRef.current.add(key);
      try {
        await orcaWorkflowsFor(leadSessionId).idleWorker(leadSessionId, workerId, 'done');
        return true;
      } catch (err) {
        const errorCode = extractIpcError(err)?.code;
        if (errorCode === 'WORKER_STATE_CHANGED' || errorCode === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
          log.debug('done acknowledgement skipped after worker state changed', { workerId });
          return false;
        }
        throw err;
      } finally {
        acknowledgingDoneWorkerIdsRef.current.delete(key);
      }
    },
    [focusScope, leadSessionId],
  );

  const visibleDoneWorkerId =
    viewVisible && !focusSync && selectedWorkerRecord?.status === 'done' ? selectedWorkerRecord.workerId : null;

  useEffect(() => {
    if (!visibleDoneWorkerId) return;
    let current = true;
    const stillVisible = () => current && !focusIntent.current && isDataOwnerGenerationCurrent(owner) && readLeadRoute() === leadRoute;
    void acknowledgeDoneWorker(visibleDoneWorkerId)
      .then((acknowledged) => {
        if (acknowledged && stillVisible()) {
          clearWorkerAttention(visibleDoneWorkerId);
          return refresh();
        }
        return undefined;
      })
      .catch((err: unknown) => {
        if (stillVisible()) toast.error(err instanceof Error ? err.message : String(err));
      });
    return () => { current = false; };
  }, [acknowledgeDoneWorker, leadRoute, owner, readLeadRoute, refresh, visibleDoneWorkerId]);

  const handleCreateWorker = useCallback(async (form: CreateWorkerForm) => {
    if (!await createSingleOrcaWorker({ leadSessionId, deviceId, form, workers, t })) return;
    setCreateOpen(false);
    void refresh().catch(() => undefined);
  }, [deviceId, leadSessionId, refresh, t, workers]);

  const handleSwitchFocus = useCallback((workerId: string) => {
    clearSelectionHints();
    if (!isDataOwnerGenerationCurrent(owner) || readLeadRoute() !== leadRoute) return;
    const worker = workersRef.current.find(item => item.workerId === workerId);
    if (!worker) return;
    const previous = focusIntent.current;
    if (previous?.status === 'pending' && previous.workerId === workerId) return;
    const retry = previous?.workerId === workerId && previous.status === 'failed';
    const pendingOther = previous?.status === 'pending' && previous.workerId !== workerId;
    if (!retry && !pendingOther && workerId === focusedWorkerId) {
      clearFocusSelection();
      return;
    }

    dismissFocusErrorToast();
    const intent: FocusSelection = { scope: focusScope, workerId, status: 'pending' };
    focusIntent.current = intent;
    setFocusSelection(intent);
    const current = (selection: FocusSelection) => focusIntent.current === selection
      && isDataOwnerGenerationCurrent(owner) && readLeadRoute() === leadRoute
      && workersRef.current.some(item => item.workerId === workerId);
    void switchOrcaWorkerFocus(leadSessionId, workerId, {
      isCurrent: () => current(intent),
      isDone: worker.status === 'done',
      acknowledgeDone: viewVisible ? acknowledgeDoneWorker : undefined,
      refresh: async () => {
        const result = await refresh();
        if (result?.status === 'failed') throw new Error('focus-refresh-failed');
      },
    }).then(() => {
      if (current(intent)) clearFocusSelection();
    }).catch(() => {
      if (!current(intent)) return;
      const failed = { ...intent, status: 'failed' as const };
      focusIntent.current = failed;
      setFocusSelection(failed);
      const { name } = getWorkerDisplayIdentity(worker, workersRef.current, t);
      dismissFocusErrorToast();
      const id = toast.error(t('orca.rolePill.focusSyncFailed', { name }), {
        action: { label: t('commonUi.retry'), onClick: () => {
          if (current(failed)) handleSwitchFocusRef.current(workerId);
        } },
        onClose: () => {
          if (focusErrorToastIdRef.current === id) focusErrorToastIdRef.current = null;
        },
      });
      focusErrorToastIdRef.current = id;
    });
  }, [
    acknowledgeDoneWorker, clearFocusSelection, clearSelectionHints, dismissFocusErrorToast, focusedWorkerId, focusScope,
    leadRoute, leadSessionId, owner, readLeadRoute, refresh, t, viewVisible,
  ]);
  const handleSwitchFocusRef = useRef(handleSwitchFocus);
  handleSwitchFocusRef.current = handleSwitchFocus;

  const handleArchiveWorker = useCallback(
    (workerId: string) => {
      void archiveOrcaWorker(leadSessionId, workerId, refresh);
    },
    [leadSessionId, refresh],
  );

  const handleOpenEditWorker = useCallback((workerId: string) => {
    editIntent.current?.dispose();
    const owner = getDataOwnerGeneration();
    const route = getSessionDeviceId(leadSessionId);
    let valid = true;
    const check = () => { if (getSessionDeviceId(leadSessionId) !== route) valid = false; };
    editIntent.current = {
      leadId: leadSessionId, workerId, workflows: deviceId ? orcaWorkflowsForDevice(deviceId) : orcaWorkflowsFor(leadSessionId),
      current: () => valid && isDataOwnerGenerationCurrent(owner) && route === getSessionDeviceId(leadSessionId),
      dispose: remoteProjectsStore.subscribe(check),
    };
    setEditWorkerId(workerId);
  }, [leadSessionId, deviceId]);

  useEffect(() => () => {
    editIntent.current?.dispose();
    editIntent.current = null;
  }, [leadSessionId, deviceId]);

  const handleCloseEditWorker = useCallback(() => {
    editIntent.current?.dispose();
    editIntent.current = null;
    setEditWorkerId(null);
  }, []);

  const handleUpdateWorker = useCallback(
    async (form: EditWorkerForm): Promise<boolean> => {
      const intent = editIntent.current;
      if (!editWorkerId || !intent || intent.workerId !== editWorkerId || intent.leadId !== leadSessionId || !intent.current()) {
        toast.error(t('orca.editWorker.saveFailed'));
        return false;
      }
      const payload: { role?: string; label?: string } = {};
      if (form.role !== undefined) payload.role = form.role.trim();
      if (form.label !== undefined) payload.label = form.label.trim();
      if (payload.role === undefined && payload.label === undefined) {
        handleCloseEditWorker();
        return true;
      }
      try {
        await intent.workflows.updateWorker({
          leadSessionId,
          workerId: editWorkerId,
          ...payload,
        });
        if (editIntent.current !== intent || !intent.current()) return false;
        handleCloseEditWorker();
        await refresh();
        return true;
      } catch (err) {
        const ipcError = extractIpcError(err);
        if (ipcError?.code === 'DUPLICATE_LABEL') {
          toast.error(t('orca.editWorker.duplicateLabel', { label: payload.label ?? '' }));
        } else if (ipcError?.code === 'WORKER_STATE_CHANGED') {
          toast.error(t('orca.editWorker.labelLocked'));
        } else if (deviceId && ipcError?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
          toast.error(t('newChat.collaboration.unsupportedRemoteHint'));
        } else {
          toast.error(t('orca.editWorker.saveFailed'));
        }
        return false;
      }
    },
    [deviceId, editWorkerId, handleCloseEditWorker, leadSessionId, refresh, t],
  );

  return {
    workers,
    focusedWorker,
    activeWorkerCount,
    softLimit,
    hardLimit,
    refresh,
    refreshCreationState,
    selectedWorkerRecord,
    acknowledgeDoneWorker,
    selectedWorkerId,
    focusSync,
    workerSessionId,
    createOpen,
    setCreateOpen,
    editWorker,
    handleOpenEditWorker,
    handleCloseEditWorker,
    handleUpdateWorker,
    handleCreateWorker,
    handleSwitchFocus,
    handleArchiveWorker,
  };
}
