import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { ProviderView } from '@cindy/model-providers';
import { dbToMakerEngineKind, makerToDbEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import {
  modelGroupAutoSwitchFor,
  modelGroupCandidateKey,
  type ModelGroupSessionBindingView,
} from '../../../desktop/src/shared/modelGroups.js';
import type { ModelPricingCatalog } from '../../../desktop/src/shared/regionalMoney.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import {
  isDeviceLinkInvoke,
  readDeviceLinkModelSelectionOrigin,
  runOutsideDeviceLinkInvokeContext,
} from '../../../desktop/src/main/device-link/invoke-context.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { getSessionRowSnapshot, getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { isSendToSessionLockHeldByCurrentCall, withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { claudeSource, codexSource, subscriptionAccountUsageWindows } from '../../../desktop/src/main/menubar/collect.js';
import type { MenubarWindowInput } from '../../../desktop/src/main/menubar/snapshot.js';
import {
  recordFailedSessionRuntimeFallbackCandidate,
  type SessionRuntimeProfile,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import type { ModelGroupRecovery } from '../../../desktop/src/main/maker-ipc/sessionRuntimeFallback.js';
import {
  describeModelGroupTurnSwitchCause,
  type RunModelGroupBeforeSendSessionRow,
} from '../../../desktop/src/main/model-groups/applyTurnRouting.js';
import {
  createAutoUsageProfileStore,
  readLocalAutoUsageSamples,
} from '../../../desktop/src/main/model-groups/autoUsageProfile.js';
import {
  createModelGroupHandlers,
  type ModelGroupAccountRecovery,
  type ModelGroupHandlersPorts,
} from '../../../desktop/src/main/model-groups/handlersCore.js';
import { scopedWindowApplies, type ModelGroupLocalSubscriptionQuota } from '../../../desktop/src/main/model-groups/resolver.js';
import { resolveModelGroupWithRemoteRecheck } from '../../../desktop/src/main/model-groups/remoteRecheckCore.js';
import type { ModelGroupRouteNotePorts } from '../../../desktop/src/main/model-groups/routeNote.js';
import { createModelGroupRuntime, type ModelGroupRuntimePorts } from '../../../desktop/src/main/model-groups/runtimeCore.js';
import {
  bindModelGroupSession,
  isModelGroupSessionBound,
  peekModelGroupSessionBinding,
  projectModelGroupSessionBinding,
  readActiveModelGroupBindingForDispatch,
  readModelGroupBindingForDispatch,
  readModelGroupSessionBindingRevision,
  readScheduledBaselineModelGroupState,
  subscribeModelGroupSessionBindings,
} from '../../../desktop/src/main/model-groups/sessionBindings.js';
import type { BoundScheduleModelGroupRequest } from '../../../desktop/src/main/model-groups/boundScheduleRouting.js';
import { createModelGroupSessionStart } from '../../../desktop/src/main/model-groups/sessionStart.js';
import { recordRouteSourceFailure } from '../../../desktop/src/main/model-groups/sourceCooldown.js';
import { recordModelGroupStartFailure } from '../../../desktop/src/main/model-groups/startRetry.js';
import {
  registerActiveModelGroupBindingReader,
  registerModelGroupStartBridge,
  type ActiveModelGroupBindingReader,
} from '../../../desktop/src/main/model-groups/startBridge.js';
import { readModelGroupsConfigForSelected } from '../../../desktop/src/main/model-groups/store.js';
import {
  isModelGroupRecoverySource,
  type ModelGroupSwitchOfferSessionRow,
} from '../../../desktop/src/main/model-groups/switchOffer.js';
import type {
  ModelGroupTurnDecisionSwitch,
  ModelGroupTurnSwitchNoteDetail,
} from '../../../desktop/src/main/model-groups/turnRouting.js';
import { createAuxiliaryRouteRefs } from '../../../desktop/src/main/utility-model/auxiliaryRouteRefsCore.js';

import { providerGroupBindingMatchesLocation } from '../../../desktop/src/shared/providerGroup.js';
import { quotaWindowsScheduleState } from '../../../desktop/src/main/provider-group/usage.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { bindSessionSubscriptionAccount, readSessionBoundSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/taskAccount.js';
import { bindSessionPluginEngineAccount, readSessionBoundPluginEngineAccount } from '../../../desktop/src/main/plugin-engine-accounts/runtime.js';
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import { readClaudeSubscriptionUsageSnapshot } from '../../../desktop/src/main/usageBroadcasterCore.js';
import { readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.js';
import { readHostCodexAccountUsage } from './codexAccountUsageCore.js';

const log = createLogger('host-model-groups');

function modelGroupWindows(windows: readonly MenubarWindowInput[]) {
  return windows.map(({ usedPercent, resetsAtMs, windowMinutes }) =>
    ({ usedPercent, resetAtMs: resetsAtMs, windowMs: windowMinutes * 60_000 }));
}

export async function readLocalSubscriptionQuota(
  view: ProviderView,
  accountId: string | undefined,
  now: number,
  model: string,
  reservePercent = 0,
): Promise<ModelGroupLocalSubscriptionQuota | null> {
  const ref = resolveSubscriptionPoolProvider(view.id);
  if (!ref || ref.apiKey) return null;
  const modelName = view.models['claude-code']?.find((entry) => entry.id === model)?.name ?? model;
  const applicableWindows = (windows: readonly MenubarWindowInput[]) => modelGroupWindows(windows.filter(
    (window) => window.kind !== 'scoped' || !window.label || scopedWindowApplies(window.label, model, modelName),
  ));
  const pool = await readDefaultSubscriptionPoolView(view.id, { localView: true });
  const wholePool = !accountId && pool.accounts.length > 1;
  const soleAccount = pool.accounts.length === 1 || (!accountId && !pool.configured);
  const members = pool.accounts.filter(account => !accountId || account.id === accountId);
  const eligible = members.filter(account => !account.paused && (account.status === 'ready' || account.status === 'limited'));
  if (eligible.length === 0 && (pool.configured || accountId)) return { available: false, credits: false };

  const readStandalone = async (): Promise<ModelGroupLocalSubscriptionQuota | null> => {
    if (ref.kind === 'anthropic') {
      if (ref.providerId !== 'anthropic' || (accountId && accountId !== 'default')) return null;
      const snapshot = await readClaudeSubscriptionUsageSnapshot();
      return snapshot ? { credits: false, windows: applicableWindows(claudeSource(view, snapshot, now).windows) } : null;
    }
    const snapshot = await readHostCodexAccountUsage(view.id);
    if (!snapshot) return null;
    const usage = codexSource(view, snapshot, now, model);
    return {
      credits: usage.creditsUnlimited || (usage.credits ?? 0) > 0, windows: modelGroupWindows(usage.windows),
      ...(soleAccount ? { soleAccount: true } : {}),
    };
  };
  if (eligible.length === 0) return readStandalone();

  const choices = await Promise.all(eligible.map(async account => {
    const windows = applicableWindows(subscriptionAccountUsageWindows(ref.kind, account.usage, now, model));
    const credits = account.usage?.codex?.credits;
    const balance = credits?.balance == null ? Number.NaN : Number(credits.balance);
    const fact = !account.apiKey && !account.usage && account.id === ref.ownAccount ? await readStandalone() : null;
    const quota = fact ?? {
      windows,
      ...(soleAccount ? { soleAccount: true as const } : {}),
      credits: !account.apiKey && (credits?.unlimited === true
        || (credits?.hasCredits === true && (!Number.isFinite(balance) || balance > 0))),
    };
    return { quota, state: quotaWindowsScheduleState(quota.windows ?? [], now) };
  }));
  const aboveReserve = choices.filter(({ state }) => reservePercent <= 0
    || (!state.limited && (state.minWindowLeft == null || state.minWindowLeft > reservePercent)));
  const quota = (aboveReserve.find(choice => !choice.state.limited)
    ?? aboveReserve.find(choice => choice.quota.credits)
    ?? choices.reduce((earliest, choice) =>
      (choice.state.resetAtMs ?? Infinity) < (earliest.state.resetAtMs ?? Infinity) ? choice : earliest)).quota;
  return wholePool ? { ...quota, credits: false } : quota;
}

export function readHostModelGroupTaskAccount(
  sessionId: string,
  providerId: string,
  nativeSessionId?: string | null,
): string | undefined {
  return pluginEngineKeyFromProviderId(providerId)
    ? readSessionBoundPluginEngineAccount(sessionId, providerId, nativeSessionId)
    : readSessionBoundSubscriptionAccount(sessionId, providerId, nativeSessionId);
}

export interface HostModelGroupsPorts extends ModelGroupAccountRecovery {
  listProviderViews(): Promise<ProviderView[]>;
  listLocalAgents(): readonly string[];
  runningSessions: ModelGroupRuntimePorts['runningSessions'];
  readPricing(): Promise<{ gateway: ModelPricingCatalog | null; reference: ModelPricingCatalog | null }>;
  createDbMessage(sessionId: string, body: Record<string, unknown>): Promise<unknown>;
  readPendingSessionTarget?: ModelGroupHandlersPorts['readPendingSessionTarget'];
  markPendingModelGroupPick?: ModelGroupHandlersPorts['markPendingModelGroupPick'];
  onBindingChanged?(sessionId: string): void;
  readProviderGroupBinding?(sessionId: string): { providerId: string; memberKey: string; groupDeviceId?: string | null } | null;
  getSelfDeviceId?(): string | null;
  isProfileHeld(): boolean;
  profileHoldGeneration(): number;
}

function parseCreatedAtMs(value: unknown): number | null {
  const at = value instanceof Date
    ? value.getTime()
    : typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Date.parse(value)
        : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

async function readUserMessageAt(sessionId: string, clientId: string): Promise<number | null> {
  const [row] = await getDbClient().drizzle.select({ createdAt: messages.createdAt }).from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), eq(messages.role, 'user')))
    .limit(1);
  return parseCreatedAtMs(row?.createdAt);
}

export function createHostModelGroups(ports: HostModelGroupsPorts) {
  const locale = () => Intl.DateTimeFormat().resolvedOptions().locale;
  const i18n = createMainI18n(() => [locale()]);

  async function readSwitchOfferSessionRow(sessionId: string): Promise<ModelGroupSwitchOfferSessionRow | null> {
    const [row] = await getDbClient().drizzle.select({
      source: sessions.source,
      agentKind: sessions.agentKind,
      providerId: sessions.providerId,
      model: sessions.model,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
      contextTokens: sessions.contextTokens,
      scheduledModelBaseline: sessions.scheduledModelBaseline,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!row) return null;
    return {
      source: row.source,
      agentKind: row.agentKind,
      providerId: row.providerId,
      model: row.model,
      effort: row.effort,
      fastMode: row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true,
      agentDeviceId: row.agentDeviceId,
      remoteHostId: row.remoteHostId,
      contextTokens: row.contextTokens,
      scheduledModelBaseline: row.scheduledModelBaseline,
    };
  }

  async function readBeforeSendSessionRow(sessionId: string): Promise<RunModelGroupBeforeSendSessionRow | null> {
    const [row] = await getDbClient().drizzle.select({
      source: sessions.source,
      agentKind: sessions.agentKind,
      providerId: sessions.providerId,
      model: sessions.model,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
      sdkSessionId: sessions.sdkSessionId,
      lastTurnEndedAt: sessions.lastTurnEndedAt,
      contextTokens: sessions.contextTokens,
      contextWindow: sessions.contextWindow,
      scheduledModelBaseline: sessions.scheduledModelBaseline,
      permissionMode: sessions.permissionMode,
    }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!row) return null;
    return {
      source: row.source,
      agentKind: row.agentKind,
      providerId: row.providerId,
      model: row.model,
      effort: row.effort,
      fastMode: row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true,
      agentDeviceId: row.agentDeviceId,
      remoteHostId: row.remoteHostId,
      sdkSessionId: row.sdkSessionId,
      lastTurnEndedAt: row.lastTurnEndedAt,
      contextTokens: row.contextTokens,
      contextWindow: row.contextWindow,
      scheduledModelBaseline: row.scheduledModelBaseline,
      permissionMode: row.permissionMode,
    };
  }

  const autoUsageProfileStore = createAutoUsageProfileStore({
    scope: () => activeOwnerScopeKey(),
    readSamples: (sinceMs, nowMs) => readLocalAutoUsageSamples(sinceMs, nowMs),
  });

  const runtime = createModelGroupRuntime({
    readSourceDisableOverrides: () => readModelDisableOverrides(),
    scope: () => activeOwnerScopeKey(),
    localViews: () => ports.listProviderViews(),
    localAgents: () => ports.listLocalAgents(),
    localPluginEngineAvailable: () => false,
    harnessInstalled: async (agent, agentDeviceId) => {
      if (agentDeviceId) return false;
      const makerAgent = agent === 'cc' ? 'claude-code' : agent;
      return ports.listLocalAgents().includes(makerAgent);
    },
    quotaWindows: async () => new Map(),
    localSubscriptionQuota: (view, accountId, now, _quota, model, reservePercent) =>
      readLocalSubscriptionQuota(view, accountId, now, model, reservePercent).catch(() => null),
    usageProfile: (options) => (options?.dryRun ? autoUsageProfileStore.readForPreview(200) : autoUsageProfileStore.peek()),
    runningSessions: () => ports.runningSessions(),
    onCommitPick: (candidate) => autoUsageProfileStore.recordPick(candidate),
    onDispose: () => autoUsageProfileStore.dispose(),
    pricing: () => ports.readPricing(),
    readSession: readSwitchOfferSessionRow,
    taskAccount: readHostModelGroupTaskAccount,
    isShared: () => false,
    hasGoal: async () => false,
  });

  const routeNotePorts: ModelGroupRouteNotePorts = {
    async sessionExists(sessionId) {
      return !!(await getSessionRowSnapshotStrict(sessionId));
    },
    async firstUserMessageAt(sessionId) {
      const [row] = await getDbClient().drizzle.select({ createdAt: messages.createdAt }).from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user')))
        .orderBy(asc(messages.createdAt)).limit(1);
      return parseCreatedAtMs(row?.createdAt);
    },
    async createNote(sessionId, row) {
      await ports.createDbMessage(sessionId, {
        clientId: row.clientId,
        role: 'assistant',
        content: '',
        agentMeta: { pluginModelRoute: row.note },
        ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
      });
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  const handlers = createModelGroupHandlers({
    runtime: () => runtime,
    isProfileHeld: () => ports.isProfileHeld(),
    isDeviceLink: () => isDeviceLinkInvoke(),
    deviceLinkOrigin: () => readDeviceLinkModelSelectionOrigin(),
    withSelectionLock: (sessionId, work) => {
      const owner = activeOwnerScopeKey();
      const db = getCurrentDbClientSnapshot();
      const generation = ports.profileHoldGeneration();
      const assertCurrent = () => {
        if (!db || db !== getCurrentDbClientSnapshot() || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()
          || ports.isProfileHeld() || generation !== ports.profileHoldGeneration() || !isSendToSessionLockHeldByCurrentCall(sessionId)) {
          throwIpcError('PRECONDITION_FAILED', 'Host session selection is no longer current');
        }
      };
      return withSendToSessionLock(sessionId, () => {
        assertCurrent();
        return work(assertCurrent);
      });
    },
    readSessionTarget: (sessionId) => getSessionRowSnapshot(sessionId),
    readTaskAccount: readHostModelGroupTaskAccount,
    hasLiveSession: id => ports.hasLiveSession(id),
    rebuildForAccountChange: (id, check) => ports.rebuildForAccountChange(id, check),
    pinLocalSource: (sessionId, { providerId, accountId, ...options }) => {
      if (!accountId || !options.replace) return false;
      const bind = pluginEngineKeyFromProviderId(providerId) ? bindSessionPluginEngineAccount : bindSessionSubscriptionAccount;
      return bind(sessionId, providerId, accountId, options);
    },
    readPendingSessionTarget: (sessionId) => ports.readPendingSessionTarget?.(sessionId) ?? null,
    markPendingModelGroupPick: (sessionId, pickedKey) => ports.markPendingModelGroupPick?.(sessionId, pickedKey),
    routeNotePorts,
  });

  const sessionStart = createModelGroupSessionStart({
    resolve: (request, limits) => runtime.resolver.resolve(request, limits),
    resolveForStart: (request, limits) => resolveModelGroupWithRemoteRecheck(runtime, request, limits),
    discardDecision: id => runtime.resolver.discard(id),
    commit: (decisionId) => {
      try {
        runtime.resolver.commit(decisionId);
      } catch (error) {
        log.warn('model group start commit failed', { error: String(error) });
      }
    },
    bind: (sessionId, selection, pickedKey, options) => bindModelGroupSession(sessionId, selection, pickedKey, Date.now(), options),
    isBound: (...args) => isModelGroupSessionBound(...args),
    bindingRevision: sessionId => readModelGroupSessionBindingRevision(sessionId),
    recordFailure: (target, options) => recordModelGroupStartFailure(activeOwnerScopeKey(), target, options),
    writeNote: (sessionId, note, { clientId, anchorClientId }) => {
      void (async () => {
        const userAt = await readUserMessageAt(sessionId, anchorClientId).catch(() => null);
        await ports.createDbMessage(sessionId, {
          clientId,
          role: 'assistant',
          content: '',
          agentMeta: { pluginModelRoute: note },
          ...(userAt !== null ? { createdAt: userAt + 1 } : {}),
        });
      })().catch((error: unknown) => log.warn('model group start note failed', { sessionId, error: String(error) }));
    },
    t: (key, values) => i18n.t(key).replace(/\{\{(\w+)\}\}/g, (match, name: string) => String(values?.[name] ?? match)),
    locale,
    locationName: () => i18n.t('bots.cloud.unknownDevice' as never) as string,
    now: () => Date.now(),
    createToken: () => randomUUID(),
  });

  const auxRefs = createAuxiliaryRouteRefs({
    resolveLocalRoute: (request) => runtime.resolver.resolve(request),
    mayResolve: () => !ports.isProfileHeld(),
  });

  const readActiveBinding: ActiveModelGroupBindingReader = async (sessionId, row) => {
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: false }).catch(() => undefined);
    if (!row.providerId || !row.model
      || (row.agentKind !== 'cc' && row.agentKind !== 'codex' && row.agentKind !== 'pi' && row.agentKind !== 'acp')) {
      return null;
    }
    const scheduledState = readScheduledBaselineModelGroupState(row.scheduledModelBaseline);
    if (scheduledState.active) {
      return scheduledState.selection ? { selection: scheduledState.selection } : null;
    }
    const binding = await readActiveModelGroupBindingForDispatch(sessionId, row);
    if (binding) return binding;
    const groupBinding = ports.readProviderGroupBinding?.(sessionId);
    if (
      groupBinding
      && providerGroupBindingMatchesLocation(
        groupBinding,
        { agentDeviceId: row.agentDeviceId ?? null, providerId: row.providerId },
        ports.getSelfDeviceId?.() ?? null,
      )
    ) {
      const originDeviceId = groupBinding.groupDeviceId ?? null;
      if (originDeviceId !== (row.agentDeviceId ?? null) || groupBinding.providerId !== row.providerId) {
        const originBinding = await readActiveModelGroupBindingForDispatch(sessionId, {
          ...row,
          providerId: groupBinding.providerId,
          agentDeviceId: originDeviceId,
        });
        if (originBinding) return originBinding;
      }
    }
    return null;
  };

  registerModelGroupStartBridge({
    resolve: (request) => runtime.resolver.resolve(request),
    commit: (decisionId) => runtime.resolver.commit(decisionId),
    refresh: () => runtime.refreshAutoModelGroupRoutes({ waitRemote: false }),
    prepare: sessionStart.prepare,
    discard: sessionStart.discard,
    retrySharedAcp: sessionStart.retrySharedAcp,
    retryNext: sessionStart.retryNext,
    isBound: sessionStart.isBound,
    attach: sessionStart.attach,
    dispatched: sessionStart.dispatched,
  });
  registerActiveModelGroupBindingReader(readActiveBinding);

  const offBindingChanged = subscribeModelGroupSessionBindings((sessionId) => {
    ports.onBindingChanged?.(sessionId);
  });

  function projectBinding(
    sessionId: string,
    target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; sdkSessionId?: string | null },
  ): ModelGroupSessionBindingView | null {
    try {
      const binding = peekModelGroupSessionBinding(sessionId);
      if (!binding) return null;
      return projectModelGroupSessionBinding({
        binding,
        config: readModelGroupsConfigForSelected(),
        current: target,
        includeAlignment: !isDeviceLinkInvoke(),
        readTaskAccount: (providerId) => readHostModelGroupTaskAccount(sessionId, providerId, target.sdkSessionId),
        pending: ports.readPendingSessionTarget?.(sessionId) ?? null,
      });
    } catch {
      return null;
    }
  }

  async function readAutoSwitchMode(
    sessionId: string,
    createOpts?: { agentKind?: string | null; providerId?: string | null; model?: string | null },
  ): Promise<'enabled' | 'disabled' | null> {
    try {
      const row = await getSessionRowSnapshot(sessionId);
      if (!row || !isModelGroupRecoverySource(row.source)) return null;
      const scheduledState = readScheduledBaselineModelGroupState(row.scheduledModelBaseline);
      if (scheduledState.active) {
        if (!scheduledState.selection) return null;
        await runtime.refreshAutoModelGroupRoutes({ waitRemote: false }).catch(() => undefined);
        return modelGroupAutoSwitchFor(readModelGroupsConfigForSelected(), scheduledState.selection)
          ? 'enabled'
          : 'disabled';
      }
      const binding = await readModelGroupBindingForDispatch(sessionId);
      if (!binding) return null;
      const project = () => projectModelGroupSessionBinding({
        binding,
        config: readModelGroupsConfigForSelected(),
        current: {
          agentKind: row.agentKind ?? createOpts?.agentKind ?? null,
          providerId: row.providerId ?? createOpts?.providerId ?? null,
          model: row.model ?? createOpts?.model ?? null,
          agentDeviceId: row.agentDeviceId ?? null,
        },
        readTaskAccount: (providerId) => readHostModelGroupTaskAccount(sessionId, providerId),
        pending: ports.readPendingSessionTarget?.(sessionId) ?? null,
      });
      let projected = project();
      if (!projected) {
        await runtime.refreshAutoModelGroupRoutes({ waitRemote: true }).catch(() => undefined);
        projected = project();
      }
      if (!projected) return null;
      return projected.autoSwitch ? 'enabled' : 'disabled';
    } catch {
      return null;
    }
  }

  async function readFallbackCandidate(
    sessionId: string,
    current: SessionRuntimeProfile,
    visited: readonly string[],
    recovery: ModelGroupRecovery,
    generation: number,
  ) {
    const row = await getSessionRowSnapshot(sessionId);
    const currentProviderId = current.providerId;
    if (!row || !isModelGroupRecoverySource(row.source) || !currentProviderId) return null;
    const scheduledState = readScheduledBaselineModelGroupState(row.scheduledModelBaseline);
    const binding = scheduledState.active
      ? (scheduledState.selection ? { selection: scheduledState.selection, fromScheduledBaseline: true as const } : null)
      : await readModelGroupBindingForDispatch(sessionId);
    if (!binding) return null;
    const excluded = new Set(visited.map((key) => key.replace(/^claude-code\u0000/, 'cc\u0000')));

    const offer = await runOutsideDeviceLinkInvokeContext(() => runtime.readModelGroupRecoveryOffer(sessionId, {
      visited: excluded,
      ...recovery,
      ...('fromScheduledBaseline' in binding ? { overrideSelection: binding.selection } : {}),
      recordUnavailable: (candidate) => {
        if (candidate.agentKind !== 'acp') {
          recordFailedSessionRuntimeFallbackCandidate(sessionId, generation, {
            ...current,
            agentKind: dbToMakerEngineKind(candidate.agentKind),
            providerId: candidate.providerId,
            model: candidate.model,
            agentDeviceId: candidate.agentDeviceId ?? null,
          });
        }
        if (recovery.manual || recovery.excludeCurrentModel) return;
        const scope = activeOwnerScopeKey();
        if (recovery.connectionUnreachable) {
          recordRouteSourceFailure(scope, candidate, 'connection', { providerWide: true });
        } else if (recovery.accountUnavailable) {
          recordRouteSourceFailure(scope, candidate, 'connection');
        } else {
          recordRouteSourceFailure(scope, candidate, 'model');
        }
      },
      current: {
        agentKind: makerToDbEngineKind(current.agentKind),
        providerId: currentProviderId,
        model: current.model,
        agentDeviceId: current.agentDeviceId ?? null,
        effort: current.effort,
        fastMode: current.fastMode,
      },
    }));

    if (
      !offer
      || offer.agentDeviceId
      || offer.agentKind === 'acp'
      || (
        dbToMakerEngineKind(offer.agentKind) === current.agentKind
        && offer.providerId === current.providerId
        && offer.model === current.model
        && (offer.agentDeviceId ?? null) === (current.agentDeviceId ?? null)
      )
    ) {
      return { candidate: null };
    }

    const fromScheduledBaseline = 'fromScheduledBaseline' in binding;
    return {
      candidate: {
        agentKind: dbToMakerEngineKind(offer.agentKind),
        model: offer.model,
        providerId: offer.providerId,
        agentDeviceId: null,
        effort: (offer.effort as SessionRuntimeProfile['effort']) ?? null,
        fastMode: offer.fastMode ?? false,
      },
      labels: { from: offer.fromLabel ?? current.model, to: `${offer.modelName} · ${offer.sourceName}` },
      ...(fromScheduledBaseline
        ? { scheduledModelSwitch: true }
        : {
            bindCommittedRoute: (profile: SessionRuntimeProfile) => {
              if (profile.providerId) {
                bindModelGroupSession(sessionId, binding.selection, modelGroupCandidateKey({
                  agentKind: makerToDbEngineKind(profile.agentKind),
                  model: profile.model,
                  providerId: profile.providerId,
                  agentDeviceId: profile.agentDeviceId || undefined,
                }));
              }
            },
          }),
    };
  }

  function describeTurnSwitchCause(cause: ModelGroupTurnDecisionSwitch['cause'], detail?: ModelGroupTurnSwitchNoteDetail): string {
    return describeModelGroupTurnSwitchCause(
      (key) => i18n.t(key as never) as string,
      cause,
      detail,
    );
  }

  function commitTurnRoutePick(decisionId: string): void {
    runtime.resolver.commit(decisionId);
  }

  function resolveBoundScheduleModelGroup(request: BoundScheduleModelGroupRequest) {
    return runtime.resolveBoundScheduleModelGroup(
      request,
      async (sessionId, permanentTarget) =>
        (await readActiveModelGroupBindingForDispatch(sessionId, permanentTarget))?.selection ?? null,
    );
  }

  return {
    handlers,
    sessionStart,
    readActiveBinding,
    refresh: () => runtime.refreshAutoModelGroupRoutes({ waitRemote: false }),
    projectBinding,
    readAutoSwitchMode,
    readFallbackCandidate,
    readBeforeSendSessionRow,
    async isChannelBoundSourceDisabled(sessionId: string): Promise<boolean> {
      const row = await readBeforeSendSessionRow(sessionId);
      if (!row || row.scheduledModelBaseline || !row.providerId || !row.model
        || (row.agentKind !== 'cc' && row.agentKind !== 'codex' && row.agentKind !== 'pi' && row.agentKind !== 'acp')) return false;
      return runtime.isBoundSourceDisabled(sessionId, {
        ...row, agentKind: row.agentKind, providerId: row.providerId, model: row.model,
      });
    },
    evaluateTurnRouting: runtime.evaluateTurnRouting,
    resolveBoundScheduleModelGroup,
    pickModelGroupRoute: runtime.pickModelGroupRoute,
    describeTurnSwitchCause,
    commitTurnRoutePick,
    expandAuxiliaryRouteRef: auxRefs.expandAuxiliaryRouteRef,
    localRouteCandidatesInPickOrder: (routeId: string) => auxRefs.localRouteCandidatesInPickOrder(routeId),
    subagentRouteMembers: (routeId: string) =>
      auxRefs.localRouteCandidatesInPickOrder(routeId)
        .filter((candidate) => candidate.agentKind === 'cc')
        .map((candidate) => ({ providerId: candidate.providerId, model: candidate.model })),
    resetForOwner() {
      auxRefs.clear();
      runtime.dispose();
    },
    dispose() {
      offBindingChanged();
      registerModelGroupStartBridge(null);
      registerActiveModelGroupBindingReader(null);
      auxRefs.clear();
      runtime.dispose();
    },
  };
}

export type HostModelGroups = ReturnType<typeof createHostModelGroups>;
