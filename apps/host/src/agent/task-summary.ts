import type { Maker } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createSessionRecapCore, type SessionRecapCore } from '../../../desktop/src/main/sessionRecapCore.js';
import {
  createSessionTaskSummaryCore,
  type SessionTaskSummaryCore,
  type SessionTaskSummaryPorts,
  type TaskSummaryScope,
} from '../../../desktop/src/main/sessionTaskSummaryCore.js';
import type { createHostAutoReview } from './auto-review.js';

const UNAVAILABLE_CHAIN = { source: 'unavailable', snapshot: 'unavailable' } as const;

export interface HostTaskSummaryDeps {
  getAutoReview(): ReturnType<typeof createHostAutoReview> | null;
  getMaker(): Maker | null;
  profileHoldReason(): string | null;
  profileHoldGeneration(): number;
  isSessionTurnPendingCompletion(sessionId: string): boolean;
  publish(event: Record<string, unknown>): void;
}

export interface HostTaskSummary extends SessionTaskSummaryCore {
  turnDone(sessionId: string): Promise<void>;
  pinned(sessionId: string): void;
  sessionsListed(): Promise<void>;
  requestRecap: SessionRecapCore['request'];
}

export function createHostTaskSummary(deps: HostTaskSummaryDeps): HostTaskSummary {
  function captureScope(): TaskSummaryScope | null {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) return null;
    const ownerKey = activeOwnerScopeKey();
    const holdGeneration = deps.profileHoldGeneration();
    return {
      client: snapshot.client,
      isCurrent: () => getCurrentDbClientSnapshot() === snapshot
        && !isAppSessionBoundaryPending()
        && activeOwnerScopeKey() === ownerKey
        && !deps.profileHoldReason()
        && deps.profileHoldGeneration() === holdGeneration,
      publish: (sessionId, patch) => deps.publish({ type: 'session_changed', sessionId, patch }),
    };
  }

  const auxiliaryPorts: Pick<SessionTaskSummaryPorts, 'captureScope' | 'readAuxiliaryChain' | 'requestUtilityText'> = {
    captureScope,
    readAuxiliaryChain: () => {
      const review = deps.getAutoReview();
      if (!review) return UNAVAILABLE_CHAIN;
      return {
        source: review.chain.getEffectiveAuxiliaryModelChain().source,
        snapshot: review.chain.getEffectiveAuxiliaryModelChainSnapshot(),
      };
    },
    requestUtilityText: async (prompt, request) => {
      const review = deps.getAutoReview();
      const maker = deps.getMaker();
      if (!review || !maker) return { ok: false };
      return review.oneShot.requestUtilityText(maker, prompt, request);
    },
  };

  const core = createSessionTaskSummaryCore({
    ...auxiliaryPorts,
    agentSupportsOneShot: agentKind => deps.getAutoReview()?.oneShot.agentSupportsOneShot(agentKind) === true,
    isAgentOneShotRouteDisabled: async (agentKind, model) => {
      const review = deps.getAutoReview();
      return review ? review.isOneShotRouteDisabled(agentKind, model) : true;
    },
    oneShot: async (agentKind, prompt, request) => {
      const maker = deps.getMaker();
      return maker ? maker.oneShot(agentKind, prompt, request) : '';
    },
  });

  const recaps = createSessionRecapCore({
    ...auxiliaryPorts,
    isSessionBusy: deps.isSessionTurnPendingCompletion,
  });

  return {
    ...core,
    requestRecap: recaps.request,
    turnDone: sessionId => core.maybeGenerate(sessionId, { force: true }),
    pinned: sessionId => { void core.maybeGenerate(sessionId, { force: true }); },
    sessionsListed: () => core.backfill(),
  };
}
