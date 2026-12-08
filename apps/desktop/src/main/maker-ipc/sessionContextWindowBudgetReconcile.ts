import { eq } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { contextWindowBudgetSettledElsewhere, type createSessionContextBudget } from '../maker-host/sessionContextBudgetCore.js';
import type { Logger } from '../logger.js';
import { applyRuntimeSetModelChange } from './runtimeSetModel.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import {
  appliedContextWindowBudgets,
  clearPendingSessionContextWindowBudget,
  pendingSessionContextWindowBudgetIntents,
  pendingSessionContextWindowBudgetReconciles,
  registerPendingSessionContextWindowBudget,
} from './sessionContextWindowBudgetState.js';

type SessionContextBudget = ReturnType<typeof createSessionContextBudget>;
export type SessionContextWindowBudgetChangeSource = 'session' | 'bot';
export interface SessionContextWindowBudgetChange {
  previous: number | null;
  next: number | null;
  source?: SessionContextWindowBudgetChangeSource;
}
type PendingCredentialSwitchTarget = { model: string; providerId: string | null; forceSessionRebuild?: boolean; selectionSource?: 'agent' };

export interface SessionContextWindowBudgetReconcilePorts {
  getMakerIfReady: () => Pick<Maker, 'getSession'> | null;
  readStoredSessionContextWindowBudget: SessionContextBudget['readStoredSessionContextWindowBudget'];
  readBotContextWindowBudget?: (sessionId: string) => number | null | Promise<number | null>;
  contextWindowBudgetChangesEffectiveWindow: SessionContextBudget['contextWindowBudgetChangesEffectiveWindow'];
  getPendingCredentialSwitchTarget: (sessionId: string) => PendingCredentialSwitchTarget | undefined;
  registerPendingCredentialSwitchForSession: (sessionId: string, target: PendingCredentialSwitchTarget) => Promise<void>;
  runtimeMutationDeps: () => Omit<Parameters<typeof applyRuntimeSetModelChange>[0], 'sessionId' | 'model' | 'providerId' | 'forceSessionRebuild'>;
  log: Pick<Logger, 'debug' | 'info'>;
}

export function createSessionContextWindowBudgetReconcile(ports: SessionContextWindowBudgetReconcilePorts) {
  const {
    getMakerIfReady, readStoredSessionContextWindowBudget, readBotContextWindowBudget,
    contextWindowBudgetChangesEffectiveWindow,
    getPendingCredentialSwitchTarget, registerPendingCredentialSwitchForSession, runtimeMutationDeps, log,
  } = ports;
  let sessionContextWindowBudgetApplier:
    | ((sessionId: string, change: SessionContextWindowBudgetChange) => Promise<void>)
    | null = null;

  const reconcileSessionContextWindowBudgetUnderLock = async (
    sessionId: string,
    previous: number | null,
    source: SessionContextWindowBudgetChangeSource = 'session',
  ): Promise<void> => {
    const live = getMakerIfReady()?.getSession(sessionId);
    if (!live) {
      appliedContextWindowBudgets.delete(sessionId);
      clearPendingSessionContextWindowBudget(sessionId);
      return;
    }
    const latestBudget = await readStoredSessionContextWindowBudget(sessionId);
    if (appliedContextWindowBudgets.has(sessionId)
      && appliedContextWindowBudgets.get(sessionId) === latestBudget) {
      clearPendingSessionContextWindowBudget(sessionId);
      log.debug('session context window budget already applied', {
        sessionId, budget: latestBudget,
      });
      return;
    }
    const [row] = await getDbClient()
      .drizzle.select({
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
        agentDeviceId: sessions.agentDeviceId,
        remoteHostId: sessions.remoteHostId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row?.model || isPluginEngineKind(row.agentKind)) return;
    const agent = dbToMakerAgentKind(row.agentKind);
    const providerId = getSessionProvider(sessionId) ?? row.providerId;
    const catalog = getActiveCatalog();
    const previousWindow = source === 'bot'
      ? previous
      : previous ?? (readBotContextWindowBudget ? await readBotContextWindowBudget(sessionId) : null);
    if (!contextWindowBudgetChangesEffectiveWindow({
      catalog, agent, providerId, modelId: row.model,
      previous: previousWindow, next: latestBudget,
      settledElsewhere: contextWindowBudgetSettledElsewhere(row),
    })) {
      log.debug('session context window budget does not change the effective window', {
        sessionId, previous, next: latestBudget,
      });
      return;
    }
    const pendingTarget = getPendingCredentialSwitchTarget(sessionId);
    if (pendingTarget) {
      await registerPendingCredentialSwitchForSession(sessionId, {
        ...pendingTarget,
        forceSessionRebuild: true,
      });
      registerPendingSessionContextWindowBudget(sessionId, { previous, source });
      log.info('session context window budget merged into the pending route switch', {
        sessionId, previous,
        next: latestBudget, targetModel: pendingTarget.model,
      });
      return;
    }
    const result = await applyRuntimeSetModelChange({
      ...runtimeMutationDeps(),
      sessionId,
      model: live.model,
      providerId: getSessionProvider(sessionId),
      forceSessionRebuild: true,
    });
    if (result.status === 'applied') {
      appliedContextWindowBudgets.set(sessionId, latestBudget);
      clearPendingSessionContextWindowBudget(sessionId);
      log.info('session context window budget applied via runtime rebuild', {
        sessionId, previous, next: latestBudget,
      });
      return;
    }
    registerPendingSessionContextWindowBudget(sessionId, { previous, source });
    log.info('session context window budget rebuild deferred to the send boundary', {
      sessionId, previous, next: latestBudget,
    });
  };
  sessionContextWindowBudgetApplier = async (sessionId, change) => {
    const activeMaker = getMakerIfReady();
    if (!activeMaker || !activeMaker.getSession(sessionId)) return;
    await withSendToSessionLock(sessionId, () => (
      reconcileSessionContextWindowBudgetUnderLock(sessionId, change.previous, change.source)
    ));
  };
  const replayPendingSessionContextWindowBudgetUnderLock = async (
    sessionId: string,
    before?: () => void,
  ): Promise<void> => {
    if (!pendingSessionContextWindowBudgetReconciles.has(sessionId)) return;
    const pending = pendingSessionContextWindowBudgetIntents.get(sessionId)
      ?? { previous: null, source: 'session' as const };
    before?.();
    await reconcileSessionContextWindowBudgetUnderLock(
      sessionId, pending.previous, pending.source,
    );
  };

  return { sessionContextWindowBudgetApplier: sessionContextWindowBudgetApplier!, replayPendingSessionContextWindowBudgetUnderLock };
}
