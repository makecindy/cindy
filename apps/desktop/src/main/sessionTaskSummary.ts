import { BrowserWindow } from 'electron';

import { getMaker } from './maker-host/index.js';
import { isAgentOneShotRouteDisabled } from './maker-host/model-route-guard-live.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from './appSessionState.js';
import { agentSupportsOneShot, requestUtilityText } from './utility-model/oneShotCandidates.js';
import {
  getEffectiveAuxiliaryModelChain,
  getEffectiveAuxiliaryModelChainSnapshot,
} from './utility-model/resolveAuxiliaryModelChain.js';
import { getCurrentDbClientSnapshot } from './localDb/client/current.js';
import { latestVisiblePreview } from './localDb/latestMessageText.js';
import { createLogger } from './logger.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
  type DataOwnerBroadcastScope,
} from './device-link/broadcast-tap.js';
import { sessionListPreviewPatch } from './sessionTaskSummary.logic.js';
import { createSessionRecapCore } from './sessionRecapCore.js';
import { createSessionTaskSummaryCore, type SessionTaskSummaryPorts, type TaskSummaryScope } from './sessionTaskSummaryCore.js';
import type { SessionRecapRequest, SessionRecapResult } from '../shared/sessionRecap.js';

const log = createLogger('sessionTaskSummary');

function captureOwnerScope(): DataOwnerBroadcastScope | null {
  try {
    return captureDataOwnerBroadcastScope();
  } catch {
    return null;
  }
}

function isOwnerScopeCurrent(scope: DataOwnerBroadcastScope | null): boolean {
  if (scope === null) return true;
  try {
    return isDataOwnerBroadcastScopeCurrent(scope);
  } catch {
    return false;
  }
}

function broadcastPatched(
  sessionId: string,
  patch: Record<string, unknown>,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  if (ownerScope !== undefined && !isOwnerScopeCurrent(ownerScope)) return;
  const hasCapturedScope = ownerScope !== undefined && ownerScope !== null;
  const ownerStamp = hasCapturedScope ? ownerScope.ownerStamp : undefined;
  if (hasCapturedScope) {
    tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch }, ownerStamp);
  } else {
    tapWindowBroadcast('local-db:sessions:patched', { sessionId, patch });
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      if (hasCapturedScope) {
        win.webContents.send('local-db:sessions:patched', { sessionId, patch }, ownerStamp);
      } else {
        win.webContents.send('local-db:sessions:patched', { sessionId, patch });
      }
    } catch {
    }
  }
}

export function broadcastSessionListPreview(
  sessionId: string,
  preview: string | null,
  ownerScope?: DataOwnerBroadcastScope | null,
): void {
  broadcastPatched(sessionId, sessionListPreviewPatch(preview), ownerScope);
}

export async function refreshSessionListPreview(sessionId: string): Promise<void> {
  const ownerScope = captureOwnerScope();
  try {
    const preview = await latestVisiblePreview(sessionId);
    if (!isOwnerScopeCurrent(ownerScope)) return;
    broadcastSessionListPreview(sessionId, preview, ownerScope);
  } catch (err) {
    log.warn('refresh session list preview failed (swallowed)', {
      sessionId,
      error: String(err),
    });
  }
}

function captureSummaryScope(): TaskSummaryScope | null {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) return null;
  const ownerKey = activeOwnerScopeKey();
  const broadcastScope = captureOwnerScope();
  return {
    client: snapshot.client,
    isCurrent: () => getCurrentDbClientSnapshot() === snapshot
      && !isAppSessionBoundaryPending()
      && activeOwnerScopeKey() === ownerKey
      && isOwnerScopeCurrent(broadcastScope),
    publish: (sessionId, patch) => broadcastPatched(sessionId, patch, broadcastScope),
  };
}

const auxiliaryPorts: Pick<SessionTaskSummaryPorts, 'captureScope' | 'readAuxiliaryChain' | 'requestUtilityText'> = {
  captureScope: captureSummaryScope,
  readAuxiliaryChain: () => ({
    source: getEffectiveAuxiliaryModelChain().source,
    snapshot: getEffectiveAuxiliaryModelChainSnapshot(),
  }),
  requestUtilityText: (prompt, request) => requestUtilityText(getMaker(), prompt, request),
};

const summaries = createSessionTaskSummaryCore({
  ...auxiliaryPorts,
  agentSupportsOneShot: (agentKind) => agentSupportsOneShot(agentKind),
  isAgentOneShotRouteDisabled: (agentKind, model) => isAgentOneShotRouteDisabled(agentKind, model),
  oneShot: (agentKind, prompt, request) => getMaker().oneShot(agentKind, prompt, request),
});

const recaps = createSessionRecapCore({
  ...auxiliaryPorts,
  isSessionBusy: (sessionId) => getMaker().getSession(sessionId)?.isTurnRunning() === true,
});

export function requestSessionRecap(request: SessionRecapRequest): Promise<SessionRecapResult> {
  return recaps.request(request);
}

export function setPinnedSectionCardMode(enabled: boolean): void {
  summaries.setPinnedSectionCardMode(enabled);
}

export function maybeGenerateSessionTaskSummary(
  sessionId: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  return summaries.maybeGenerate(sessionId, opts);
}

export function backfillPinnedSessionSummaries(): Promise<void> {
  return summaries.backfill();
}
