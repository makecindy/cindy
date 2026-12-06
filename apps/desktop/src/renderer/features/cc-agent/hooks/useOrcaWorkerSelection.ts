import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useSearchParams } from 'react-router-dom';

import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { orcaWorkflowsFor, orcaWorkflowsForDevice } from '@/lib/makerTransport';
import { assertRemoteWorkerModelGroupSupported } from '../remoteCollabHandoff';
import { extractIpcError } from '@/utils/ipcError';
import {
  parseConversationSearchJump,
  type ConversationSearchJump,
} from '../../../../shared/conversationSearchJump';
import type { CreateWorkerForm } from '../CreateWorkerPopover';
import type { EditWorkerForm } from '../EditWorkerPopover';
import {
  executionDeviceErrorMessage,
  getCollaborationStartErrorMessage,
  workerAgentDeviceErrorMessage,
} from '../collaborationErrors';
import { createWorkerLabel } from '../workerLabel';
import { useWorkers } from './useWorkers';
import { clearWorkerAttention } from '../lib/workerAttentionStore';

const log = createLogger('OrcaWorkerSelection');

function parseSearchJump(state: unknown): ConversationSearchJump | null {
  if (!state || typeof state !== 'object') return null;
  return parseConversationSearchJump((state as { searchJump?: unknown }).searchJump);
}

export interface UseOrcaWorkerSelectionOptions {
  leadSessionId: string;
  deviceId?: string;
  /** Whether the worker conversation is actually visible to the user. */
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
  const [createOpen, setCreateOpen] = useState(false);
  const [editWorkerId, setEditWorkerId] = useState<string | null>(null);
  const [searchJumpPinnedWorkerSessionId, setSearchJumpPinnedWorkerSessionId] = useState<
    string | null
  >(null);
  const [focusWorkerPinnedSessionId, setFocusWorkerPinnedSessionId] = useState<string | null>(null);
  const activeFocusWorkerHintRevisionRef = useRef(0);
  const selectionIntentGenerationRef = useRef(0);
  const [clickedWorker, setClickedWorker] = useState<{
    leadSessionId: string;
    workerId: string;
    generation: number;
    urlAtClick: string | null;
  } | null>(null);
  const focusWrite = useRef<Promise<void> | null>(null);
  // Writes may resolve before their focus broadcasts arrive. Keep the latest
  // unobserved generation for each target across the whole burst of clicks.
  const unobservedWrites = useRef(new Map<string, number>());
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

  const clickedWorkerId = clickedWorker?.leadSessionId === leadSessionId &&
    clickedWorker.generation === selectionIntentGenerationRef.current ? clickedWorker.workerId : null;
  const urlWorkerSessionId = searchParams.get('worker');
  const confirmedFocus = focusedWorker?.focused ? focusedWorker.workerId : null;
  const lastObservedFocus = useRef(confirmedFocus);
  useEffect(() => {
    const changed = lastObservedFocus.current !== confirmedFocus;
    lastObservedFocus.current = confirmedFocus;
    const localGeneration = confirmedFocus ? unobservedWrites.current.get(confirmedFocus) : undefined;
    if (changed && confirmedFocus) unobservedWrites.current.delete(confirmedFocus);
    if (!clickedWorker || !clickedWorkerId) return;
    if (urlWorkerSessionId && urlWorkerSessionId !== clickedWorker.urlAtClick) {
      selectionIntentGenerationRef.current += 1;
      unobservedWrites.current.clear();
      setFocusWorkerPinnedSessionId(urlWorkerSessionId);
      setClickedWorker(null);
    } else if (changed && confirmedFocus &&
        (localGeneration === undefined || localGeneration === clickedWorker.generation)) {
      // Ignore the echo of an older local write. Once our own focus (or a newer
      // external focus) is observed, let the authoritative projection drive the pane.
      if (confirmedFocus !== clickedWorkerId) selectionIntentGenerationRef.current += 1;
      unobservedWrites.current.clear();
      setClickedWorker(null);
    }
  }, [clickedWorker, clickedWorkerId, confirmedFocus, urlWorkerSessionId]);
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
    unobservedWrites.current.clear();
    activeFocusWorkerHintRevisionRef.current = 0;
    setSearchJumpPinnedWorkerSessionId(null);
    setFocusWorkerPinnedSessionId(null);
    setPendingFocusWorkerSessionId(null);
    setEditWorkerId(null);
    return () => { selectionIntentGenerationRef.current += 1; };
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
      // refreshWorkersSnapshot 会把 superseded 请求接到当前最新请求；只有这里拿到
      // applied 才能确认目标已出现，或最新列表已明确不含目标并允许 fallback。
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
      // 目标已经由事件刷新/其它请求写入；取消该 intent 启动的旧 refresh/timeout，
      // 但保留 pin，避免旧异步稍后把已出现的目标清掉。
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
    if (clickedWorkerId) {
      const target = workers.find((worker) => worker.workerId === clickedWorkerId);
      if (target) return target;
    }
    if (focusedWorker) return focusedWorker;
    if (urlWorkerSessionId) {
      const explicitWorkerRecord = workers.find((w) => w.sessionId === urlWorkerSessionId);
      if (explicitWorkerRecord) return explicitWorkerRecord;
    }
    return workers[0] ?? null;
  }, [
    clickedWorkerId,
    effectiveSearchJumpWorkerSessionId,
    focusWorkerHintSessionId,
    focusedWorker,
    pendingFocusWorkerSessionId,
    urlWorkerSessionId,
    workers,
  ]);
  const selectedWorkerId = selectedWorkerRecord?.workerId ?? null;
  const visibleSelection = useRef<string | null>(null);
  visibleSelection.current = viewVisible ? selectedWorkerId : null;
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

  // Both broadcast and click completion can reveal the same done worker.
  // Attempt the acknowledgement once per continuous view, even if it fails.
  const doneAttempt = useRef<string | null>(null);
  const visibleDoneWorkerId = viewVisible && selectedWorkerRecord?.status === 'done'
    ? selectedWorkerRecord.workerId : null;
  useEffect(() => {
    if (doneAttempt.current !== visibleDoneWorkerId) doneAttempt.current = null;
  }, [visibleDoneWorkerId]);

  const acknowledgeDoneWorker = useCallback(
    async (workerId: string): Promise<boolean> => {
      if (doneAttempt.current === workerId || acknowledgingDoneWorkerIdsRef.current.has(workerId)) return false;
      doneAttempt.current = workerId;
      acknowledgingDoneWorkerIdsRef.current.add(workerId);
      try {
        await orcaWorkflowsFor(leadSessionId).idleWorker(leadSessionId, workerId, 'done');
        clearWorkerAttention(workerId);
        return true;
      } catch (err) {
        const errorCode = extractIpcError(err)?.code;
        if (errorCode === 'WORKER_STATE_CHANGED' || errorCode === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
          log.debug('done acknowledgement skipped after worker state changed', { workerId });
          return false;
        }
        throw err;
      } finally {
        acknowledgingDoneWorkerIdsRef.current.delete(workerId);
      }
    },
    [leadSessionId],
  );

  useEffect(() => {
    if (!visibleDoneWorkerId || clickedWorkerId === visibleDoneWorkerId) return;
    void acknowledgeDoneWorker(visibleDoneWorkerId)
      .then((acknowledged) => {
        if (acknowledged) return refresh();
        return undefined;
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(msg);
      });
  }, [acknowledgeDoneWorker, clickedWorkerId, refresh, visibleDoneWorkerId]);

  const handleCreateWorker = useCallback(
    async (form: CreateWorkerForm) => {
      const existingLabels = workers
        .map((w) => w.label)
        .filter((label): label is string => label !== null);
      const allocatedLabels = [...existingLabels];
      for (let attempt = 0; attempt < 1000; attempt += 1) {
        const label = createWorkerLabel(form.role, allocatedLabels);
        try {
          if (deviceId && form.modelGroup) await assertRemoteWorkerModelGroupSupported(deviceId);
          const workflows = deviceId ? orcaWorkflowsForDevice(deviceId) : orcaWorkflowsFor(leadSessionId);
          await workflows.createWorker({
            leadSessionId,
            role: form.role,
            ...(form.botId ? { botId: form.botId } : {}),
            agent: form.agent,
            model: form.model,
            ...(form.modelGroup ? { modelGroup: form.modelGroup } : {}),
            effort: form.effort,
            fast: form.fast,
            // null(未显式选来源)不传字段:IPC 侧只认非空 string 为显式来源。
            providerId: form.providerId ?? undefined,
            workerPermissionMode: form.workerPermissionMode,
            ...(form.executionDeviceId
              ? {
                  executionDeviceId: form.executionDeviceId,
                }
              : {}),
            ...(form.workingDir !== undefined ? {workingDir: form.workingDir} : {}),
            ...(form.worktree ? {worktree: form.worktree} : {}),
            ...(form.projectPath ? {projectPath: form.projectPath} : {}),
            // Worker 的 Agent 所在电脑(远程供应商)；面板只在任务所在电脑支持时才带。
            ...(form.agentDeviceId !== undefined ? { agentDeviceId: form.agentDeviceId } : {}),
            label,
            initialTask: form.initialTask || undefined,
          });
          setCreateOpen(false);
          await refresh();
          return;
        } catch (err) {
          if (err instanceof Error && err.message.includes('DUPLICATE_LABEL')) {
            // archived worker 不在可见列表，但 label 在 team 生命周期内永久占用。
            allocatedLabels.push(label);
            continue;
          }
          toast.error(
            (form.executionDeviceId &&
              executionDeviceErrorMessage(err, t, form.executionDeviceName, Boolean(form.workingDir)))
              || (form.agentDeviceId && workerAgentDeviceErrorMessage(err, t))
              || getCollaborationStartErrorMessage(err, t, { remoteDevice: Boolean(deviceId) }),
          );
          return;
        }
      }
      toast.error(
        getCollaborationStartErrorMessage(
          new Error('[DUPLICATE_LABEL] no unique worker label available'),
          t,
          { remoteDevice: Boolean(deviceId) },
        ),
      );
    },
    [deviceId, leadSessionId, refresh, t, workers],
  );

  const handleSwitchFocus = useCallback(
    (workerId: string) => {
      clearSelectionHints();
      const generation = selectionIntentGenerationRef.current;
      const isCurrent = () => selectionIntentGenerationRef.current === generation;
      setClickedWorker({
        leadSessionId, workerId, generation,
        urlAtClick: urlWorkerSessionId,
      });

      // Serialize writes but drop intermediate clicks that haven't left this window.
      const persist = async () => {
        if (!isCurrent()) return;
        unobservedWrites.current.set(workerId, generation);
        try {
          await orcaWorkflowsFor(leadSessionId).switchFocus({ leadSessionId, workerIdOrLabel: workerId });
        } catch (error) {
          if (unobservedWrites.current.get(workerId) === generation) unobservedWrites.current.delete(workerId);
          throw error;
        }
      };
      const previous = focusWrite.current;
      const write = previous ? previous.then(persist, persist) : persist();
      focusWrite.current = write;
      void (async () => {
        try {
          await write;
          if (!isCurrent()) return;
          const target = workersRef.current.find((w) => w.workerId === workerId);
          const done = target?.status === 'done';
          try {
            if (done && visibleSelection.current === workerId) await acknowledgeDoneWorker(workerId);
            if (!done) clearWorkerAttention(workerId);
          } catch (err: unknown) {
            if (isCurrent()) toast.error(err instanceof Error ? err.message : String(err));
          }
          // The worker-changed broadcast can publish the confirmed focus before
          // the invoke returns. Only reconcile if we still need fresh state.
          if (isCurrent() && (done || !target?.focused)) await refresh();
        } catch (err: unknown) {
          if (isCurrent()) toast.error(err instanceof Error ? err.message : String(err));
        } finally {
          if (focusWrite.current === write) focusWrite.current = null;
          if (isCurrent()) {
            unobservedWrites.current.clear();
            setClickedWorker(null);
          }
        }
      })();
    },
    [acknowledgeDoneWorker, clearSelectionHints, leadSessionId, refresh, urlWorkerSessionId],
  );

  const handleArchiveWorker = useCallback(
    (workerId: string) => {
      void orcaWorkflowsFor(leadSessionId)
        .archiveWorker(leadSessionId, workerId)
        .then(() => refresh())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(msg);
        });
    },
    [leadSessionId, refresh],
  );

  const handleOpenEditWorker = useCallback((workerId: string) => {
    setEditWorkerId(workerId);
  }, []);

  const handleCloseEditWorker = useCallback(() => {
    setEditWorkerId(null);
  }, []);

  const handleUpdateWorker = useCallback(
    async (form: EditWorkerForm): Promise<boolean> => {
      if (!editWorkerId) return false;
      // 只发用户实际改过的字段：全量提交会把期间 Lead 经 update_worker 改过的
      // role / label 静默回滚（服务端串行锁拦不住请求自带的旧值）。
      const payload: { role?: string; label?: string } = {};
      if (form.role !== undefined) payload.role = form.role.trim();
      if (form.label !== undefined) payload.label = form.label.trim();
      if (payload.role === undefined && payload.label === undefined) {
        setEditWorkerId(null);
        return true;
      }
      try {
        await orcaWorkflowsFor(leadSessionId).updateWorker({
          leadSessionId,
          workerId: editWorkerId,
          ...payload,
        });
        setEditWorkerId(null);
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
    [deviceId, editWorkerId, leadSessionId, refresh, t],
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
    selectedWorkerId,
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
