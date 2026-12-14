import { ScheduledModelSelectionBusyError } from './modelSelectionBusyError.js';
import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { actualSourceIdForModel, connectedProvidersForAgent, effectiveSourceIdForModel, findCatalogModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import { isDisallowedPluginEngineDeviceId } from './pluginEngineSessionAdmission';
import { resolveCompatibleSessionRuntimeEffort } from './sessionRuntimeControl';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { parseSessionModelChoice } from '../localDb/sessionModelChoice';
import { throwIpcError } from '../utils/ipcValidate';
import { isIpcError } from '../../shared/ipc-errors';
import { scheduledCompanionModelWarning } from '../../shared/scheduledCompanionModel';

export interface ScheduledModelSelection {
  agentKind: EngineKind;
  agentDeviceId?: string | null;
  model: string;
  providerId: string | null;
  accountId?: string | null;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
  thinking?: boolean;
  permissionMode?: ScheduledModelBaseline['permissionMode'];
}

export type BuiltinScheduledModelSelection = Omit<ScheduledModelSelection, 'agentKind'> & {
  agentKind: AgentKind;
};

export type ScheduledModelPreferencePatch = Partial<Pick<ScheduledModelSelection,
  'model' | 'providerId' | 'effort' | 'fastMode' | 'thinking'>>;

export interface ScheduledModelSelectionLease {
  release: () => void;
  selection: ScheduledModelSelection;
}

export function createScheduledModelScope(deps: {
  read: (sessionId: string) => Promise<{
    profile: Omit<ScheduledModelSelection, 'effort'> & {
      effort: ScheduledModelSelection['effort'] | '';
    };
    baseline: string | null;
    profileRevision?: string | null;
    pendingModelChoice?: string | null;
  } | null>;
  write: (sessionId: string, baseline: ScheduledModelBaseline | null, profileRevision?: string | null, expectedBaseline?: string | null, restoredProfile?: ScheduledModelSelection) => Promise<void | boolean>;
  isBusy: (sessionId: string) => boolean;
  apply: (sessionId: string, profile: ScheduledModelSelection) => Promise<void | ScheduledModelSelection>;
  createId: () => string;
  ownerEpoch?: () => string;
  prepareBaseline?: (sessionId: string) => Promise<void>;
  recoverUnavailableBaseline?: (sessionId: string, expectedBaseline: string) => Promise<boolean>;
  resolveRestoreProfile?: (baseline: ScheduledModelBaseline) => ScheduledModelSelection;
  restorePriorTaskAccounts?: (
    sessionId: string,
    baseline: ScheduledModelBaseline,
    options?: { skipCurrentRowProvider?: boolean; restoredProfile?: ScheduledModelSelection },
  ) => Promise<void>;
  onRestoreDeferred?: (sessionId: string, error: unknown) => void;
}) {
  const assertOwner = (owner: string | undefined) => {
    if (owner !== deps.ownerEpoch?.()) throw new Error('Account changed during scheduled model selection');
  };
  const scope = {
    async begin(sessionId: string): Promise<string | undefined> {
      const owner = deps.ownerEpoch?.();
      let row = await deps.read(sessionId);
      assertOwner(owner);
      if (!row) return undefined;
      const reuseBaseline = async (existing: ScheduledModelBaseline, captured: NonNullable<typeof row>) => {
        if (existing.agentDeviceId === undefined) {
          const written = await deps.write(sessionId,
            { ...existing, agentDeviceId: captured.profile.agentDeviceId ?? null }, captured.profileRevision, captured.baseline);
          assertOwner(owner);
          if (written === false) {
            throw new ScheduledModelSelectionBusyError('Companion profile changed during baseline upgrade');
          }
        }
        return existing.scopeId;
      };
      const existing = parseScheduledModelBaseline(row.baseline);
      if (existing && !existing.pendingBotProfileVersion) return reuseBaseline(existing, row);
      const profileRevision = row.profileRevision;
      if (deps.prepareBaseline) {
        await deps.prepareBaseline(sessionId);
        assertOwner(owner);
        row = await deps.read(sessionId);
        assertOwner(owner);
        if (!row) return undefined;
      }
      if (row.profileRevision !== profileRevision) {
        throw new ScheduledModelSelectionBusyError('Companion profile changed during baseline preparation');
      }
      const prepared = parseScheduledModelBaseline(row.baseline);
      if (prepared?.pendingBotProfileVersion) {
        throw new ScheduledModelSelectionBusyError('Permanent model selection is still pending');
      }
      if (prepared) return reuseBaseline(prepared, row);
      const scopeId = deps.createId();
      const written = await deps.write(sessionId, { ...row.profile, agentDeviceId: row.profile.agentDeviceId ?? null,
        effort: row.profile.effort || null, scopeId }, profileRevision, row.baseline);
      assertOwner(owner);
      if (written === false) throw new ScheduledModelSelectionBusyError('Scheduled model selection changed before scope creation');
      return scopeId;
    },
    async restore(sessionId: string, expectedScopeId?: string): Promise<void> {
      if (deps.isBusy(sessionId)) return;
      const owner = deps.ownerEpoch?.();
      const row = await deps.read(sessionId);
      assertOwner(owner);
      const baseline = parseScheduledModelBaseline(row?.baseline);
      if (!baseline || (expectedScopeId && baseline.scopeId !== expectedScopeId)) return;
      if (baseline.pendingBotProfileVersion) return;
      const choice = parseSessionModelChoice(row?.pendingModelChoice ?? null)?.choice;
      if (choice?.kind === 'route' || choice?.kind === 'manual') return;
      const restoreProfile = deps.resolveRestoreProfile ? deps.resolveRestoreProfile(baseline) : baseline;
      let restoredProfile: void | ScheduledModelSelection;
      try {
        restoredProfile = await deps.apply(sessionId, restoreProfile);
      } catch (error) {
        assertOwner(owner);
        if (isIpcError(error) && error.code === 'MODEL_SELECTION_UNAVAILABLE' &&
          await deps.recoverUnavailableBaseline?.(sessionId, row!.baseline!)) {
          assertOwner(owner);
          await deps.restorePriorTaskAccounts?.(sessionId, baseline, { skipCurrentRowProvider: true });
          return;
        }
        throw error;
      }
      assertOwner(owner);
      const written = await deps.write(sessionId, null, row!.profileRevision, row!.baseline, restoredProfile || undefined);
      assertOwner(owner);
      if (written === false) throw new ScheduledModelSelectionBusyError('Scheduled model selection changed before scope cleanup');
      await deps.restorePriorTaskAccounts?.(sessionId, baseline, {
        ...(restoredProfile ? { restoredProfile } : {}),
      });
    },
    async restoreBeforeSend(sessionId: string): Promise<void> {
      const owner = deps.ownerEpoch?.();
      try {
        await scope.restore(sessionId);
      } catch (error) {
        if (error instanceof ScheduledModelSelectionBusyError || owner !== deps.ownerEpoch?.()) throw error;
        deps.onRestoreDeferred?.(sessionId, error);
      }
    },
  };
  return scope;
}

export async function writeScheduledModelBaselineIfProfileCurrent(
  db: { exec: (sql: string, params: unknown[]) => Promise<{ changes: number }> },
  sessionId: string,
  baseline: ScheduledModelBaseline,
  profileRevision: string | null,
  expectedBaseline: string | null = null,
): Promise<boolean> {
  const result = await db.exec(`UPDATE sessions SET scheduled_model_baseline = ?
    WHERE id = ? AND status = 'active' AND scheduled_model_baseline IS ?
      AND (SELECT json_array(p.id, p.current_version)
           FROM bot_session_links l JOIN bot_profiles p ON p.id = l.bot_id
           WHERE l.session_id = sessions.id AND l.archived_at IS NULL
             AND l.role IN ('canonical', 'group', 'channel', 'thread', 'routine') LIMIT 1) IS ?`,
  [JSON.stringify(baseline), sessionId, expectedBaseline, profileRevision]);
  return result.changes === 1;
}

export async function updateScheduledModelBaselineIfUnchanged(
  db: { exec: (sql: string, params: unknown[]) => Promise<{ changes: number }> },
  sessionId: string,
  nextBaseline: ScheduledModelBaseline,
  expectedBaseline: string,
): Promise<boolean> {
  const result = await db.exec(
    'UPDATE sessions SET scheduled_model_baseline = ? WHERE id = ? AND scheduled_model_baseline = ?',
    [JSON.stringify(nextBaseline), sessionId, expectedBaseline],
  );
  return result.changes === 1;
}

export { ScheduledModelSelectionBusyError };

export async function reconcileScheduledModelRouteBeforeBaseline(deps: {
  reconcile: () => Promise<void>;
  hasPendingRoute: () => boolean;
  hasPendingSwitch: () => boolean;
  isIdle: () => boolean;
  applyPendingSwitch: () => Promise<'applied' | 'staged' | 'failed'>;
}): Promise<void> {
  await deps.reconcile();
  if (!deps.hasPendingRoute()) return;
  if (!deps.isIdle()) {
    throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the saved companion route');
  }
  if (deps.hasPendingSwitch() && await deps.applyPendingSwitch() === 'failed') {
    throwIpcError('HARNESS_SWITCH_NOT_READY', 'Saved companion route could not be applied');
  }
  if (deps.hasPendingRoute()) {
    throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the saved companion route');
  }
}

interface ScheduledModelTarget {
  agentKind: EngineKind;
  providerId?: string | null;
  accountId?: string | null;
  agentDeviceId?: string | null;
  status: string;
  source?: string | null;
  remoteHostId?: string | null;
  orcaRole?: string | null;
  orcaRemoteLead?: string | null;
}

export function assertScheduledCompanionModelSupported(
  target: ScheduledModelTarget | null, selection: Parameters<typeof scheduledCompanionModelWarning>[1],
): void {
  const warning = scheduledCompanionModelWarning(target, selection);
  if (warning) throwIpcError('UNSUPPORTED_CAPABILITY', warning);
}

export function assertScheduledHarnessSupported(
  target: ScheduledModelTarget | null,
  agentKind: EngineKind | undefined,
  agentDeviceId?: string | null,
  providerId?: string | null,
): void {
  if (target?.status !== 'active') return;
  const changesHarness = agentKind && target.agentKind !== agentKind;
  const changesPluginEngine = agentKind === 'acp' && target.agentKind === 'acp'
    && providerId !== undefined && (target.providerId ?? null) !== (providerId ?? null);
  const changesDevice = agentDeviceId !== undefined && agentDeviceId !== (target.agentDeviceId ?? null);
  if (!changesHarness && !changesDevice && !changesPluginEngine) return;
  if (target.remoteHostId) {
    throwIpcError('SSH_HARNESS_SWITCH_UNSUPPORTED', 'SSH automation targets must keep their current Harness');
  }
  if (target.agentKind === 'acp' || agentKind === 'acp') {
    if (target.agentKind === 'acp' && isDisallowedPluginEngineDeviceId(target.agentDeviceId)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This plugin engine task location cannot be used for scheduled tasks');
    }
    if (agentKind === 'acp' && isDisallowedPluginEngineDeviceId(agentDeviceId)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This plugin engine location cannot be used for scheduled tasks');
    }
  }
}

function scheduledModelProviderId(
  selection: BuiltinScheduledModelSelection,
  providers: ProviderView[],
): string | null {
  return selection.providerId ??
    effectiveSourceIdForModel(providers, null, selection.model, selection.agentKind) ??
    actualSourceIdForModel(providers, null, selection.model, selection.agentKind);
}

export function resolveScheduledModelSelection(
  selection: ScheduledModelSelection,
  providers: ProviderView[],
): BuiltinScheduledModelSelection {
  if (selection.agentKind === 'acp') {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engines are not resolved through the built-in catalog');
  }
  const builtinSelection: BuiltinScheduledModelSelection = { ...selection, agentKind: selection.agentKind };
  const providerId = scheduledModelProviderId(builtinSelection, providers);
  const connected = connectedProvidersForAgent(providers, builtinSelection.agentKind);
  const provider = connected.find((candidate) => candidate.id === providerId);
  const model = findCatalogModel(provider, builtinSelection.model, builtinSelection.agentKind, { exact: true });
  if (model?.availability === 'requires_payment') {
    throwIpcError('INVALID_PARAMS', `Scheduled model "${builtinSelection.model}" requires payment from provider "${providerId ?? 'default'}"`);
  }
  const candidates = provider ? [provider] : providerId === null ? connected : [];
  if (!model && candidates.some(candidate => candidate.subscriptionReadUnavailable && !candidate.removed)) {
    throwIpcError('MODEL_CATALOG_UNCONFIRMED', 'The model list could not be confirmed. The saved model selection has been kept.');
  }
  if (!provider || !model ||
    !isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', `Scheduled model "${builtinSelection.model}" is unavailable from provider "${providerId ?? 'default'}"`);
  }
  return {
    ...builtinSelection,
    providerId,
    effort: resolveCompatibleSessionRuntimeEffort(model, builtinSelection.effort),
    fastMode: model.supportsFastMode === true && (builtinSelection.fastMode !== 'ultrafast' || (builtinSelection.agentKind === 'codex' && model.supportsUltrafastMode === true)) ? builtinSelection.fastMode : false,
  };
}

export async function resolveScheduledModelSelectionWithRefresh(
  selection: ScheduledModelSelection,
  deps: {
    readProviders: () => Promise<ProviderView[]>;
    refreshProvider: (providerId: string) => Promise<unknown>;
    assertCurrent: () => void;
  },
): Promise<BuiltinScheduledModelSelection> {
  if (selection.agentKind === 'acp') {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engines are not resolved through the built-in catalog');
  }
  const builtinSelection: BuiltinScheduledModelSelection = { ...selection, agentKind: selection.agentKind };
  let providers = await deps.readProviders();
  deps.assertCurrent();
  const providerId = scheduledModelProviderId(builtinSelection, providers);
  const candidates = connectedProvidersForAgent(providers, builtinSelection.agentKind).filter(provider =>
    (providerId === null || provider.id === providerId) && !provider.removed &&
    provider.subscriptionAccountPool === 'openai' &&
    !findCatalogModel(provider, builtinSelection.model, builtinSelection.agentKind, { exact: true }));
  if (candidates.length) {
    await Promise.all(candidates.map(async provider => {
      try { await deps.refreshProvider(provider.id); } catch { deps.assertCurrent(); }
    }));
    deps.assertCurrent();
    providers = await deps.readProviders();
    deps.assertCurrent();
  }
  return resolveScheduledModelSelection(builtinSelection, providers);
}

export function createScheduledModelSelectionResolver(deps: {
  readRemoteProviders: (deviceId: string, agent: AgentKind, model: string, providerId: string | null) => Promise<ProviderView[]>;
  readSshCodexProviders: (hostId: string) => Promise<ProviderView[]>;
  resolveLocalSelection: (selection: BuiltinScheduledModelSelection) => Promise<ScheduledModelSelection>;
  resolvePluginEngineSelection?: (selection: ScheduledModelSelection) => Promise<ScheduledModelSelection>;
}) {
  return async (selection: ScheduledModelSelection, target?: ScheduledModelTarget | null): Promise<ScheduledModelSelection> => {
    if (selection.agentKind === 'acp') {
      const agentDeviceId = selection.agentDeviceId === undefined
        ? (target?.agentDeviceId ?? null)
        : (selection.agentDeviceId || null);
      if (isDisallowedPluginEngineDeviceId(agentDeviceId)) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'This plugin engine location cannot be used for scheduled tasks');
      }
      if (!deps.resolvePluginEngineSelection) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engines are not available here');
      }
      return deps.resolvePluginEngineSelection({ ...selection, agentDeviceId, fastMode: false });
    }
    const builtinSelection: BuiltinScheduledModelSelection = { ...selection, agentKind: selection.agentKind };
    if (target?.remoteHostId && builtinSelection.agentKind === 'codex') {
      return resolveScheduledModelSelection(builtinSelection, await deps.readSshCodexProviders(target.remoteHostId));
    }
    const agentDeviceId = builtinSelection.agentDeviceId === undefined
      ? target?.agentDeviceId : builtinSelection.agentDeviceId;
    if (agentDeviceId && !target?.remoteHostId) {
      const providers = await deps.readRemoteProviders(
        agentDeviceId, builtinSelection.agentKind, builtinSelection.model, builtinSelection.providerId,
      );
      return resolveScheduledModelSelection(builtinSelection, providers);
    }
    return deps.resolveLocalSelection(builtinSelection);
  };
}

export async function applyScheduledModelSelection(
  selection: ScheduledModelSelection,
  deps: {
    getTarget: () => Promise<ScheduledModelTarget | null>;
    isBusy: () => boolean;
    resolveSelection: (selection: ScheduledModelSelection, target?: ScheduledModelTarget | null) => Promise<ScheduledModelSelection>;
    switchHarness: (selection: ScheduledModelSelection) => Promise<{ engineReady: boolean; retryPending?: boolean; bootstrapError?: string }>;
    applyModel: (selection: ScheduledModelSelection) => Promise<void>;
  },
): Promise<ScheduledModelSelection> {
  const target = await deps.getTarget();
  if (!target || target.status === 'archived' || target.status === 'deleted') {
    return selection;
  }
  if (deps.isBusy()) throw new ScheduledModelSelectionBusyError('Scheduled model selection waits for the current turn');
  assertScheduledHarnessSupported(target, selection.agentKind, selection.agentDeviceId, selection.providerId);
  const rawResolved = await deps.resolveSelection({ ...selection,
    ...(selection.agentKind === 'acp' ? { fastMode: false } : {}),
    ...(selection.agentDeviceId === undefined && target.agentDeviceId !== undefined
      ? { agentDeviceId: target.agentDeviceId } : {}),
  }, target);
  const resolved: ScheduledModelSelection = rawResolved.agentDeviceId
    ? { ...rawResolved, accountId: undefined }
    : rawResolved;
  const changesDevice = (target.agentDeviceId ?? null) !== (resolved.agentDeviceId ?? null);
  const changesPluginEngine = target.agentKind === 'acp' && resolved.agentKind === 'acp'
    && (target.providerId ?? null) !== (resolved.providerId ?? null);
  const targetAccountId = target.accountId ?? null;
  const changesAccount = !resolved.agentDeviceId
    && resolved.accountId !== undefined
    && ((target.providerId ?? null) !== (resolved.providerId ?? null)
      || targetAccountId !== resolved.accountId);
  const needsSwitch = target.agentKind !== resolved.agentKind
    || changesDevice
    || changesPluginEngine
    || changesAccount;
  if (needsSwitch) {
    const { agentDeviceId: _location, ...harnessSelection } = resolved;
    const result = await deps.switchHarness(changesDevice ? resolved : harnessSelection);
    if (!result.engineReady || result.retryPending) {
      const bootstrapError = !result.retryPending && typeof result.bootstrapError === 'string'
        ? result.bootstrapError.trim() : '';
      if (bootstrapError) throw new Error(bootstrapError);
      throwIpcError('HARNESS_SWITCH_NOT_READY', 'Scheduled Harness switch did not become ready');
    }
  }
  if (!needsSwitch || resolved.agentKind !== 'acp') {
    await deps.applyModel(resolved);
  }
  return resolved;
}

export async function runScheduledModelSelectionUnderLock(
  sessionId: string,
  selection: ScheduledModelSelection,
  deps: {
    takeOverVisibleSession: (sessionId: string) => Promise<void>;
    restorePendingSwitch?: (sessionId: string) => Promise<void>;
    hasUserPendingSwitch: (sessionId: string) => boolean;
    restoreArchivedSession: (sessionId: string, signal?: AbortSignal) => Promise<void>;
    reconcileBotModelRoute: (sessionId: string) => Promise<void>;
    applyPendingAgentSwitchIfIdle: (sessionId: string, signal?: AbortSignal) => Promise<void>;
    replayPendingContextWindowBudget: (sessionId: string) => Promise<void>;
    beginScheduledModelScope: (sessionId: string) => Promise<unknown>;
    applyScheduledProfile: (
      sessionId: string,
      selection: ScheduledModelSelection,
      signal?: AbortSignal,
      assertModelCurrent?: () => void,
    ) => Promise<ScheduledModelSelection>;
    runProviderGroupBeforeSend: (sessionId: string, signal?: AbortSignal) => Promise<boolean>;
    prepareUnhealthySessionForSend: (sessionId: string) => Promise<boolean>;
    readSessionRouteSnapshot: (sessionId: string) => Promise<{
      agentKind: EngineKind;
      model?: string | null;
      providerId?: string | null;
      agentDeviceId?: string | null;
    } | null>;
  },
  options?: {
    signal?: AbortSignal;
    assertModelCurrent?: () => void;
  },
): Promise<ScheduledModelSelection> {
  const signal = options?.signal;
  await deps.takeOverVisibleSession(sessionId);
  signal?.throwIfAborted();
  await deps.restorePendingSwitch?.(sessionId);
  if (!signal?.aborted && deps.hasUserPendingSwitch(sessionId)) {
    await deps.restoreArchivedSession(sessionId, signal);
  }
  await deps.reconcileBotModelRoute(sessionId);
  await deps.applyPendingAgentSwitchIfIdle(sessionId, signal);
  await deps.replayPendingContextWindowBudget(sessionId);
  signal?.throwIfAborted();
  await deps.beginScheduledModelScope(sessionId);
  let resolvedSelection = await deps.applyScheduledProfile(
    sessionId,
    selection,
    signal,
    options?.assertModelCurrent,
  );
  const providerGroupChecked = signal?.aborted
    ? false
    : await deps.runProviderGroupBeforeSend(sessionId, signal);
  const recovered = signal?.aborted
    ? false
    : await deps.prepareUnhealthySessionForSend(sessionId);
  if (recovered || providerGroupChecked) {
    const row = await deps.readSessionRouteSnapshot(sessionId);
    if (!row) throw new Error('The task route changed');
    if (row.model === resolvedSelection.model && row.agentKind === resolvedSelection.agentKind) {
      const nextDeviceId = row.agentDeviceId ?? null;
      const deviceChanged = nextDeviceId !== (resolvedSelection.agentDeviceId ?? null);
      const nextProviderId = deviceChanged
        ? (row.providerId ?? null)
        : (row.providerId ?? resolvedSelection.providerId);
      if (deviceChanged || nextProviderId !== resolvedSelection.providerId) {
        resolvedSelection = {
          ...resolvedSelection,
          providerId: nextProviderId,
          agentDeviceId: nextDeviceId,
        };
      }
    }
  }
  signal?.throwIfAborted();
  return resolvedSelection;
}
