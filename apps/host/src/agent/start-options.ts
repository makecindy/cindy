import { assembleSystemPromptSections, consumesStartupUserPrompt, TASK_SYSTEM_PROMPT, type CreateSessionOptions } from '@cindy/maker-core';
import { prepareProjectCheckout } from '../../../desktop/src/main/worktree/projectCheckoutCore.js';
import { builtinAgentKindOrNull } from '../../../desktop/src/main/maker-host/engineKind.js';

import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { setStartupUserPromptReader } from '../../../desktop/src/main/maker-host/userPromptStartup.js';
import { createPersonalizationService } from '../../../desktop/src/main/host-settings/personalization-service.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { freezeSessionProviderAtStart, getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { configureSessionModelInterfaceStorage, sessionModelInterface } from '../../../desktop/src/main/maker-host/session-model-interface.js';
import { createSessionContextBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.js';
import { readSessionContextWindowBudget } from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { getThinkingEnabledFromMemory } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { clearUsagePricing, registerUsagePricing } from '../../../desktop/src/main/maker-host/model-usage-pricing.js';
import { getSessionFastMode, setSessionEffort, setSessionFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { resolveCompatibleSessionRuntimeEffort } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import type { createSubscriptionFastPolicies } from '../../../desktop/src/main/maker-host/subscriptionFastPolicyCore.js';
import type { SessionStartFailureContext } from '@cindy/maker-core';
import type { WorktreeRuntimeLease } from '../../../desktop/src/main/worktree/runtimeLeases.js';
import { hostPrecreatedCancellation, hostWorktreeRuntimeLeases } from './worktree-leases.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { ACCOUNT_PROVIDER_NOT_READY_CODE } from '../../../desktop/src/shared/accountProviderReadiness.js';
import { prepareSharedProjectSkillLinks } from '../../../desktop/src/main/maker-host/shared-global-skills.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../../../desktop/src/main/mcp-integrations/codexBuiltinToolPolicy.js';
import type { createHostCompanionStart } from './companion-start.js';
import type { HostModelContext } from './model-context.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { collectGroupCollaborationSkillMount, isGroupCindyTask } from '../../../desktop/src/main/maker-ipc/groupCollaborationSkill.js';

export interface HostStartOptionsPorts {
  modelContext: HostModelContext;
  companion?: ReturnType<typeof createHostCompanionStart>;
  fastPolicies?: Pick<ReturnType<typeof createSubscriptionFastPolicies>, 'createSubscriptionFastPolicy'> | null;
  logger: { warn(message: string, fields?: Record<string, unknown>): void };
  ensureProviderCatalog?: () => Promise<unknown>;
  refreshModels?: () => void;
  reloadCodexSkills?: (workingDir: string) => Promise<unknown>;
  assertWritable?: () => void;
  profileHoldGeneration?: () => number;
  beforeLocalCodexSessionStart?: () => Promise<unknown>;
  personalizationChanged?: (owner: { dataOwnerId: string | null; ownerGeneration: number }, revision: string | null) => void;
}

function providerNotReady(): Error {
  return Object.assign(
    new Error(
      `${ACCOUNT_PROVIDER_NOT_READY_CODE}: account provider models are not ready `
      + '(usually not signed in, or an account switch is in flight)',
    ),
    { code: ACCOUNT_PROVIDER_NOT_READY_CODE },
  );
}

export function createHostStartOptions(ports: HostStartOptionsPorts) {
  const owner = activeOwnerScopeKey();
  const startupOwners = new WeakMap<CreateSessionOptions, ReturnType<typeof getActiveDataOwnerPushStamp>>();
  const prompts = createPersonalizationService({
    userDataDir: getUserDataDir,
    assertOwner: stamp => {
      const current = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
        || stamp.dataOwnerId !== current.dataOwnerId || stamp.ownerGeneration !== current.ownerGeneration) {
        throw new Error('PERSONALIZATION_OWNER_CHANGED');
      }
    },
    changed: (stamp, revision) => ports.personalizationChanged?.(stamp, revision),
  });
  setStartupUserPromptReader(async () => {
    const stamp = getActiveDataOwnerPushStamp();
    const check = () => {
      const current = getActiveDataOwnerPushStamp();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
        || current.dataOwnerId !== stamp.dataOwnerId || current.ownerGeneration !== stamp.ownerGeneration) {
        throw new Error('PERSONALIZATION_OWNER_CHANGED');
      }
    };
    check();
    let snapshot = prompts.inspect(stamp, check);
    if (snapshot.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
    if (!snapshot.value.initialized) snapshot = await prompts.migrate(stamp, null, check);
    check();
    if (snapshot.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
    return { userPrompt: snapshot.value.userPrompt, revision: snapshot.revision };
  });
  configureSessionModelInterfaceStorage(() => ownerScopedPath('model-interface-snapshots'));
  const worktreeRuntimeLeases = new WeakMap<object, WorktreeRuntimeLease>();
  const releaseLease = async (sessionId: string, options: CreateSessionOptions) => {
    const lease = worktreeRuntimeLeases.get(options);
    if (lease) {
      await hostWorktreeRuntimeLeases.releaseWorktreeRuntimeLease(lease).catch((error) => {
        ports.logger.warn('worktree runtime lease release postponed', { sessionId, code: (error as NodeJS.ErrnoException).code });
      });
    }
  };
  const budget = createSessionContextBudget({
    resolveContextProviderId: ports.modelContext.resolveContextProviderId,
    readSessionContextWindowBudget,
    logger: ports.logger,
  });

  async function preparePersonalization(opts: CreateSessionOptions): Promise<void> {
    const ownerCurrent = () => activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending();
    if (!ownerCurrent()) throw providerNotReady();
    if (!startupOwners.has(opts)) startupOwners.set(opts, getActiveDataOwnerPushStamp());
    if (consumesStartupUserPrompt(opts.agentKind) && opts.consumesStartupUserPrompt !== false
      && !opts.remoteHostId && (!opts.agentDeviceId || opts.agentDeviceId === 'local') && !opts.hostStartupPreferences) {
      const stamp = getActiveDataOwnerPushStamp();
      const check = () => {
        const current = getActiveDataOwnerPushStamp();
        if (!ownerCurrent() || current.dataOwnerId !== stamp.dataOwnerId || current.ownerGeneration !== stamp.ownerGeneration)
          throw providerNotReady();
      };
      let snapshot = prompts.inspect(stamp, check);
      if (snapshot.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
      if (!snapshot.value.initialized) snapshot = await prompts.migrate(stamp, null, check);
      check();
      if (snapshot.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
      opts.userPrompt = snapshot.value.userPrompt;
      opts.startupUserPromptRevision = snapshot.revision;
      opts.hostStartupPreferences = { userPrompt: opts.userPrompt, makerMemoryEnabled: opts.makerMemoryEnabled, displayReasoning: opts.displayReasoning };
      if (opts.agentKind !== 'pi' && opts[TASK_SYSTEM_PROMPT]) {
        opts.userPrompt = assembleSystemPromptSections(opts.userPrompt, [{ name: 'task', order: 0, text: opts[TASK_SYSTEM_PROMPT] }]);
      }
    }
  }

  async function prepareStartOptions(sessionId: string, opts: CreateSessionOptions): Promise<void> {
    await preparePersonalization(opts);
    const ownerCurrent = () => activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending();
    if (!ownerCurrent()) throw providerNotReady();
    if (ports.ensureProviderCatalog) {
      try { await ports.ensureProviderCatalog(); }
      catch { throw providerNotReady(); }
      if (!ownerCurrent()) throw providerNotReady();
    }
    ports.refreshModels?.();
    const agentKind = builtinAgentKindOrNull(opts.agentKind);
    freezeSessionProviderAtStart(sessionId, opts.providerId);
    const interfaceProvider = agentKind ? getActiveCatalog().providers.find(p => p.id === opts.providerId) : undefined;
    const interfaceModel = agentKind ? interfaceProvider?.models[agentKind]?.find(m => m.id === opts.model) : undefined;
    if (agentKind && interfaceProvider && interfaceModel) sessionModelInterface(sessionId, interfaceProvider.id, agentKind,
      interfaceModel, getActiveCatalog().modelRegistry,
      opts.resumeSessionId ? interfaceProvider.routing[agentKind]?.wireProtocol : undefined);

    if (agentKind && !opts.remoteHostId && !opts.agentDeviceId && ports.fastPolicies) {
      opts.fastModePolicy = ports.fastPolicies.createSubscriptionFastPolicy(sessionId, () => getSessionProvider(sessionId)
        ?? ports.modelContext.resolveContextProviderId(ports.modelContext.getSelectableCatalog(), agentKind, null, opts.model));
    }
    await budget.applySessionContextWindowBudgetToCreateOpts(sessionId, opts, getActiveCatalog());
    if (opts.agentKind === 'pi' && opts.thinkingEnabled === undefined) {
      const thinkingEnabled = getThinkingEnabledFromMemory(opts.agentKind, opts.providerId, opts.model);
      if (thinkingEnabled !== undefined) opts.thinkingEnabled = thinkingEnabled;
    }
    if (agentKind) {
      setSessionFastMode(sessionId, opts.fastMode ?? false);
      setSessionEffort(sessionId, interfaceModel
        ? resolveCompatibleSessionRuntimeEffort(interfaceModel, (opts.effort ?? null) as Parameters<typeof resolveCompatibleSessionRuntimeEffort>[1])
        : opts.effort ?? null);
    }
    if (opts.agentKind === 'codex' || opts.agentKind === 'pi') {
      opts.resolveUsagePriceVariant = registerUsagePricing(sessionId, true);
    }
    if (opts.agentKind === 'pi') {
      opts.getPriceVariant = () => (getSessionFastMode(sessionId) ? 'priority' : 'standard');
    }
    const createOpts = opts;
    const companionAuthority = await ports.companion?.prepare(sessionId, createOpts);
    if (!createOpts.remoteHostId && createOpts.workingDir) {
      const lease = await hostWorktreeRuntimeLeases.acquireWorktreeRuntimeLease(sessionId, createOpts.workingDir);
      if (lease) worktreeRuntimeLeases.set(opts, lease);
      hostPrecreatedCancellation.assertPrecreatedSessionNotCancelled(sessionId);
    }
    const hold = ports.profileHoldGeneration?.();
    await prepareProjectCheckout(sessionId, opts, () => {
      ports.assertWritable?.();
      if (hold !== ports.profileHoldGeneration?.()) throw new Error('Host profile changed');
    });
    if (!opts.imProjectQuery?.snapshot && !opts.remoteHostId && opts.workingDir) {
      const result = await prepareSharedProjectSkillLinks({ workingDir: opts.workingDir });
      for (const warning of result.warningsToReport) {
        ports.logger.warn('shared project skill link warning', { workingDir: opts.workingDir, warning });
      }
    }
    if (companionAuthority) {
      await ports.companion!.hydrate(sessionId, createOpts, companionAuthority);
      return;
    }
    if (isGroupCindyTask(sessionId)) {
      const mount = await collectGroupCollaborationSkillMount(getUserDataDir()).catch(() => null);
      if (!ownerCurrent()) throw providerNotReady();
      if (mount) opts.hostSkills = [mount];
    }
    const disabledPluginIds = [...new Set(createPluginRegistry().getDisabledRuntimePluginIds(opts.workingDir))];
    opts.vendorOptions = {
      ...(opts.vendorOptions ?? {}),
      [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: disabledPluginIds,
    };
  }

  async function onBeforeStart(context: { agentKind: string; workingDir?: string; remoteHostId?: string }): Promise<void> {
    if (context.agentKind === 'codex' && !context.remoteHostId) await ports.beforeLocalCodexSessionStart?.();
    if (context.remoteHostId || !context.workingDir) return;
    const result = await prepareSharedProjectSkillLinks({ workingDir: context.workingDir });
    for (const warning of result.warningsToReport) {
      ports.logger.warn('shared project skill link warning', { workingDir: context.workingDir, warning });
    }
    if (context.agentKind === 'codex' && result.changed) await ports.reloadCodexSkills?.(context.workingDir);
  }

  return {
    resolveConfiguredContextWindow: budget.resolveConfiguredContextWindow,
    readStoredSessionContextWindowBudget: budget.readStoredSessionContextWindowBudget,
    contextWindowBudgetChangesEffectiveWindow: budget.contextWindowBudgetChangesEffectiveWindow,
    resolveSessionContextWindowBounds: budget.resolveSessionContextWindowBounds,
    preparePersonalization,
    readStartupPromptRevision(): string | null {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) return null;
      try {
        const state = prompts.inspect(getActiveDataOwnerPushStamp(), () => {});
        return state.status === 'ready' ? state.revision : null;
      } catch {
        return null;
      }
    },
    assertStartCurrent(_sessionId: string, opts: CreateSessionOptions) {
      const stamp = startupOwners.get(opts);
      const current = getActiveDataOwnerPushStamp();
      if (!stamp || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
        || stamp.dataOwnerId !== current.dataOwnerId || stamp.ownerGeneration !== current.ownerGeneration) throw providerNotReady();
    },
    prepareStartOptions,
    onBeforeStart,
    async onStartFailed({ sessionId, options, runtimeMayBeAlive, error }: SessionStartFailureContext): Promise<void> {
      if (!runtimeMayBeAlive) await releaseLease(sessionId, options);
      await ports.companion?.failed(sessionId, error);
    },
    async onStartCleanupSucceeded(sessionId: string, options: CreateSessionOptions): Promise<void> {
      await releaseLease(sessionId, options);
    },
    async onClose(sessionId: string, options?: CreateSessionOptions): Promise<void> {
      clearUsagePricing(sessionId);
      if (options) await releaseLease(sessionId, options);
    },
  };
}
