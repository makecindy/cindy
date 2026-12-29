import { DESKTOP_SLEEP_WORK_GATE, isLocalSleepExecution } from '../sleepAware.js';
import { randomUUID } from 'node:crypto';

import type { Maker } from '@cindy/maker-core';

import { accountUsageLimitFromExhaustedResets } from '../../shared/accountUsageLimit.js';
import { isOpenCodeGoProvider, opencodeGoUsageEndpoint } from '../../shared/opencodeGoUsage.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readOpenCodeGoAccountUsage } from '../maker-host/provider-account-usage.js';
import { readZhipuLimitAfterError } from '../usage/zhipuCodingPlanLimit.js';
import { readClaudeApiKey } from '../maker-host/auth-adapters.js';
import { anthropicCatalogModelIds, isAnthropicWireModel } from '../maker-host/claude-gateway-config.js';
import { readClaudeSessionRoute } from '../maker-host/claude-session-route-registry.js';
import {
  inferProviderIdForModel,
  providerRoutingForModel,
  resolveImplicitLocalBridgeRouteResolution,
} from '../maker-host/provider-route.js';
import { createLogger } from '../logger.js';
import {
  hasRestoredCodexQuota,
  isStartupInterruptedAutoResumeEnabled,
  probeWaitingHostConnectivity,
  readLocalSubscriptionTaskUsageLimit,
  acquirePendingAgentSwitchForDirectSend,
  isSessionInTurn,
  ensureGoalInputReady,
  isGoalInputBlocked,
  resolveSessionRuntimeRoute,
  stopActiveGoalTurnForClear,
  tryGoalModelGroupRecovery,
} from '../maker-ipc/register.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { commitDesktopGoalEdit, createMessage } from '../localDb/ipc/messages.js';
import { readGoalSettings, writeGoalSettings } from '../maker-host/goal-settings-store.js';
import { getSessionRowSnapshot, touchSessionActivityInDb } from '../localDb/ipc/sessions.js';
import {
  readAccountUsageLimit,
  sessionUsesOtherMachineAccount,
  subscriptionFamilyOf,
} from '../usage/accountUsageLimit.js';
import { readClaudeAccountUsageSnapshot } from '../usage/claudeAccountUsage.js';
import { onCodexAutoResetRestored } from '../maker-ipc/usage.js';
import { GoalController, GoalControllerDisposedError } from './controller';
import { createMakerStartupGate } from '../maker-host/startup-gate.js';
import { OVERLOAD_RESUME_DELAY_MS, readTurnUsageResetAt } from './usageLimit.js';
import { restoreSessionForGoal } from './sessionRestore.js';
import { GoalStorage, type GoalDrizzleDb } from './storage';
import { agentHandoffPending } from '../maker-ipc/agentHandoffPendingSingleton.js';
import { onUiSessionIntervention } from '../maker-ipc/uiContinuationSignal.js';
import type { GoalStatusUpdate, SessionLike } from './types';

export interface StartGoalControllerDeps {
  maker: Maker;
  getDb: () => GoalDrizzleDb;
  recyclePiRuntimeIfResourcesDrifted?: (sessionId: string) => Promise<boolean>;
  broadcastStatus: (update: GoalStatusUpdate) => void;
  beforeDispatchUserTurn?: (sessionId: string, signal?: AbortSignal) => void | Promise<void>;
  onUndispatchedUserTurn?: (sessionId: string) => void;
}

let _controller: GoalController | null = null;
let _controllerReady = createMakerStartupGate();
onCodexAutoResetRestored(async providerId => {
  await _controller?.resumeRestoredQuota(id => hasRestoredCodexQuota(id, providerId));
});

const IMPLICIT_CLAUDE_BRIDGE_WIRES = new Set([
  'anthropic-messages',
  'openai-chat',
  'openai-responses',
  'google-generative-ai',
]);

async function resolveImplicitClaudeGoalBillingRoute(
  sessionId: string,
  modelId: string | null,
): Promise<'gateway' | 'subscription' | null> {
  const catalog = getActiveCatalog();
  if (modelId && !isAnthropicWireModel(modelId, anthropicCatalogModelIds(catalog))) {
    const resolution = await resolveImplicitLocalBridgeRouteResolution(modelId, 'claude-code').catch(() => null);
    if (!resolution || resolution.kind === 'ambiguous') return null;
    if (resolution.kind === 'route') {
      const bridgeWire = resolution.route.routing.wireProtocol ?? 'anthropic-messages';
      if (resolution.route.providerId !== 'xd' && IMPLICIT_CLAUDE_BRIDGE_WIRES.has(bridgeWire)) {
        return null;
      }
    }
    const inferredProviderId = inferProviderIdForModel(modelId, 'claude-code');
    const inferredProvider = inferredProviderId
      ? catalog.providers.find(p => p.id === inferredProviderId)
      : null;
    if (
      inferredProvider &&
      inferredProvider.id !== 'xd' &&
      inferredProvider.routing['claude-code']?.authStrategy === 'provider-oauth-header'
    ) {
      return null;
    }
  }
  return readClaudeApiKey() != null && readClaudeSessionRoute(sessionId) !== 'subscription'
    ? 'gateway'
    : 'subscription';
}

let _teardownGeneration = 0;

export function startGoalController(deps: StartGoalControllerDeps): GoalController {
  if (_controller) return _controller;
  const logger = createLogger('goal-host');
  const storage = new GoalStorage(deps.getDb);
  const controller = new GoalController({
    sleepGate: DESKTOP_SLEEP_WORK_GATE,
    isLocalSleepExecution: async (sessionId) => {
      const route = deps.maker.getSession(sessionId) ?? await getSessionRowSnapshot(sessionId);
      return isLocalSleepExecution({ createOpts: route ?? {} }, getSelfDeviceId());
    },
    storage,
    commitEdit: commitDesktopGoalEdit,
    pendingHandoff: agentHandoffPending,
    onIntervention: onUiSessionIntervention,
    getSession: (id): SessionLike | undefined => deps.maker.getSession(id),
    ensureSession: (id): Promise<SessionLike | undefined> =>
      restoreSessionForGoal(id, {
        maker: deps.maker,
        warn: (message, meta) => logger.warn(message, meta),
      }),
    acquirePendingAgentSwitch: acquirePendingAgentSwitchForDirectSend,
    recyclePiRuntimeIfResourcesDrifted: deps.recyclePiRuntimeIfResourcesDrifted,
    isSessionInTurn,
    ensureInputReady: ensureGoalInputReady,
    isInputBlocked: isGoalInputBlocked,
    shouldAutoResumeDormantGoal: async (sessionId) => {
      if (!isStartupInterruptedAutoResumeEnabled()) return false;
      if (isSessionSharedTaskActive(sessionId)) return false;
      const row = await getSessionRowSnapshot(sessionId);
      if (!row || row.status !== 'active' || row.hiddenAt != null || !row.workingDir) return false;
      return await ensureGoalInputReady(sessionId) && !isSessionSharedTaskActive(sessionId);
    },
    stopActiveGoalTurn: stopActiveGoalTurnForClear,
    beforeDispatchUserTurn: deps.beforeDispatchUserTurn,
    onUndispatchedUserTurn: deps.onUndispatchedUserTurn,
    emitStatus: deps.broadcastStatus,
    onGoalStopped: (sessionId, atMs) => { void touchSessionActivityInDb(sessionId, atMs); },
    onGoalUserDispatched: (sessionId, atMs) => { void touchSessionActivityInDb(sessionId, atMs); },
    getDefaults: () => readGoalSettings(),
    persistGoalSettingsOverride: (limits) => writeGoalSettings(limits),
    logger,
    persistUserMessage: async (sessionId, content, opts) => {
      await createMessage(sessionId, {
        clientId: randomUUID(),
        role: 'user',
        content,
        ...(opts?.goalObjective ? { agentMeta: { goalObjective: opts.goalObjective } } : {}),
      });
    },
    persistGoalCompletion: async (sessionId, summary) => {
      await createMessage(sessionId, {
        clientId: randomUUID(),
        role: 'assistant',
        content: '',
        agentMeta: { goalCompletion: summary },
      });
    },
    getAccountLimit: async (engineKind, sessionId, turnError) => {
      if (engineKind === 'acp') return null;
      const agentKind = engineKind;
      const row = await getSessionRowSnapshot(sessionId);
      const { providerId, modelId } = resolveSessionRuntimeRoute(sessionId, agentKind, row);
      const provider = providerId && getActiveCatalog().providers.find(p => p.id === providerId);
      if (turnError !== undefined && providerId && provider && row && !sessionUsesOtherMachineAccount(row)) {
        const plan = await readZhipuLimitAfterError(sessionId, agentKind, providerId, modelId);
        if (plan?.limited) return plan;
      }
      if (provider && isOpenCodeGoProvider(provider, agentKind)) {
        if (turnError === undefined || !row || sessionUsesOtherMachineAccount(row)) return null;
        const route = providerRoutingForModel(provider, agentKind, modelId ?? undefined);
        if (!route || !opencodeGoUsageEndpoint(route.upstream)) return null;
        const result = await readOpenCodeGoAccountUsage({ providerId: provider.id, agent: agentKind }, 'after-limit');
        if (result.status !== 'ready' || result.stale || result.snapshot.kind !== 'opencode-go-quota') return null;
        const exhausted = result.snapshot.windows.filter(w => w.limited);
        return accountUsageLimitFromExhaustedResets(exhausted.map(w => w.resetsAt), Date.now());
      }
      const explicitFamily = subscriptionFamilyOf(agentKind, providerId);
      const implicitClaudeRoute =
        agentKind === 'claude-code' && !providerId
          ? await resolveImplicitClaudeGoalBillingRoute(sessionId, modelId)
          : null;
      const family = explicitFamily ?? (implicitClaudeRoute === 'subscription' ? 'claude' : null);
      if (family === 'codex' && turnError === undefined) return null;
      const otherMachineAccount = sessionUsesOtherMachineAccount(row);
      const codexLimit = Boolean(row && providerId && agentKind === 'codex'
        && (turnError as { codexErrorInfo?: unknown } | null | undefined)?.codexErrorInfo === 'usageLimitExceeded');
      if (family || codexLimit) {
        if (turnError !== undefined) {
          const fromError = readTurnUsageResetAt(turnError, Date.now(), {
            localTimeZoneTrusted: !otherMachineAccount,
          });
          if (fromError !== null) {
            return { limited: true, resetAtMs: Math.max(fromError, Date.now() + OVERLOAD_RESUME_DELAY_MS) };
          }
        }
        if (otherMachineAccount) return null;
      }
      if (row?.agentDeviceId && !row.remoteHostId) return null;
      const subscription = await (async () => {
        if (family === 'claude' || family === 'codex') {
          const pooled = await readLocalSubscriptionTaskUsageLimit(
            family,
            { sessionId, nativeSessionId: row?.sdkSessionId, providerId, agentKind, modelId },
            { fresh: turnError !== undefined },
          );
          if (pooled !== undefined) return pooled;
        }
        return readAccountUsageLimit(
          agentKind,
          family === 'claude' && !providerId ? 'anthropic' : providerId,
          modelId,
        );
      })().catch(() => null);
      if (subscription !== undefined) return subscription;
      if (agentKind === 'claude-code' && (providerId === 'xd' || implicitClaudeRoute === 'gateway')) {
        const snap = readClaudeAccountUsageSnapshot();
        if (!snap) return null;
        const parsed = snap.budgetResetAt ? Date.parse(snap.budgetResetAt) : Number.NaN;
        return {
          limited: snap.maxBudget > 0 && snap.spend >= snap.maxBudget,
          resetAtMs: Number.isFinite(parsed) ? parsed : null,
        };
      }
      return null;
    },
    isSessionShared: (sessionId) => isSessionSharedTaskActive(sessionId),
    tryModelGroupRecovery: (sessionId, signals) => tryGoalModelGroupRecovery(sessionId, signals),
    probeConnectivity: probeWaitingHostConnectivity,
    persistGoalNotice: async (sessionId, kind) => {
      await createMessage(sessionId, {
        clientId: randomUUID(),
        role: 'assistant',
        content: '',
        agentMeta: { goalNotice: kind },
      });
    },
  });
  _controller = controller;
  _controllerReady.complete();
  logger.info('[goal-host] started');
  void controller.resumeActiveGoals().catch((err) => {
    logger.warn('[goal-host] resumeActiveGoals failed (non-fatal)', { error: String(err) });
  });
  return controller;
}

export function getGoalController(): GoalController | null {
  return _controller;
}

export async function waitForGoalController(): Promise<GoalController | null> {
  if (_controller) return _controller;
  const generation = _teardownGeneration;
  const ready = await _controllerReady.wait(30_000);
  if (generation !== _teardownGeneration) throw new GoalControllerDisposedError();
  return ready ? _controller : null;
}

export function notifyGoalConnectivityRecovered(): void {
  void _controller?.notifyConnectivityRecovered().catch(() => undefined);
}

export async function resetGoalController(): Promise<void> {
  const controller = _controller;
  _controller = null;
  _teardownGeneration++;
  _controllerReady.complete();
  _controllerReady = createMakerStartupGate();
  if (controller) await controller.dispose();
}

export function getGoalTeardownGeneration(): number {
  return _teardownGeneration;
}
