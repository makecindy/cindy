import { ScheduledModelSelectionBusyError } from './modelSelectionBusyError.js';
import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { redactDiagnosticText } from '@cindy/maker-shared/diagnostic-events';
import { BUNDLED_CATALOG, LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID, actualSourceIdForModel, connectedProvidersForAgent, effectiveSourceIdForModel, findCatalogModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import { isDisallowedPluginEngineDeviceId } from './pluginEngineSessionAdmission';
import { resolveCompatibleSessionRuntimeEffort } from './sessionRuntimeControl';
import { isNoopScheduledModelBaseline, normalizeScheduledBaselineModelGroupId, parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { parseSessionModelChoice } from '../localDb/sessionModelChoice';
import { throwIpcError } from '../utils/ipcValidate';
import { isIpcError } from '../../shared/ipc-errors';
import { fastModeToStorage } from '@cindy/maker-shared';
import { makerToDbEngineKind } from '../../shared/agentKindConversion';
import { scheduledCompanionModelWarning } from '../../shared/scheduledCompanionModel';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement';
import { parsePluginEngineProviderId } from '../../shared/pluginEngineProviderId';
import type { PluginEngineView } from '../../shared/pluginEngines';

export interface ScheduledModelSelection {
  agentKind: EngineKind;
  agentDeviceId?: string | null;
  model: string;
  providerId: string | null;
  accountId?: string | null;
  modelGroupId?: string;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
  thinking?: boolean;
  permissionMode?: ScheduledModelBaseline['permissionMode'];
}

const scheduledModelSelectionFailureReasons = {
  'switch-failed': 'model switch failed',
  'switch-unsupported': 'the runtime does not support switching to this model',
  superseded: 'the selection was superseded',
  'context-window-confirmation': 'the context window change requires confirmation',
} as const;

type ScheduledModelSelectionFailureReason = keyof typeof scheduledModelSelectionFailureReasons;

const plainSelectionIdentifier = /^[a-z0-9][a-z0-9._-]*$/i;
const namespacedSelectionModel = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?$/i;
const xaiAccountSelectionSource = /^xai~[a-z0-9][a-z0-9_-]*$/i;
const catalogConfirmedSelections = new WeakSet<Pick<ScheduledModelSelection, 'model' | 'providerId'>>();
const runtimeConfirmedSources = new WeakSet<Pick<ScheduledModelSelection, 'model' | 'providerId'>>();
const credentialBoundary = /[._:/@~-]/g;
const knownSelectionCredential = /(?:^|[^a-z0-9])(?:gh[pousr]_|github_pat_|xox[abposr]-|hf_[a-z0-9]{20,}|npm_[a-z0-9]{36}|glpat-[a-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{16,}|gsk_[a-z0-9]{52}|xai-[a-z0-9]{80})/;

function hasOpaqueSelectionSegment(value: string): boolean {
  for (const segment of value.split(credentialBoundary)) {
    if (segment.length >= 32 || /^[a-f0-9]{24,}$/i.test(segment)) return true;
    if (segment.length >= 24 && (segment.match(/[0-9]/g)?.length ?? 0) >= 4) return true;
    if (segment.length >= 20 && isMixedCaseWithDigits(segment)) return true;
  }
  return value.split(/[.:/@~]/).some(segment =>
    segment.length >= 32 && isMixedCaseWithDigits(segment));
}

function isMixedCaseWithDigits(value: string): boolean {
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
}

function isCompactJwt(value: string): boolean {
  const encrypted = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?=$|[^A-Za-z0-9_-])/.exec(value);
  const signed = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*(?=$|[^A-Za-z0-9_-])/.exec(value);
  const segments = encrypted ?? signed;
  if (!segments) return false;
  try {
    const header: unknown = JSON.parse(Buffer.from(segments[1]!, 'base64url').toString('utf8'));
    return typeof header === 'object' && header !== null && 'alg' in header &&
      typeof header.alg === 'string' && header.alg.length > 0 &&
      (signed !== null || ('enc' in header && typeof header.enc === 'string' && header.enc.length > 0));
  } catch {
    return false;
  }
}

function containsDiagnosticCredential(value: string, normalized: string): boolean {
  return isCompactJwt(value) || redactDiagnosticText(value, 96) !== value ||
    (normalized !== value && redactDiagnosticText(normalized, 96) !== normalized);
}

function safeSelectionIdentifier(value: string, confirmed: boolean): boolean {
  if (value.length > 96 || /abort/i.test(value)) return false;
  const normalized = value.toLowerCase();
  if (knownSelectionCredential.test(normalized) || containsDiagnosticCredential(value, normalized)) return false;
  for (const boundary of value.matchAll(credentialBoundary)) {
    const start = boundary.index + 1;
    if (containsDiagnosticCredential(value.slice(start), normalized.slice(start))) return false;
  }
  return confirmed || !hasOpaqueSelectionSegment(value);
}

function displayScheduledModel(model: string, catalogConfirmed: boolean): string {
  const confirmed = catalogConfirmed || BUNDLED_CATALOG.modelRegistry?.models.some(entry => entry.id === model) === true;
  if (!safeSelectionIdentifier(model, confirmed)) return '[redacted]';
  if (plainSelectionIdentifier.test(model)) return model;
  return namespacedSelectionModel.test(model) && confirmed ? model : '[redacted]';
}

function displayScheduledSource(providerId: string | null, runtimeConfirmed: boolean): string {
  if (providerId === null) return 'default';
  if (!safeSelectionIdentifier(providerId, runtimeConfirmed)) return '[redacted]';
  if (plainSelectionIdentifier.test(providerId) || providerId === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID) {
    return providerId;
  }
  const plugin = parsePluginEngineProviderId(providerId);
  if (!plugin) return '[redacted]';
  const host = plugin.hostProviderId;
  return host === undefined || host === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID ||
    plainSelectionIdentifier.test(host) || xaiAccountSelectionSource.test(host) ? providerId : '[redacted]';
}

export function formatScheduledModelSelectionFailure(
  model: string,
  providerId: string | null,
  reason: ScheduledModelSelectionFailureReason,
  catalogConfirmed = false,
  runtimeConfirmed = false,
): string {
  return `Scheduled model selection could not be applied (model: ${displayScheduledModel(model, catalogConfirmed)}, source: ${displayScheduledSource(providerId, runtimeConfirmed)}; reason: ${scheduledModelSelectionFailureReasons[reason]})`;
}

export class ScheduledModelSelectionApplyError extends Error {
  constructor(
    selection: Pick<ScheduledModelSelection, 'model' | 'providerId'>,
    reason: ScheduledModelSelectionFailureReason,
    catalogConfirmed = false,
  ) {
    super(formatScheduledModelSelectionFailure(
      selection.model, selection.providerId, reason,
      catalogConfirmed || catalogConfirmedSelections.has(selection),
      runtimeConfirmedSources.has(selection),
    ));
  }
}

export function recordScheduledBoundByokModel(
  selection: ScheduledModelSelection,
  engines: readonly PluginEngineView[],
): ScheduledModelSelection {
  const provider = parsePluginEngineProviderId(selection.providerId);
  if (selection.agentKind !== 'acp' || selection.agentDeviceId || !provider?.hostProviderId?.startsWith('byok-')) return selection;
  const engine = engines.find(candidate => candidate.key === provider.engineKey);
  if (engine?.boundByokModels?.[provider.hostProviderId]?.includes(selection.model)) {
    catalogConfirmedSelections.add(selection);
    runtimeConfirmedSources.add(selection);
  }
  return selection;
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
  clearNoop?: (sessionId: string, raw: string, baseline: ScheduledModelBaseline) => Promise<boolean>;
  bindingMatchesBaseline?: (
    sessionId: string,
    baseline: ScheduledModelBaseline,
    profile: { agentKind: string; providerId: string | null; model: string; agentDeviceId?: string | null },
  ) => boolean;
  reconcileBinding?: (
    sessionId: string,
    baseline: ScheduledModelBaseline,
    profile: { agentKind: string; providerId: string | null; model: string; agentDeviceId?: string | null },
  ) => void | boolean | Promise<void | boolean>;
  recoverCommittedBinding?: (
    sessionId: string,
    baseline: ScheduledModelBaseline,
    rawBaseline: string,
    profile: { agentKind: string; providerId: string | null; model: string; agentDeviceId?: string | null },
  ) => void | boolean | Promise<void | boolean>;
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
    async begin(sessionId: string, options?: { modelGroupId?: string | null }): Promise<string | undefined> {
      const owner = deps.ownerEpoch?.();
      let row = await deps.read(sessionId);
      assertOwner(owner);
      if (!row) return undefined;
      const hasModelGroupOption = options !== undefined && options.modelGroupId !== undefined;
      const normalizedModelGroupId = hasModelGroupOption
        ? (options.modelGroupId === null ? undefined : (normalizeScheduledBaselineModelGroupId(options.modelGroupId) ?? undefined))
        : undefined;
      const reuseBaseline = async (existing: ScheduledModelBaseline, captured: NonNullable<typeof row>) => {
        const needsDeviceUpgrade = existing.agentDeviceId === undefined;
        const needsModelGroupUpdate = hasModelGroupOption && existing.modelGroupId !== normalizedModelGroupId;
        if (needsDeviceUpgrade || needsModelGroupUpdate) {
          const { modelGroupId: _existingGroupId, ...rest } = existing;
          const nextGroupId = hasModelGroupOption ? normalizedModelGroupId : existing.modelGroupId;
          const nextBaseline: ScheduledModelBaseline = {
            ...rest,
            agentDeviceId: existing.agentDeviceId === undefined ? (captured.profile.agentDeviceId ?? null) : existing.agentDeviceId,
            ...(nextGroupId ? { modelGroupId: nextGroupId } : {}),
          };
          const written = await deps.write(sessionId, nextBaseline, captured.profileRevision, captured.baseline);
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
      const written = await deps.write(sessionId, {
        ...row.profile,
        agentDeviceId: row.profile.agentDeviceId ?? null,
        effort: row.profile.effort || null,
        ...(normalizedModelGroupId ? { modelGroupId: normalizedModelGroupId } : {}),
        scopeId,
      }, profileRevision, row.baseline);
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
      const pendingChoice = parseSessionModelChoice(row?.pendingModelChoice ?? null)?.choice;
      if (row && !pendingChoice && deps.recoverCommittedBinding) {
        const recovered = await deps.recoverCommittedBinding(sessionId, baseline, row.baseline!, row.profile);
        assertOwner(owner);
        if (recovered === true) return;
      }
      if (row && !pendingChoice && deps.reconcileBinding) {
        const reconciled = await deps.reconcileBinding(sessionId, baseline, row.profile);
        assertOwner(owner);
        if (reconciled === false) {
          throw new ScheduledModelSelectionBusyError('Model group binding changed before restoration');
        }
      }
      if (row && deps.clearNoop && isNoopScheduledModelBaseline(baseline, row.profile)) {
        if (deps.bindingMatchesBaseline?.(sessionId, baseline, row.profile) === false) return;
        const cleared = await deps.clearNoop(sessionId, row.baseline!, baseline);
        assertOwner(owner);
        if (!cleared) throw new ScheduledModelSelectionBusyError('Scheduled model selection changed before scope cleanup');
        return;
      }
      if (pendingChoice?.kind === 'route' || pendingChoice?.kind === 'manual') return;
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

export function retargetScheduledModelBaseline(
  baseline: ScheduledModelBaseline,
  target: {
    agentKind: ScheduledModelBaseline['agentKind'];
    providerId: string;
    model: string;
    agentDeviceId: string | null;
    accountId?: string;
  },
  slotOf: (providerId: string) => string | null,
): ScheduledModelBaseline {
  let priorTaskAccounts = baseline.priorTaskAccounts ? { ...baseline.priorTaskAccounts } : undefined;
  const providerSlot = slotOf(target.providerId);
  if (priorTaskAccounts && providerSlot && !target.agentDeviceId) {
    for (const key of Object.keys(priorTaskAccounts)) {
      if (slotOf(key) !== providerSlot) continue;
      if (target.accountId) priorTaskAccounts[key] = target.accountId;
      else delete priorTaskAccounts[key];
    }
  }
  if (priorTaskAccounts && Object.keys(priorTaskAccounts).length === 0) priorTaskAccounts = undefined;
  return {
    ...baseline,
    agentKind: target.agentKind,
    providerId: target.providerId,
    model: target.model,
    ...(priorTaskAccounts ? { priorTaskAccounts } : { priorTaskAccounts: undefined }),
    ...(target.agentDeviceId !== undefined ? { agentDeviceId: target.agentDeviceId } : {}),
    ...(target.accountId !== undefined ? { accountId: target.accountId } : { accountId: null }),
  };
}

export async function clearNoopScheduledModelBaseline(
  db: { exec: (sql: string, params: unknown[]) => Promise<{ changes: number }> },
  sessionId: string,
  raw: string,
  baseline: ScheduledModelBaseline,
): Promise<boolean> {
  const { changes } = await db.exec(`UPDATE sessions SET scheduled_model_baseline = NULL
    WHERE id = ? AND status = 'active' AND scheduled_model_baseline = ?
      AND agent_kind = ? AND agent_device_id IS ? AND model = ? AND provider_id IS ?
      AND NULLIF(effort, '') IS ? AND fast_mode = ? AND (? IS NULL OR permission_mode = ?)`,
  [sessionId, raw, makerToDbEngineKind(baseline.agentKind), baseline.agentDeviceId, baseline.model,
    baseline.providerId, baseline.effort, fastModeToStorage(baseline.fastMode),
    baseline.permissionMode ?? null, baseline.permissionMode ?? null]);
  return changes === 1;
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
  const resolved: BuiltinScheduledModelSelection = {
    ...builtinSelection,
    providerId,
    effort: resolveCompatibleSessionRuntimeEffort(model, builtinSelection.effort),
    fastMode: model.supportsFastMode === true && (builtinSelection.fastMode !== 'ultrafast' || (builtinSelection.agentKind === 'codex' && model.supportsUltrafastMode === true)) ? builtinSelection.fastMode : false,
  };
  if (model.id === resolved.model) catalogConfirmedSelections.add(resolved);
  runtimeConfirmedSources.add(resolved);
  return resolved;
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
  if (resolved !== rawResolved && catalogConfirmedSelections.has(rawResolved)) catalogConfirmedSelections.add(resolved);
  if (resolved !== rawResolved && runtimeConfirmedSources.has(rawResolved)) runtimeConfirmedSources.add(resolved);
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

export function reconcileResolvedSelectionRoute(
  resolvedSelection: ScheduledModelSelection,
  row: { agentKind?: string | null; model?: string | null; providerId?: string | null; agentDeviceId?: string | null },
  toEngineKind: (dbKind: string | null | undefined) => EngineKind,
): ScheduledModelSelection {
  if (row.model !== resolvedSelection.model || toEngineKind(row.agentKind) !== resolvedSelection.agentKind) {
    return resolvedSelection;
  }
  const nextDeviceId = row.agentDeviceId ?? null;
  const deviceChanged = nextDeviceId !== (resolvedSelection.agentDeviceId ?? null);
  const nextProviderId = deviceChanged ? (row.providerId ?? null) : (row.providerId ?? resolvedSelection.providerId);
  if (!deviceChanged && nextProviderId === resolvedSelection.providerId) {
    return resolvedSelection;
  }
  return {
    ...resolvedSelection,
    providerId: nextProviderId,
    agentDeviceId: nextDeviceId,
  };
}

export function localAccountBindingSlot(providerId: string | null | undefined): string | null {
  if (!providerId) return null;
  const pluginKey = pluginEngineKeyFromProviderId(providerId);
  if (pluginKey) return `acp:${pluginKey}`;
  const subRef = resolveSubscriptionPoolProvider(providerId);
  return subRef ? `sub:${subRef.kind}` : null;
}
