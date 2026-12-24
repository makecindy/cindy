import type { AgentEvent, Session } from '@cindy/maker-core';
import { createChannelTurnObserver } from './channelTurnSignal';
import { isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { ensureManagedOllamaReadyForSession } from '../local-model-runtime/preflight.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { verdictForModelRoute } from '../maker-host/model-route-guard-live.js';
import { describeModelRouteRejection } from '../maker-host/model-route-guard.js';
import { SilentStopTurnLeaseGate, SessionTurnLeaseTracker } from './sessionTurnLease.js';
import { prepareBotPermissionDispatch } from './botPermissionDispatch.js';
import { assertTaskAcceptsInput } from '../task-migration/moveFence.js';
import { createWorkspaceTurns } from './workspaceTurns.js';

export interface InstallSessionTurnObserverDeps {
  readonly onLocalTurnTerminal?: (session: Session, generation: number, event: AgentEvent) => void;
  readonly onProviderInitiatedTurn?: (session: Session, generation: number) => void;
  readonly beforeLocalProviderStart?: (session: Session) => Promise<void>;
  readonly healStaleExplicitProviderRoute?: (sessionId: string, model: string, providerId: string) => Promise<boolean>;
  readonly silentStopTurnLeaseGate: Pick<
    SilentStopTurnLeaseGate,
    'supersede' | 'schedule' | 'supersedeOwnedBy'
  >;
  readonly sessionTurnLeaseTracker: Pick<
    SessionTurnLeaseTracker,
    'markTurnStarted' | 'markTurnEnded'
  >;
  readonly providerTurnLeaseId: (sessionInstanceId: string, turnGeneration: number) => string;
  readonly log: Pick<ReturnType<typeof createLogger>, 'debug'>;
}

export function installSessionTurnObserver(deps: InstallSessionTurnObserverDeps, session: Session,
  usage?: { reserve(generation: number): (dispatched: boolean) => void; dispatch(generation: number): void }) {
  let assertPermissionDispatch: (() => void) | undefined;
  const channelTurn = createChannelTurnObserver(session);
  const workspace = createWorkspaceTurns(session);
  session.setTurnLifecycleObserver({
    onTurnReserved: (generation, directInput) => {
      const paired = workspace.reserve(generation, directInput);
      try {
        channelTurn.onTurnReserved();
        const release = usage?.reserve(generation);
        if (!paired) return release;
        return (dispatched: boolean) => {
          try {
            release?.(dispatched);
          } finally {
            if (!dispatched) workspace.finish(generation);
          }
        };
      } catch (error) {
        workspace.finish(generation);
        throw error;
      }
    },
    providerMessage: workspace.forProvider,
    onDispatching: () => {
      assertPermissionDispatch?.();
      channelTurn.onDispatching();
      usage?.dispatch(session.getTurnGeneration());
    },
    beforeProviderStart: async (turnGeneration, signal) => {
      assertPermissionDispatch = undefined;
      if (session.remoteHostId) {
        await channelTurn.beforeProviderStart();
        return;
      }
      assertTaskAcceptsInput(session.id);
      assertPermissionDispatch = await prepareBotPermissionDispatch(session);
      await deps.beforeLocalProviderStart?.(session);
      const providerOnOtherDevice = session.agentDeviceId !== null;
      const chargedToShareHost = isProviderShareAgentDeviceId(session.agentDeviceId);
      const model = session.model;
      const routeAgentKind = session.agentKind;
      if (model && routeAgentKind !== 'acp') {
        let verdict = await verdictForModelRoute(
          routeAgentKind,
          model,
          getSessionProvider(session.id),
        );
        if (
          !chargedToShareHost
          && !providerOnOtherDevice
          && verdict.kind === 'reroute'
          && verdict.reason === 'stale-explicit-provider'
        ) {
          const healed = await deps.healStaleExplicitProviderRoute?.(session.id, model, verdict.providerId) ?? false;
          verdict = healed
            ? await verdictForModelRoute(routeAgentKind, model, getSessionProvider(session.id))
            : { kind: 'reject', reason: 'explicit-source-unavailable' };
        }
        if (
          !chargedToShareHost
          && verdict.kind === 'reroute'
          && verdict.reason === 'payment-required'
        ) {
          throwIpcError(
            'INVALID_PARAMS',
            `model "${model}" must switch to provider "${verdict.providerId}" before sending`,
          );
        }
        if (
          !chargedToShareHost
          && verdict.kind === 'reject'
          && verdict.reason === 'payment-required'
        ) {
          throwIpcError('PERMISSION_DENIED', `model "${model}" requires paid access`);
        }
        if (
          !chargedToShareHost
          && verdict.kind === 'reject'
          && verdict.reason === 'upstream-application-required'
        ) {
          throwIpcError(
            'PERMISSION_DENIED',
            describeModelRouteRejection(verdict.reason, model, getSessionProvider(session.id)),
          );
        }
        if (
          verdict.kind === 'reject'
          && verdict.reason === 'explicit-source-unavailable'
          && !providerOnOtherDevice
        ) {
          throwIpcError('INVALID_PARAMS', describeModelRouteRejection('explicit-source-unavailable', model, getSessionProvider(session.id)));
        }
      }
      const providerId = getSessionProvider(session.id);
      if (
        !providerOnOtherDevice
        && providerId !== null
        && isManagedSidecarProviderId(providerId)
      ) {
        await ensureManagedOllamaReadyForSession({ providerId, onlyIfStopped: true, signal });
      }
      signal?.throwIfAborted();
      deps.silentStopTurnLeaseGate.supersede(session.id);
      await deps.sessionTurnLeaseTracker.markTurnStarted(
        session.id,
        deps.providerTurnLeaseId(session.instanceId, turnGeneration),
      );
      await channelTurn.beforeProviderStart();
    },
    onUndispatched: async (turnGeneration) => {
      await channelTurn.onUndispatched();
      if (session.remoteHostId) return;
      await deps.sessionTurnLeaseTracker.markTurnEnded(
        session.id,
        deps.providerTurnLeaseId(session.instanceId, turnGeneration),
      );
    },
    onProviderInitiatedTurn: (generation) => {
      deps.onProviderInitiatedTurn?.(session, generation);
      channelTurn.onProviderInitiatedTurn();
    },
    onTerminal: ({ turnGeneration, event, isCurrentGeneration }) => {
      if (session.remoteHostId) return;
      try {
        if (isCurrentGeneration && !session.agentDeviceId) deps.onLocalTurnTerminal?.(session, turnGeneration, event);
        const turnLeaseId = deps.providerTurnLeaseId(session.instanceId, turnGeneration);
        const isSilentStop =
          event.type === 'done' &&
          (event.data as { silentStop?: unknown } | null | undefined)?.silentStop === true;
        if (isSilentStop && isCurrentGeneration) {
          const scheduled = deps.silentStopTurnLeaseGate.schedule(session.id, event, turnLeaseId);
          if (scheduled) session.claimHostTurnContinuation(turnGeneration);
          if (!scheduled) {
            deps.log.debug('ignored duplicate silent-stop terminal for the current turn', {
              sessionId: session.id,
              turnLeaseId,
            });
          }
          return;
        }
        if (isCurrentGeneration) deps.silentStopTurnLeaseGate.supersede(session.id);
        void deps.sessionTurnLeaseTracker.markTurnEnded(session.id, turnLeaseId);
      } finally {
        workspace.finish(turnGeneration, event);
      }
    },
  });
  return () => {
    session.setTurnLifecycleObserver(null);
    deps.silentStopTurnLeaseGate.supersedeOwnedBy(session.id, `${session.instanceId}:`);
    void deps.sessionTurnLeaseTracker.markTurnEnded(session.id);
  };
}
