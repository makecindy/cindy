import { useInRouterContext, useNavigate } from 'react-router-dom';
import { isSharedTaskPeer } from '@cindy/device-link';
import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft, type ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Bot, LoaderCircle, RefreshCw } from 'lucide-react';
import type {
  SubagentProvider,
  SubagentRun,
  SubagentRunDetail,
  SubagentRunDetailResponse,
  SubagentRunsListResponse,
  SubagentTranscriptEntry,
  SubagentTranscriptPageResponse,
} from '@cindy/maker-shared/subagent-workspace';

import { getDataOwnerGeneration, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isRemoteControlUpdateRequired, reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import type { TabKindHostContext } from '../../types';
import type { SubagentsState } from './index';
import { DetailView, type SubagentControlIntent } from './DetailView';
import { RunList } from './RunList';
import { CenteredState } from './SubagentChrome';
import { runMatchesSelection } from './subagentFormat';
import {
  isCurrentSubagentReadOwner,
  isCurrentSubagentRunsChange,
  subagentReadScopeKey,
} from './subagentChangeFence';

type LoadState = 'idle' | 'loading' | 'ready' | 'unsupported' | 'error';

type RunListBoundary = Pick<SubagentRun, 'startedAt' | 'id'>;

function newRunListReads() {
  return {
    revision: 0,
    cursor: null as string | null,
    appending: false,
    hasAppended: false,
    hasFirstPage: false,
    prefixBoundary: null as RunListBoundary | null,
    refresh: null as Promise<void> | null,
    refreshQueued: false,
  };
}

function isOlderThanRunListBoundary(run: SubagentRun, boundary: RunListBoundary) {
  return run.startedAt < boundary.startedAt || (run.startedAt === boundary.startedAt && run.id < boundary.id);
}

function reconcileRunListPrefix(current: SubagentRun[], prefix: SubagentRun[], boundary: RunListBoundary) {
  const refreshedIds = new Set(prefix.map((run) => run.id));
  return [...prefix, ...current.filter((run) => !refreshedIds.has(run.id) && isOlderThanRunListBoundary(run, boundary))];
}

const REMOTE_POLL_INTERVAL_MS = 1_000;

const LOCAL_UNFINISHED_POLL_INTERVAL_MS = 4_000;

const TRANSCRIPT_PAGE_SIZE = 200;
const MAX_TRANSCRIPT_PAGES = 100;

interface SubagentsBodyProps {
  state: SubagentsState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
}

export function SubagentsBody(props: SubagentsBodyProps) {
  const owner = getDataOwnerGeneration();
  const scopeKey = subagentReadScopeKey(
    owner,
    props.ctx.sessionId,
    props.ctx.deviceLinkDeviceId,
    props.ctx.remoteHostId,
  );
  const canNavigate = useInRouterContext();
  return canNavigate
    ? <NavigableSubagentsBody key={scopeKey} {...props} />
    : <ScopedSubagentsBody key={scopeKey} {...props} />;
}

function NavigableSubagentsBody(props: SubagentsBodyProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { sessionId, deviceLinkDeviceId } = props.ctx;
  const diagnose = useCallback((source: ErrorDiagnosisSource) => {
    const state = prefillErrorDiagnosisDraft(
      buildErrorDiagnosisPrompt(
        t,
        buildSessionDeepLink(sessionId, { deviceId: deviceLinkDeviceId }),
        source,
      ),
      { deviceId: deviceLinkDeviceId ?? null },
    );
    navigate('/cc-agent/new', { state });
  }, [t, navigate, sessionId, deviceLinkDeviceId]);
  return <ScopedSubagentsBody {...props}
    onDiagnose={deviceLinkDeviceId !== undefined && !isSharedTaskPeer(deviceLinkDeviceId) ? diagnose : undefined} />;
}

function ScopedSubagentsBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
  onDiagnose,
}: SubagentsBodyProps & { onDiagnose?: (source: ErrorDiagnosisSource) => void }) {
  const { t } = useTranslation();
  const visible = active && shellVisible;
  const [loadState, setLoadState] = useState<LoadState>('idle');
  const [runs, setRuns] = useState<SubagentRun[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [detail, setDetail] = useState<SubagentRunDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailRefreshVersion, setDetailRefreshVersion] = useState(0);
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<SubagentTranscriptEntry[]>([]);
  const [transcriptCursor, setTranscriptCursor] = useState<string | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptForRunId, setTranscriptForRunId] = useState<string | null>(null);
  const [transcriptRefreshVersion, setTranscriptRefreshVersion] = useState(0);
  const transcriptTargetRef = useRef<string | null>(null);
  const transcriptRevisionRef = useRef<string | undefined>(undefined);
  const transcriptTailRef = useRef<string | null>(null);
  const transcriptSyncedVersionRef = useRef<number>(-1);
  const detailReadsInFlightRef = useRef(0);
  const transcriptReadsInFlightRef = useRef(0);
  const listReadsRef = useRef(newRunListReads());
  const selectedProviderHint = state.selectedProvider ?? null;
  const selectedRunAlias = state.selectedRunId ?? null;
  const remoteDevice = ctx.deviceLinkDeviceId !== null;
  const selectedProvider: SubagentProvider | null = selectedRunAlias ? selectedProviderHint ?? 'pi' : null;
  const selectedDetail = detail && runMatchesSelection(detail, selectedProvider, selectedRunAlias)
    ? detail
    : null;

  const invalidateRunList = useCallback(() => {
    const reads = listReadsRef.current;
    reads.revision += 1;
    reads.cursor = null;
    reads.appending = false;
    reads.hasAppended = false;
    reads.hasFirstPage = false;
    reads.prefixBoundary = null;
    setNextCursor(null);
    setLoadingMore(false);
  }, []);

  const loadRuns = useCallback(
    async (cursor?: string) => {
      const append = Boolean(cursor);
      const reads = listReadsRef.current;
      const revision = reads.revision;
      const requestOwner = getDataOwnerGeneration();
      const isCurrent = () => listReadsRef.current === reads
        && reads.revision === revision && isCurrentSubagentReadOwner(requestOwner);
      const publishCursor = (next: string | null) => {
        reads.cursor = next;
        setNextCursor(next);
      };
      if (append) {
        if (reads.appending || cursor !== reads.cursor) return;
        reads.appending = true;
        setLoadingMore(true);
      } else {
        setLoadState((current) => (current === 'ready' ? current : 'loading'));
      }
      try {
        const input = { sessionId: ctx.sessionId, ...(cursor ? { cursor } : {}) };
        const response = remoteDevice
          ? await window.electronAPI.deviceLink.invoke(
              ctx.deviceLinkDeviceId!,
              'local-db:subagent-runs:list',
              [input],
            ) as SubagentRunsListResponse
          : await window.electronAPI.localDb.subagentRuns.list(input);
        if (!isCurrent()) return;
        if (!response.supported) {
          invalidateRunList();
          setRuns([]);
          setLoadState('unsupported');
          return;
        }
        const visibleRuns = response.runs;
        const next = response.nextCursor ?? null;
        if (append) {
          reads.hasAppended = true;
          const boundary = reads.prefixBoundary;
          setRuns((current) => {
            const ids = new Set(current.map((run) => run.id));
            return [...current, ...visibleRuns.filter((run) => !ids.has(run.id)
              && (!boundary || isOlderThanRunListBoundary(run, boundary)))];
          });
          publishCursor(next);
          return;
        }
        const boundary = next ? visibleRuns.at(-1) : undefined;
        const keepTail = boundary && (reads.appending || reads.hasAppended);
        if (!keepTail) {
          if (reads.appending) invalidateRunList();
          reads.hasAppended = false;
          publishCursor(next);
        }
        reads.hasFirstPage = true;
        reads.prefixBoundary = boundary ?? null;
        setRuns((current) => {
          return keepTail ? reconcileRunListPrefix(current, visibleRuns, boundary) : visibleRuns;
        });
        setLoadState('ready');
      } catch {
        if (isCurrent() && !append && !reads.hasFirstPage && !reads.refreshQueued) setLoadState('error');
      } finally {
        if (isCurrent() && append) {
          reads.appending = false;
          setLoadingMore(false);
        }
      }
    },
    [ctx.deviceLinkDeviceId, ctx.sessionId, invalidateRunList, remoteDevice],
  );

  const refreshRuns = useCallback(() => {
    const reads = listReadsRef.current;
    if (reads.refresh) {
      reads.refreshQueued = true;
      return reads.refresh;
    }
    const owner = getDataOwnerGeneration();
    const isCurrent = () => listReadsRef.current === reads && isCurrentSubagentReadOwner(owner);
    reads.refresh = Promise.resolve().then(async () => {
      try {
        while (isCurrent()) {
          reads.refreshQueued = false;
          await loadRuns();
          if (!reads.refreshQueued) break;
        }
      } finally {
        reads.refresh = null;
      }
    });
    return reads.refresh;
  }, [loadRuns]);

  useEffect(() => {
    if (!visible) return;
    return () => { listReadsRef.current = newRunListReads(); };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    if (remoteDevice) {
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const armNextRound = (): void => {
        if (cancelled) return;
        timer = setTimeout(() => void runRound(), REMOTE_POLL_INTERVAL_MS);
      };
      const runRound = async (): Promise<void> => {
        if (cancelled) return;
        if (detailReadsInFlightRef.current > 0 || transcriptReadsInFlightRef.current > 0) {
          armNextRound();
          return;
        }
        try {
          invalidateRunList();
          await refreshRuns();
        } finally {
          if (!cancelled) {
            setDetailRefreshVersion((version) => version + 1);
            setTranscriptRefreshVersion((version) => version + 1);
            armNextRound();
          }
        }
      };
      void runRound();
      return () => {
        cancelled = true;
        if (timer) clearTimeout(timer);
      };
    }
    void refreshRuns();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const queueRefresh = (invalidate: boolean) => {
      if (invalidate) invalidateRunList();
      const owner = getDataOwnerGeneration();
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (!isCurrentSubagentReadOwner(owner)) return;
        void refreshRuns();
        setDetailRefreshVersion((version) => version + 1);
        setTranscriptRefreshVersion((version) => version + 1);
      }, 50);
    };
    const unsubscribeRuns = window.electronAPI.localDb.subagentRuns.onChanged((payload, ownerStamp) => {
      if (isCurrentSubagentRunsChange(payload, ownerStamp, ctx.sessionId)) {
        queueRefresh(payload.runId === null || payload.created);
      }
    });
    const unsubscribeDeleted = window.electronAPI.localDb.messages.onDeleted((payload, ownerStamp) => {
      if (payload.sessionId === ctx.sessionId && isDataOwnerPushCurrent(ownerStamp)) queueRefresh(true);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribeRuns();
      unsubscribeDeleted();
    };
  }, [ctx.sessionId, invalidateRunList, refreshRuns, remoteDevice, visible]);

  const hasUnfinishedLocalRun = useMemo(
    () => !remoteDevice && runs.some((run) => (
      run.status !== 'completed' && run.status !== 'failed' && run.status !== 'stopped'
    )),
    [remoteDevice, runs],
  );

  useEffect(() => {
    if (!visible || !hasUnfinishedLocalRun) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const armNextRound = (): void => {
      if (cancelled) return;
      timer = setTimeout(() => void runRound(), LOCAL_UNFINISHED_POLL_INTERVAL_MS);
    };
    const runRound = async (): Promise<void> => {
      if (cancelled) return;
      try {
        await refreshRuns();
      } finally {
        if (!cancelled) {
          setDetailRefreshVersion((version) => version + 1);
          setTranscriptRefreshVersion((version) => version + 1);
          armNextRound();
        }
      }
    };
    armNextRound();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [hasUnfinishedLocalRun, refreshRuns, visible]);

  useEffect(() => {
    if (
      !visible
      || !selectedRunAlias
      || !selectedProvider
      || loadState === 'unsupported'
    ) {
      setDetail(null);
      setDetailLoading(false);
      return;
    }
    let disposed = false;
    const requestOwner = getDataOwnerGeneration();
    setDetailLoading(true);
    detailReadsInFlightRef.current += 1;
    const input = {
      sessionId: ctx.sessionId,
      provider: selectedProvider,
      runIdOrAlias: selectedRunAlias,
    };
    const request = remoteDevice
      ? window.electronAPI.deviceLink.invoke(
          ctx.deviceLinkDeviceId!,
          'local-db:subagent-runs:detail',
          [input],
        ) as Promise<SubagentRunDetailResponse>
      : window.electronAPI.localDb.subagentRuns.detail(input);
    void request.then((response) => {
        if (disposed || !isCurrentSubagentReadOwner(requestOwner)) return;
        setDetail(response.supported ? response.run : null);
        if (
          response.run
          && (response.run.id !== selectedRunAlias || response.run.provider !== selectedProviderHint)
        ) {
          ctx.patchState({
            selectedRunId: response.run.id,
            selectedProvider: response.run.provider,
          });
        }
      })
      .catch(() => {
        if (!disposed && isCurrentSubagentReadOwner(requestOwner)) setDetail(null);
      })
      .finally(() => {
        detailReadsInFlightRef.current = Math.max(0, detailReadsInFlightRef.current - 1);
        if (!disposed && isCurrentSubagentReadOwner(requestOwner)) setDetailLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [
    ctx,
    detailRefreshVersion,
    loadState,
    selectedProvider,
    selectedProviderHint,
    selectedRunAlias,
    remoteDevice,
    visible,
  ]);

  const fetchTranscriptPage = useCallback(
    async (run: SubagentRunDetail, cursor?: string): Promise<SubagentTranscriptPageResponse> => {
      const input = {
        sessionId: ctx.sessionId,
        provider: run.provider,
        runIdOrAlias: run.id,
        limit: TRANSCRIPT_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      };
      return remoteDevice
        ? await window.electronAPI.deviceLink.invoke(
            ctx.deviceLinkDeviceId!,
            'local-db:subagent-runs:transcript',
            [input],
          ) as SubagentTranscriptPageResponse
        : await window.electronAPI.localDb.subagentRuns.transcript(input);
    },
    [ctx.deviceLinkDeviceId, ctx.sessionId, remoteDevice],
  );

  const loadTranscript = useCallback(
    async (run: SubagentRunDetail, fromCursor?: string) => {
      const requestOwner = getDataOwnerGeneration();
      const targetRunId = run.id;
      const append = fromCursor !== undefined;
      transcriptTargetRef.current = targetRunId;
      transcriptRevisionRef.current = run.transcriptRevision;
      setTranscriptLoading(true);
      transcriptReadsInFlightRef.current += 1;
      try {
        let cursor = fromCursor;
        let tail: string | null = append ? fromCursor ?? null : null;
        const collected: SubagentTranscriptEntry[] = [];
        for (let page = 0; page < MAX_TRANSCRIPT_PAGES; page += 1) {
          const response = await fetchTranscriptPage(run, cursor);
          if (
            !isCurrentSubagentReadOwner(requestOwner)
            || transcriptTargetRef.current !== targetRunId
            || transcriptRevisionRef.current !== run.transcriptRevision
          ) return;
          if (!response.supported) {
            if (!append) {
              setTranscript([]);
              setTranscriptCursor(null);
              transcriptTailRef.current = null;
            }
            return;
          }
          collected.push(...response.entries);
          tail = response.tailCursor ?? response.nextCursor ?? tail;
          cursor = response.nextCursor;
          if (!cursor) break;
        }
        transcriptTailRef.current = tail;
        setTranscriptCursor(cursor ?? null);
        setTranscript((current) => {
          if (run.provider === 'acp' || run.provider === 'codex') {
            const byId = new Map((append ? current : []).map(entry => [entry.id, entry]));
            for (const entry of collected) byId.set(entry.id, entry);
            return Array.from(byId.values()).sort((a, b) => a.sequence - b.sequence);
          }
          if (!append) return collected;
          if (collected.length === 0) return current;
          const seen = new Set(current.map((entry) => entry.id));
          const added = collected.filter((entry) => !seen.has(entry.id));
          return added.length > 0 ? [...current, ...added] : current;
        });
      } catch {
        if (
          !isCurrentSubagentReadOwner(requestOwner)
          || transcriptTargetRef.current !== targetRunId
          || transcriptRevisionRef.current !== run.transcriptRevision
        ) return;
        transcriptRevisionRef.current = undefined;
        transcriptTailRef.current = null;
        if (!append) {
          setTranscript([]);
          setTranscriptCursor(null);
        }
      } finally {
        transcriptReadsInFlightRef.current = Math.max(0, transcriptReadsInFlightRef.current - 1);
        if (
          isCurrentSubagentReadOwner(requestOwner)
          && transcriptTargetRef.current === targetRunId
          && (transcriptRevisionRef.current === run.transcriptRevision || transcriptReadsInFlightRef.current === 0)
        ) setTranscriptLoading(false);
      }
    },
    [fetchTranscriptPage],
  );

  useEffect(() => {
    if (!visible || !detail?.capabilities.viewFullTranscript) {
      transcriptTargetRef.current = null;
      transcriptTailRef.current = null;
      setTranscript([]);
      setTranscriptCursor(null);
      setTranscriptForRunId(null);
      setTranscriptLoading(false);
      return;
    }
    if (transcriptForRunId !== detail.id) {
      transcriptTailRef.current = null;
      transcriptSyncedVersionRef.current = transcriptRefreshVersion;
      setTranscript([]);
      setTranscriptCursor(null);
      setTranscriptForRunId(detail.id);
      void loadTranscript(detail);
      return;
    }
    if (detail.transcriptRevision !== undefined) {
      if (transcriptRevisionRef.current !== detail.transcriptRevision) void loadTranscript(detail);
      return;
    }
    if (transcriptSyncedVersionRef.current === transcriptRefreshVersion) return;
    transcriptSyncedVersionRef.current = transcriptRefreshVersion;
    void loadTranscript(detail, transcriptTailRef.current ?? undefined);
  }, [detail, loadTranscript, transcriptForRunId, transcriptRefreshVersion, visible]);

  const openRun = useCallback(
    (run: SubagentRun) => ctx.patchState({
      selectedRunId: run.id,
      selectedProvider: run.provider,
    }),
    [ctx],
  );
  const back = useCallback(
    () => ctx.patchState({ selectedRunId: null, selectedProvider: null }),
    [ctx],
  );
  const controlRun = useCallback(
    async (
      run: SubagentRunDetail,
      action: SubagentControlIntent,
      message: string,
      childId?: string,
    ): Promise<'ok' | 'upgrade' | 'failed'> => {
      const api = window.electronAPI?.maker;
      const allowed = action === 'resume'
        ? run.capabilities.resume && run.status !== 'running'
        : run.capabilities.steer && run.status === 'running';
      if (run.provider !== 'pi' || !allowed || !api?.controlPiSubagent) return 'failed';
      const taskId = run.parentToolUseId ?? run.logicalAgentId;
      const input = {
        sessionId: ctx.sessionId,
        taskId,
        action,
        message,
        ...(childId ? { childId } : {}),
      };
      try {
        const result = remoteDevice
          ? await window.electronAPI.deviceLink.invoke(
              ctx.deviceLinkDeviceId!,
              'maker:pi-subagent:control',
              [input],
            ) as { ok: boolean; controlled: number }
          : await api.controlPiSubagent(input);
        if (result.ok) {
          setTranscriptForRunId(null);
          setDetailRefreshVersion((version) => version + 1);
        }
        return result.ok ? 'ok' : 'failed';
      } catch (error) {
        return remoteDevice && isRemoteControlUpdateRequired(error) ? 'upgrade' : 'failed';
      }
    },
    [ctx.deviceLinkDeviceId, ctx.sessionId, remoteDevice],
  );

  const stopRun = useCallback(
    (run: SubagentRunDetail, childId?: string) => {
      const api = window.electronAPI?.maker;
      if (!run.capabilities.stop || run.status !== 'running' || !api?.stopAgentTask) return;
      const controlTaskId = run.provider === 'pi'
        ? run.parentToolUseId ?? run.logicalAgentId
        : run.logicalAgentId;
      setStoppingRunId(run.id);
      const request = remoteDevice
        ? run.provider === 'pi'
          ? window.electronAPI.deviceLink.invoke(
              ctx.deviceLinkDeviceId!,
              'maker:pi-subagent:control',
              [{
                sessionId: ctx.sessionId,
                taskId: controlTaskId,
                action: 'stop',
                ...(childId ? { childId } : {}),
              }],
            )
          : Promise.reject(new Error('Remote stop is only supported for PI Subagents'))
        : childId && run.provider === 'pi' && api.controlPiSubagent
          ? api.controlPiSubagent({
              sessionId: ctx.sessionId,
              taskId: controlTaskId,
              action: 'stop',
              childId,
            })
          : api.stopAgentTask(ctx.sessionId, controlTaskId);
      void request
        .catch((error: unknown) => {
          if (remoteDevice) reportBackgroundTaskStopFailure(error, t);
        })
        .finally(() => setStoppingRunId((current) => (current === run.id ? null : current)));
    },
    [ctx.deviceLinkDeviceId, ctx.sessionId, remoteDevice, t],
  );

  const loadMoreTranscript = useCallback(() => {
    if (selectedDetail && transcriptCursor) void loadTranscript(selectedDetail, transcriptCursor);
  }, [loadTranscript, selectedDetail, transcriptCursor]);

  const detailKey = useMemo(
    () => `${selectedDetail?.provider ?? selectedProvider ?? 'unknown'}:${selectedDetail?.id ?? selectedRunAlias}`,
    [selectedDetail, selectedProvider, selectedRunAlias],
  );

  if (loadState === 'idle' || loadState === 'loading') {
    return (
      <CenteredState icon={LoaderCircle} spinning label={t('rightSidebar.subagents.loading')} />
    );
  }
  if (loadState === 'unsupported') {
    return (
      <CenteredState
        icon={Bot}
        label={t('rightSidebar.subagents.unavailable')}
        detail={t('rightSidebar.subagents.unavailableDetail')}
      />
    );
  }
  if (selectedRunAlias) {
    return (
      <DetailView
        key={detailKey}
        detail={selectedDetail}
        loading={detailLoading}
        workdir={ctx.workdir}
        allowPrivilegedLinks={ctx.deviceLinkDeviceId === null && !ctx.remoteHostId}
        stopping={selectedDetail !== null && stoppingRunId === selectedDetail.id}
        transcript={transcript}
        transcriptLoading={transcriptLoading}
        transcriptCursor={transcriptCursor}
        onLoadMoreTranscript={loadMoreTranscript}
        onBack={back}
        onStop={stopRun}
        onControl={controlRun}
        onDiagnose={onDiagnose}
      />
    );
  }
  if (loadState === 'error') {
    return (
      <CenteredState
        icon={AlertCircle}
        label={t('rightSidebar.subagents.loadFailed')}
        action={
          <Button
            variant="secondary"
            size="md"
            compact
            type="button"
            onClick={() => void refreshRuns()}
            className="mt-3"
          >
            <RefreshCw size={13} aria-hidden="true" />
            {t('rightSidebar.subagents.retry')}
          </Button>
        }
      />
    );
  }
  if (runs.length === 0) {
    return (
      <CenteredState
        icon={Bot}
        label={t('rightSidebar.subagents.empty')}
        detail={t('rightSidebar.subagents.emptyDetail')}
      />
    );
  }

  return (
    <RunList
      runs={runs}
      nextCursor={nextCursor}
      loadingMore={loadingMore}
      onOpen={openRun}
      onLoadMore={() => {
        if (nextCursor) void loadRuns(nextCursor);
      }}
    />
  );
}
