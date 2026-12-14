import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { MemoryRouter } from 'react-router-dom';

import type { Session } from '@/lib/ccAgent.types';
import { sessionsStore } from '@/lib/sessionsStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { OrcaWorkerPanel } from '@/features/cc-agent/OrcaWorkerPanel';
import {
  leadModelDefaultFromSession,
  type WorkerLeadModelDefault,
} from '@/state/workerCreationPrefs';
import { useOrcaWorkerAttentionByLeadIds } from '@/features/cc-agent/hooks/useOrcaWorkerAttentionWatcher';
import { useStopOrcaCollabWithoutNavigation } from '@/features/cc-agent/hooks/useStopOrcaCollab';
import {
  revalidateActiveWorkerSettings,
  revalidateActiveWorkersProjection,
  useWorkerProjectionOwner,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { useDocumentVisible, useWindowVisible } from '@/hooks/useWindowVisible';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { createLogger } from '@/lib/logger';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { get as getLocalSession } from '@/lib/sessionService';
import { getSessionOnDevice } from '@/lib/makerTransport';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { withOrcaTabLifecycle } from '@/features/cc-agent/lib/orcaWorkersRevealRetry';
import { closeTab } from '../../store';
import { mergeSidebarWindowBack } from '../../lib/mergeSidebarWindowBack';
import { SidebarHostSessionProvider } from '../../lib/sidebarHostSession';
import type { TabKindBodyProps } from '../../types';
import {
  clearOrcaWorkersSelectionIntent,
  consumeOrcaWorkersFocusHint,
  consumeOrcaWorkersSearchJump,
  writeOrcaWorkersFocusIntent,
  type OrcaWorkersState,
} from './actions';
import { getOrcaWorkersCloseDecision } from './closeDecision';

const log = createLogger('OrcaWorkersPlugin');

interface LeadSessionScalarSlice {
  isLoading: boolean;
  hasLeadSession: boolean;
  orcaRole: Session['orcaRole'];
  leadTaskTitle: string | undefined;
  leadBotId: string | null;
  agentDeviceId: string | null | undefined;
  leadPermissionMode: string | null;
  hasLeadModel: boolean;
  leadModelAgent: WorkerLeadModelDefault['agent'];
  leadModelName: string;
  leadModelEffort: string;
  leadModelFast: boolean | 'ultrafast';
  leadModelProviderId: string | null;
  leadModelGroup: string | null;
}

function sameLeadSessionScalarSlice(
  a: LeadSessionScalarSlice,
  b: LeadSessionScalarSlice,
): boolean {
  return (
    a.isLoading === b.isLoading &&
    a.hasLeadSession === b.hasLeadSession &&
    a.orcaRole === b.orcaRole &&
    a.leadTaskTitle === b.leadTaskTitle &&
    a.leadBotId === b.leadBotId &&
    a.agentDeviceId === b.agentDeviceId &&
    a.leadPermissionMode === b.leadPermissionMode &&
    a.hasLeadModel === b.hasLeadModel &&
    a.leadModelAgent === b.leadModelAgent &&
    a.leadModelName === b.leadModelName &&
    a.leadModelEffort === b.leadModelEffort &&
    a.leadModelFast === b.leadModelFast &&
    a.leadModelProviderId === b.leadModelProviderId &&
    a.leadModelGroup === b.leadModelGroup
  );
}

function useLeadSessionScalarSlice(sessionId: string): LeadSessionScalarSlice {
  const cachedRef = useRef<LeadSessionScalarSlice | null>(null);
  const loadSettledRef = useRef<boolean>(sessionsStore.getByFilter('active') !== null);

  const subscribe = useCallback((onStoreChange: () => void) => {
    let revision = 0;
    const settleLoad = (current: number) => {
      if (current !== revision) return;
      if (!loadSettledRef.current) {
        loadSettledRef.current = true;
        onStoreChange();
      }
    };
    const startLoad = () => {
      const current = ++revision;
      void sessionsStore.ensureByFilter('active').then(
        () => settleLoad(current),
        () => settleLoad(current),
      );
    };

    const unsubLocal = sessionsStore.subscribe((change) => {
      if (change === 'reset') {
        loadSettledRef.current = false;
        onStoreChange();
        startLoad();
        return;
      }
      if (sessionsStore.getByFilter('active') !== null) {
        loadSettledRef.current = true;
      }
      onStoreChange();
    });
    const unsubRemote = remoteProjectsStore.subscribe(onStoreChange);

    if (sessionsStore.getByFilter('active') !== null) {
      if (!loadSettledRef.current) {
        loadSettledRef.current = true;
        onStoreChange();
      }
    } else {
      if (loadSettledRef.current) {
        loadSettledRef.current = false;
        onStoreChange();
      }
      startLoad();
    }

    return () => {
      revision += 1;
      unsubLocal();
      unsubRemote();
    };
  }, []);

  const getSnapshot = useCallback((): LeadSessionScalarSlice => {
    const localList = sessionsStore.getByFilter('active');
    const isLoading = localList === null && !loadSettledRef.current;
    const leadSession =
      localList?.find((candidate) => candidate.id === sessionId) ??
      remoteProjectsStore
        .getVisibleMergedRemoteSessions()
        .find((candidate) => candidate.id === sessionId) ??
      null;
    const rawLeadModel = leadModelDefaultFromSession(leadSession);
    const next: LeadSessionScalarSlice = {
      isLoading,
      hasLeadSession: leadSession !== null,
      orcaRole: leadSession?.orcaRole ?? null,
      leadTaskTitle: leadSession?.title,
      leadBotId: leadSession?.companion?.id ?? null,
      agentDeviceId: leadSession ? (leadSession.agentDeviceId ?? null) : undefined,
      leadPermissionMode: leadSession?.permissionMode ?? null,
      hasLeadModel: rawLeadModel !== null,
      leadModelAgent: rawLeadModel?.agent ?? 'claude-code',
      leadModelName: rawLeadModel?.model ?? '',
      leadModelEffort: rawLeadModel?.effort ?? '',
      leadModelFast: rawLeadModel?.fast ?? false,
      leadModelProviderId: rawLeadModel?.providerId ?? null,
      leadModelGroup: rawLeadModel?.modelGroup ?? null,
    };
    if (cachedRef.current && sameLeadSessionScalarSlice(cachedRef.current, next)) {
      return cachedRef.current;
    }
    cachedRef.current = next;
    return next;
  }, [sessionId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function RoutedOrcaWorkerPanel(
  props: React.ComponentProps<typeof OrcaWorkerPanel>,
) {
  return <OrcaWorkerPanel {...props} />;
}

export function OrcaWorkersTabBody({
  state,
  ctx,
  active,
  shellVisible = true,
}: {
  state: OrcaWorkersState;
  ctx: TabKindBodyProps<OrcaWorkersState>['ctx'];
  active?: boolean;
  shellVisible?: boolean;
}) {
  useWorkerProjectionOwner(ctx.sessionId);
  const windowVisible = useWindowVisible(Boolean(active && shellVisible));
  const documentVisible = useDocumentVisible(Boolean(active && shellVisible));
  const viewVisible = Boolean(active && shellVisible && windowVisible);
  const chatRealtime = Boolean(active && shellVisible && documentVisible);
  const detachedLeadSessionIds = useMemo(
    () => (isSidebarWindow() ? [ctx.sessionId] : []),
    [ctx.sessionId],
  );
  useOrcaWorkerAttentionByLeadIds(
    detachedLeadSessionIds,
    viewVisible ? ctx.sessionId : undefined,
  );
  const {
    isLoading,
    hasLeadSession,
    orcaRole,
    leadTaskTitle,
    leadBotId,
    agentDeviceId,
    leadPermissionMode,
    hasLeadModel,
    leadModelAgent,
    leadModelName,
    leadModelEffort,
    leadModelFast,
    leadModelProviderId,
    leadModelGroup,
  } = useLeadSessionScalarSlice(ctx.sessionId);
  const closeDecision = getOrcaWorkersCloseDecision({
    isLoading,
    leadSession: hasLeadSession ? { orcaRole } : null,
  });
  const { sessionId, tabId, deviceLinkDeviceId } = ctx;
  useEffect(() => {
    if (!active || !shellVisible || isLoading || closeDecision === 'stop-team' || deviceLinkDeviceId === undefined) return;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    void withOrcaTabLifecycle(sessionId, 'reconcile', async () => {
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      const current = await (deviceLinkDeviceId
        ? getSessionOnDevice(sessionId, deviceLinkDeviceId)
        : getLocalSession(sessionId));
      if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
      if (current.id === sessionId && current.orcaRole === null) {
        await closeTab(sessionId, tabId, { skipBeforeClose: true });
      }
    }).catch(err => log.warn('reconcile restored collaboration tab failed', err));
    return () => { cancelled = true; };
  }, [active, closeDecision, deviceLinkDeviceId, isLoading, sessionId, shellVisible, tabId]);
  const { requestStop } = useStopOrcaCollabWithoutNavigation({
    leadSessionId: ctx.sessionId,
  });
  const canReadLocalBuddy = !isLoading && !hasLeadSession && !ctx.remoteHostId && ctx.deviceLinkDeviceId === null;
  useEffect(() => {
    let disposed = false;
    let closing = false;
    const stopIntercepting = ctx.setCloseInterceptor(async () => {
      if (closeDecision === 'close') return true;
      if (closeDecision === 'stop-team') return requestStop();
      if (closing || !canReadLocalBuddy || getStickySessionDeviceId(ctx.sessionId) !== undefined) return false;

      const owner = getDataOwnerGeneration();
      closing = true;
      try {
        const result: { decision?: ReturnType<typeof getOrcaWorkersCloseDecision> } = {};
        await withOrcaTabLifecycle(ctx.sessionId, 'close', async () => {
          const session = await getLocalSession(ctx.sessionId);
          if (
            disposed || !isDataOwnerGenerationCurrent(owner) || getStickySessionDeviceId(ctx.sessionId) !== undefined ||
            session?.id !== ctx.sessionId || session.source !== 'bot' || session.status === 'deleted'
          ) return;

          result.decision = getOrcaWorkersCloseDecision({ isLoading: false, leadSession: session });
        });
        return result.decision === 'stop-team' ? await requestStop() : result.decision === 'close';
      } finally {
        closing = false;
      }
    });
    return () => {
      disposed = true;
      stopIntercepting();
    };
  }, [canReadLocalBuddy, closeDecision, ctx, requestStop]);
  useEffect(() => {
    if (!active || !shellVisible || !windowVisible) return;
    void revalidateActiveWorkersProjection(ctx.sessionId);
    void revalidateActiveWorkerSettings(ctx.sessionId);
  }, [active, ctx.sessionId, shellVisible, windowVisible]);

  const mergingBackRef = useRef(false);
  const handleFocusWorkerSessionIdConsumed = useCallback(
    (revision: number) => {
      if (mergingBackRef.current) return;
      void consumeOrcaWorkersFocusHint(ctx.sessionId, ctx.tabId, revision).catch((err) => {
        log.warn('consume focus worker hint failed', err);
      });
    },
    [ctx],
  );
  const handleViewWorkerInMainWindow = useCallback(
    (workerSessionId: string) => {
      if (mergingBackRef.current) return;
      mergingBackRef.current = true;
      void (async () => {
        let revision: number | null = null;
        try {
          revision = await writeOrcaWorkersFocusIntent(ctx.sessionId, ctx.tabId, workerSessionId);
          if (revision === null) {
            mergingBackRef.current = false;
            return;
          }
          await mergeSidebarWindowBack(ctx.sessionId);
        } catch (err) {
          mergingBackRef.current = false;
          log.warn('view worker in main window failed', err);
          if (revision !== null) handleFocusWorkerSessionIdConsumed(revision);
        }
      })();
    },
    [ctx, handleFocusWorkerSessionIdConsumed],
  );
  const handleSearchJumpConsumed = useCallback(() => {
    void consumeOrcaWorkersSearchJump(
      ctx.sessionId,
      ctx.tabId,
      state.focusWorkerHintRevision ?? 0,
    ).catch((err) => {
      log.warn('consume worker search jump failed', err);
    });
  }, [ctx, state.focusWorkerHintRevision]);
  const handleSelectionIntentCleared = useCallback(
    (revision: number) => {
      void clearOrcaWorkersSelectionIntent(ctx.sessionId, ctx.tabId, revision).catch((err) => {
        log.warn('clear worker selection intent failed', err);
      });
    },
    [ctx],
  );

  const leadModel = useMemo<WorkerLeadModelDefault | null>(
    () =>
      hasLeadModel
        ? {
            agent: leadModelAgent,
            model: leadModelName,
            effort: leadModelEffort,
            fast: leadModelFast,
            providerId: leadModelProviderId,
            ...(leadModelGroup ? { modelGroup: leadModelGroup } : {}),
          }
        : null,
    [
      hasLeadModel,
      leadModelAgent,
      leadModelEffort,
      leadModelFast,
      leadModelGroup,
      leadModelName,
      leadModelProviderId,
    ],
  );

  const workerPanelProps = {
    leadSessionId: ctx.sessionId,
    leadTaskTitle,
    leadBotId,
    deviceId: ctx.deviceLinkDeviceId,
    agentDeviceId,
    leadPermissionMode,
    leadModel,
    sshRemote: !!ctx.remoteHostId,
    viewVisible,
    chatRealtime,
    focusWorkerSessionId: state.focusWorkerSessionId,
    focusWorkerHintRevision: state.focusWorkerHintRevision,
    searchJump: state.searchJump,
    onFocusWorkerSessionIdConsumed: handleFocusWorkerSessionIdConsumed,
    onSelectionIntentCleared: handleSelectionIntentCleared,
    onSearchJumpConsumed: handleSearchJumpConsumed,
  };

  return (
    <SidebarHostSessionProvider sessionId={ctx.sessionId}>
      {isSidebarWindow() ? (
        <MemoryRouter initialEntries={[`/cc-agent/${ctx.sessionId}`]}>
          <OrcaWorkerPanel
            {...workerPanelProps}
            onViewWorkerInMainWindow={handleViewWorkerInMainWindow}
          />
        </MemoryRouter>
      ) : (
        <RoutedOrcaWorkerPanel {...workerPanelProps} />
      )}
    </SidebarHostSessionProvider>
  );
}
