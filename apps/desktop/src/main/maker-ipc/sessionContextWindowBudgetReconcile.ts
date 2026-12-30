import { eq } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../shared/agentKindConversion.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { getDesktopProviderModelAccessCatalog } from '../maker-host/subscriptionPoolCatalog.desktop.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { contextWindowBudgetSettledElsewhere, type createSessionContextBudget } from '../maker-host/sessionContextBudgetCore.js';
import type { Logger } from '../logger.js';
import { applyRuntimeSetModelChange } from './runtimeSetModel.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import { appliedContextWindowBudgets, pendingSessionContextWindowBudgetReconciles } from './sessionContextWindowBudgetState.js';

type SessionContextBudget = ReturnType<typeof createSessionContextBudget>;
type PendingCredentialSwitchTarget = { model: string; providerId: string | null; forceSessionRebuild?: boolean; selectionSource?: 'agent' };

export interface SessionContextWindowBudgetReconcilePorts {
  getMakerIfReady: () => Pick<Maker, 'getSession'> | null;
  readStoredSessionContextWindowBudget: SessionContextBudget['readStoredSessionContextWindowBudget'];
  contextWindowBudgetChangesEffectiveWindow: SessionContextBudget['contextWindowBudgetChangesEffectiveWindow'];
  getPendingCredentialSwitchTarget: (sessionId: string) => PendingCredentialSwitchTarget | undefined;
  registerPendingCredentialSwitchForSession: (sessionId: string, target: PendingCredentialSwitchTarget) => Promise<void>;
  runtimeMutationDeps: () => Omit<Parameters<typeof applyRuntimeSetModelChange>[0], 'sessionId' | 'model' | 'providerId' | 'forceSessionRebuild'>;
  log: Pick<Logger, 'debug' | 'info'>;
}

export function createSessionContextWindowBudgetReconcile(ports: SessionContextWindowBudgetReconcilePorts) {
  const {
    getMakerIfReady, readStoredSessionContextWindowBudget, contextWindowBudgetChangesEffectiveWindow,
    getPendingCredentialSwitchTarget, registerPendingCredentialSwitchForSession, runtimeMutationDeps, log,
  } = ports;
  let sessionContextWindowBudgetApplier:
    | ((sessionId: string, change: { previous: number | null; next: number | null }) => Promise<void>)
    | null = null;

  const reconcileSessionContextWindowBudgetUnderLock = async (
    sessionId: string,
    previous: number | null,
  ): Promise<void> => {
    const live = getMakerIfReady()?.getSession(sessionId);
    if (!live) {
      appliedContextWindowBudgets.delete(sessionId);
      pendingSessionContextWindowBudgetReconciles.delete(sessionId);
      return;
    }
    const latestBudget = await readStoredSessionContextWindowBudget(sessionId);
    if (appliedContextWindowBudgets.has(sessionId)
      && appliedContextWindowBudgets.get(sessionId) === latestBudget) {
      pendingSessionContextWindowBudgetReconciles.delete(sessionId);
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
    const catalog = getDesktopProviderModelAccessCatalog();
    if (!contextWindowBudgetChangesEffectiveWindow({
      catalog, agent, providerId, modelId: row.model,
      previous, next: latestBudget,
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
      pendingSessionContextWindowBudgetReconciles.add(sessionId);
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
      pendingSessionContextWindowBudgetReconciles.delete(sessionId);
      log.info('session context window budget applied via runtime rebuild', {
        sessionId, previous, next: latestBudget,
      });
      return;
    }
    pendingSessionContextWindowBudgetReconciles.add(sessionId);
    log.info('session context window budget rebuild deferred to the send boundary', {
      sessionId, previous, next: latestBudget,
    });
  };
  sessionContextWindowBudgetApplier = async (sessionId, change) => {
    const activeMaker = getMakerIfReady();
    if (!activeMaker || !activeMaker.getSession(sessionId)) return;
    await withSendToSessionLock(sessionId, () => (
      reconcileSessionContextWindowBudgetUnderLock(sessionId, change.previous)
    ));
  };
  const replayPendingSessionContextWindowBudgetUnderLock = async (
    sessionId: string,
    before?: () => void,
  ): Promise<void> => {
    if (!pendingSessionContextWindowBudgetReconciles.has(sessionId)) return;
    before?.();
    await reconcileSessionContextWindowBudgetUnderLock(
      sessionId, appliedContextWindowBudgets.get(sessionId) ?? null,
    );
  };

  return { sessionContextWindowBudgetApplier: sessionContextWindowBudgetApplier!, replayPendingSessionContextWindowBudgetUnderLock };
}
