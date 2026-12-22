import type { Maker } from '@cindy/maker-core';
import { eq } from 'drizzle-orm';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { PluginEngineUnsupportedError } from '../maker-host/engineKind.js';
import { getSessionProvider, hasSessionProvider } from '../maker-host/session-provider-store.js';
import { getSessionEffort, getSessionFastMode } from '../maker-host/session-effort-store.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';
import type { CredentialTaskSettings, PendingCredentialSwitchService, PendingCredentialSwitchTarget } from './pendingCredentialSwitch.js';
import { captureSessionRuntimeControlOwnerEpoch, getSessionRuntimeControlSnapshot, sessionRuntimeControlOwnerEpochMatches } from './sessionRuntimeControl.js';

export async function readCredentialTaskSettings(db: DbClient, sessionId: string) {
  const rows = await db.drizzle.select({
    createdAt: sessions.createdAt,
    status: sessions.status,
    model: sessions.model,
    providerId: sessions.providerId,
    effort: sessions.effort,
    fastMode: sessions.fastMode,
    contextWindow: sessions.contextWindow,
    scheduledModelBaseline: sessions.scheduledModelBaseline,
  }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  return rows.at(0);
}

export type CredentialTaskRow = NonNullable<Awaited<ReturnType<typeof readCredentialTaskSettings>>>;

export function readEffectiveCredentialSettings(sessionId: string, row: CredentialTaskSettings) {
  const override = getSessionRuntimeControlSnapshot(sessionId).effectiveOverride;
  return {
    providerId: override ? override.providerId :
      hasSessionProvider(sessionId) ? getSessionProvider(sessionId) : row.providerId,
    effort: override ? override.effort : getSessionEffort(sessionId),
    fastMode: override ? override.fastMode : getSessionFastMode(sessionId),
  };
}

export interface PendingCredentialSwitchAccessPorts {
  pendingCredentialSwitchHolder: PendingCredentialSwitchService | null;
  agentInputCoordinatorHolder: Pick<AgentInputCoordinator, 'wakeSession'> | null;
  getSessionDbAgentKind: (sessionId: string) => 'cc' | 'codex' | 'pi' | 'acp' | null;
  getMaker: () => Maker;
}

export async function registerPendingCredentialSwitchWith(
  ports: PendingCredentialSwitchAccessPorts,
  sessionId: string,
  target: PendingCredentialSwitchTarget,
): Promise<void> {
  const { pendingCredentialSwitchHolder, getSessionDbAgentKind, getMaker } = ports;
  const service = pendingCredentialSwitchHolder;
  if (!service) {
    throw new Error('Pending credential switch service is not initialized');
  }
  const dbAgentKind = getSessionDbAgentKind(sessionId);
  const live = getMaker().getSession(sessionId);
  const liveAgentKind = live?.agentKind;
  if (isPluginEngineKind(dbAgentKind) || liveAgentKind === 'acp') {
    throw new PluginEngineUnsupportedError('Credential switching');
  }
  const ownerEpoch = captureSessionRuntimeControlOwnerEpoch();
  const db = getCurrentDbClientSnapshot();
  let prevRow: Awaited<ReturnType<typeof readCredentialTaskSettings>> = undefined;
  try {
    prevRow = await readCredentialTaskSettings(db?.client ?? getDbClient(), sessionId);
  } catch (error) {
    if (target.deferredSelection) throw error;
  }
  if (target.deferredSelection &&
      (!db || !prevRow || prevRow.status !== 'active' ||
        !sessionRuntimeControlOwnerEpochMatches(ownerEpoch) || db !== getCurrentDbClientSnapshot())) {
    throw new Error('Task changed during deferred credential selection');
  }
  const restored = target.deferredState;
  if (restored && (target.ownerEpoch !== ownerEpoch || restored.db.userId !== db?.userId ||
      restored.createdAt !== prevRow?.createdAt || service.has(sessionId))) {
    throw new Error('Task or pending selection changed before credential switch restoration');
  }
  const prevModel = live?.model ?? prevRow?.model ?? null;
  service.register(sessionId, {
    ...target,
    ownerEpoch,
    ...(target.deferredSelection && db && prevRow
      ? { deferredState: restored ?? {
          db,
          createdAt: prevRow.createdAt,
          before: prevRow,
          effectiveBefore: readEffectiveCredentialSettings(sessionId, prevRow),
          written: {},
        } }
      : {}),
    agentKind: target.deferredSelection?.agentKind ??
      (dbAgentKind ? dbToMakerAgentKind(dbAgentKind) : liveAgentKind),
    ...(prevModel
      ? {
          previousRoute: {
            model: prevModel,
            providerId: getSessionProvider(sessionId) ?? prevRow?.providerId ?? null,
            ...(prevRow?.effort ? { effort: prevRow.effort } : {}),
            ...(prevRow?.fastMode != null ? { fastMode: prevRow.fastMode } : {}),
          },
        }
      : {}),
  });
}

export function clearPendingCredentialSwitchWith(
  ports: PendingCredentialSwitchAccessPorts,
  sessionId: string,
  opts?: { wake?: boolean },
): void {
  const { pendingCredentialSwitchHolder, agentInputCoordinatorHolder } = ports;
  pendingCredentialSwitchHolder?.clear(sessionId);
  if (opts?.wake !== false) {
    agentInputCoordinatorHolder?.wakeSession(sessionId, 'pending-credential-switch-cancelled');
  }
}

export function wakeSessionInputAfterCredentialSwitchWith(
  ports: PendingCredentialSwitchAccessPorts,
  sessionId: string,
): void {
  const { agentInputCoordinatorHolder } = ports;
  agentInputCoordinatorHolder?.wakeSession(sessionId, 'credential-switch-applied-inline');
}

export function getPendingCredentialSwitchTargetWith(
  ports: PendingCredentialSwitchAccessPorts,
  sessionId: string,
): PendingCredentialSwitchTarget | undefined {
  const { pendingCredentialSwitchHolder } = ports;
  const pending = pendingCredentialSwitchHolder?.get(sessionId);
  if (pending?.deferredSelection && (
    (pending.ownerEpoch && !sessionRuntimeControlOwnerEpochMatches(pending.ownerEpoch)) ||
    (pending.deferredState && pending.deferredState.db.userId !== getCurrentDbClientSnapshot()?.userId)
  )) return undefined;
  return pending ? { model: pending.model, providerId: pending.providerId,
    ...(pending.forceSessionRebuild ? { forceSessionRebuild: true } : {}),
    ...(pending.selectionSource ? { selectionSource: pending.selectionSource } : {}),
    ...(pending.deferredSelection ? { deferredSelection: pending.deferredSelection } : {}),
    ...(pending.deferredState ? { deferredState: pending.deferredState, ownerEpoch: pending.ownerEpoch } : {}) } : undefined;
}

export function settlePendingCredentialSwitchWith(
  ports: {
    pendingCredentialSwitchHolder: PendingCredentialSwitchService | null;
    log: { warn(message: string, meta?: Record<string, unknown>): void };
  },
  sessionId: string,
  source: string,
): void {
  const { pendingCredentialSwitchHolder, log } = ports;
  const pending = pendingCredentialSwitchHolder?.onTurnSettled(sessionId);
  if (!pending) return;
  void pending.catch((err) => {
    log.warn('pending credential switch settle failed', {
      sessionId,
      source,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}
