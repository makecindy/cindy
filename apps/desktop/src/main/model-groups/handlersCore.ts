import type { TaskAccountBindingOptions } from './taskAccountRestore.js';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import type { StoredSessionModelChoice } from '../localDb/sessionModelChoice.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import {
  MODEL_GROUP_LIMITS,
  SOURCE_ROUTE_METADATA_FIELDS,
  modelGroupAccountId,
  modelGroupAgentDeviceId,
  modelGroupCandidateKey,
  findModelGroupRoute,
  modelGroupResolveResultForRemote,
  modelGroupsConfigForRemote,
  modelGroupSelectionForOwner,
  normalizeModelGroupsConfig,
  sanitizeModelGroupRouteNote,
  sanitizeModelGroupSelection,
  type ModelGroupsConfig,
  type ModelGroupGetOptions,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupSourceRouteEdit,
} from '../../shared/modelGroups.js';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { isClaudeQuotaShare, isOpenAiQuotaShare, type ProviderShareInsights } from '../../shared/providerShareInsights.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { createLogger } from '../logger.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readModelGroupDecisions } from './decisionLog.js';
import { assertModelGroupsCallerCore } from './remoteAccessCore.js';
import { resolveModelGroupWithRemoteRecheck } from './remoteRecheckCore.js';
import { acceptModelGroupRouteNote, type ModelGroupRouteNotePorts } from './routeNote.js';
import type { ModelGroupRuntime } from './runtimeCore.js';
import {
  persistAppliedModelGroupBinding,
  projectModelGroupSessionBinding,
  readModelGroupSessionBinding,
  sanitizeModelGroupDeferredChoice,
  targetMatchesPickedKey,
  unbindModelGroupSession,
  type ModelGroupSessionTarget,
  type PendingModelGroupTarget,
} from './sessionBindings.js';
import {
  MODEL_GROUPS_KEPT_FIELDS,
  commitModelGroupsConfig,
  inspectModelGroupsRevision,
  readLocalModelGroupsSnapshot,
  readModelGroupsConfig,
  readModelGroupsConfigForSelected,
  writeModelGroupsConfig,
} from './store.js';

export interface ModelGroupAccountRecovery {
  hasLiveSession(sessionId: string): boolean;
  rebuildForAccountChange(sessionId: string, assertCurrent: () => void): Promise<void>;
}

export interface ModelGroupHandlersPorts {
  runtime(): ModelGroupRuntime;
  isDeviceLink(): boolean;
  isProfileHeld?(): boolean;
  deviceLinkOrigin(): 'owner' | 'scoped' | undefined;
  readSessionTarget(sessionId: string): Promise<(ModelGroupSessionTarget & { source?: string | null }) | null>;
  readTaskAccount(sessionId: string, providerId: string, nativeSessionId?: string | null): string | undefined;
  readPendingSessionTarget?(sessionId: string): PendingModelGroupTarget | null;
  onGroupSelected?(sessionId: string): Promise<void>;
  markPendingModelGroupPick?(sessionId: string, pickedKey: string): void;
  withSelectionLock?<T>(sessionId: string, work: (assertCurrent: () => void) => Promise<T>): Promise<T>;
  readSessionModelChoice?(sessionId: string): Promise<StoredSessionModelChoice | null>;
  saveDeferredRouteChoice?(sessionId: string, selection: ModelGroupSelection, options: NonNullable<ReturnType<typeof sanitizeModelGroupDeferredChoice>>): Promise<void>;
  cancelDeferredRouteChoice?(sessionId: string, beforeMutation?: () => Promise<void>,
    replacement?: { expected: string; publish: () => boolean }): Promise<boolean>;
  pinLocalSource?(sessionId: string, route: TaskAccountBindingOptions & {
    providerId: string; accountId?: string;
  }): Promise<boolean> | boolean;
  routeNotePorts: ModelGroupRouteNotePorts;
}

const log = createLogger('model-groups:handlers');

function sessionIdOf(value: Record<string, unknown>): string {
  const sessionId = value.sessionId;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) {
    throwIpcError('INVALID_PARAMS', 'sessionId is required');
  }
  return sessionId;
}

function normalizeTargetAgentKind(kind: string | null | undefined): 'cc' | 'codex' | 'pi' | 'acp' | null {
  if (kind === 'cc' || kind === 'claude-code') return 'cc';
  if (kind === 'codex' || kind === 'pi' || kind === 'acp') return kind;
  return null;
}

function resolveLocalAccounts(
  sessionId: string,
  route: { agentKind: 'cc' | 'codex' | 'pi' | 'acp'; providerId: string; agentDeviceId?: string; accountId?: string },
  current: ModelGroupSessionTarget | null,
  readTaskAccount: ModelGroupHandlersPorts['readTaskAccount'],
): { boundAccountId?: string; currentAccountId?: string | null } {
  const requested = { boundAccountId: route.accountId, currentAccountId: current?.accountId };
  if (route.agentDeviceId || !route.accountId) return requested;
  if (!current || current.status === 'deleted' || current.remoteHostId || current.agentDeviceId) {
    return requested;
  }
  if (normalizeTargetAgentKind(current.agentKind) !== route.agentKind || current.providerId !== route.providerId) {
    return requested;
  }
  const nativeSessionId = current.sdkSessionId || null;
  if (!nativeSessionId) {
    if (route.agentKind !== 'acp' || current.accountId != null) return requested;
    return { ...requested, currentAccountId: readTaskAccount(sessionId, route.providerId) };
  }
  const liveAccountId = readTaskAccount(sessionId, route.providerId, nativeSessionId);
  if (liveAccountId && liveAccountId !== route.accountId) {
    log.warn('reconciled model group session binding to active native account', {
      sessionId,
      providerId: route.providerId,
      requestedAccountId: route.accountId,
      liveAccountId,
    });
    return { boundAccountId: liveAccountId, currentAccountId: liveAccountId };
  }
  return { ...requested, currentAccountId: liveAccountId ?? current.accountId };
}

function parseModelGroupsUpdate(raw: unknown) {
  if (!raw || typeof raw !== 'object') throwIpcError('INVALID_PARAMS', 'model groups config must be an object');
  const value = raw as Record<string, unknown>;
  const edits = 'sourceRouteEdits' in value ? value.sourceRouteEdits : undefined;
  if (edits !== undefined && (!Array.isArray(edits) || !edits.every(edit =>
    edit && typeof edit.id === 'string' && (['metadata', 'members', 'remove', 'order'].includes(edit.change)
      || (edit.change === 'setting' && typeof edit.key === 'string' && ['off', 'weight', 'tier', 'allowCredits'].includes(edit.field)))
    && (edit.metadataFields === undefined || (Array.isArray(edit.metadataFields)
      && edit.metadataFields.every((key: unknown) => SOURCE_ROUTE_METADATA_FIELDS.some(field => field === key))))))) {
    throwIpcError('INVALID_PARAMS', 'invalid source route edits');
  }
  return {
    config: normalizeModelGroupsConfig(value),
    keep: MODEL_GROUPS_KEPT_FIELDS.filter((key) => !Object.hasOwn(value, key)),
    edits: edits as ModelGroupSourceRouteEdit[] | undefined,
  };
}

type SharedQuotaAccounts = NonNullable<ModelGroupResolveResult['sharedQuotaAccounts']>;
type ReadSharedQuota = (shareId: string, providerId: string) => ProviderShareInsights | null;

function withSharedQuotaAccounts(result: ModelGroupResolveResult, read: ReadSharedQuota): ModelGroupResolveResult {
  const sharedQuotaAccounts: SharedQuotaAccounts = {};
  const seen = new Set<string>();
  const now = Date.now();
  let remainingBytes = 256 * 1024 - 32;
  for (const { agentDeviceId, providerId, why } of result.trace) {
    if (!agentDeviceId || why === 'off' || seen.has(agentDeviceId)
      || !(isOpenAiQuotaShare(providerId) || isClaudeQuotaShare(providerId))) continue;
    seen.add(agentDeviceId);
    const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
    if (!shareId) continue;
    const view = read(shareId, providerId);
    if (!view?.capabilities.quota || view.status.quota !== 'ready' || !view.quota) continue;
    const accounts: SharedQuotaAccounts[string] = [];
    let bytes = Buffer.byteLength(JSON.stringify(agentDeviceId)) + 4;
    for (const { state, windows, balance, capacityTier } of view.quota.accounts) {
      const account = {
        state,
        ...(capacityTier ? { capacityTier } : {}),
        windows: state === 'ready' && !balance
          ? windows.filter(window => window.resetsAt === null || window.resetsAt > now)
          : [],
      };
      bytes += Buffer.byteLength(JSON.stringify(account)) + 1;
      if (bytes > remainingBytes) break;
      accounts.push(account);
    }
    if (bytes > remainingBytes) continue;
    remainingBytes -= bytes;
    sharedQuotaAccounts[agentDeviceId] = accounts;
  }
  return Object.keys(sharedQuotaAccounts).length ? { ...result, sharedQuotaAccounts } : result;
}

export function createModelGroupHandlers(ports: ModelGroupHandlersPorts & (ModelGroupAccountRecovery | { pinLocalSource?: never })) {
  const assertCaller = (assertLocal?: () => void) =>
    assertModelGroupsCallerCore({
      isDeviceLink: () => ports.isDeviceLink(),
      origin: () => ports.deviceLinkOrigin(),
      assertLocal,
    });

  const assertLocalOnly = (assertLocal?: () => void) => {
    if (ports.isDeviceLink()) {
      throwIpcError('PRECONDITION_FAILED', 'this model groups operation is local-only');
    }
    assertLocal?.();
  };

  const remoteSafeSelection = (raw: unknown) => {
    const selection = sanitizeModelGroupSelection(raw);
    return selection && ports.isDeviceLink() ? modelGroupSelectionForOwner(selection) : selection;
  };

  const withSelectionLock = <T>(sessionId: string, work: (assertCurrent: () => void) => Promise<T>) =>
    ports.withSelectionLock ? ports.withSelectionLock(sessionId, work) : work(() => {});
  const detachSession = (sessionId: string, beforeMutation?: () => Promise<void>) => withSelectionLock(sessionId, async (assertCurrent) => {
    const guard = async () => {
      assertCurrent();
      await beforeMutation?.();
      assertCurrent();
    };
    const canceled = ports.cancelDeferredRouteChoice
      ? await ports.cancelDeferredRouteChoice(sessionId, guard)
      : await guard();
    assertCurrent();
    const unbound = unbindModelGroupSession(sessionId, undefined, { pendingChoiceChanged: canceled === true, throwOnFailure: true });
    return { ok: true, unbound: unbound || canceled === true };
  });

  function alignmentRequest(raw: unknown, assertLocal?: () => void) {
    assertLocalOnly(assertLocal);
    const request = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    if (typeof request.routeId !== 'string' || !request.routeId || request.routeId.length > MODEL_GROUP_LIMITS.id) {
      throwIpcError('INVALID_PARAMS', 'routeId is required');
    }
    return { routeId: request.routeId, planId: request.planId, activityWindow: request.activityWindow };
  }

  function alignmentActivityWindow(value: unknown) {
    if (value === undefined || value === '1' || value === '3' || value === '7') return value;
    throwIpcError('INVALID_PARAMS', 'activityWindow must be 1, 3 or 7 days');
  }

  function alignmentPlanId(value: unknown): string {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throwIpcError('INVALID_PARAMS', 'planId is required');
    return value;
  }

  const alignment = () => ports.runtime().alignment(
    sessionId => ports.readPendingSessionTarget?.(sessionId) ?? null,
    () => ports.isProfileHeld?.() === true,
  );

  return {
    async get(rawOptions?: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const remoteCaller = ports.isDeviceLink();
      const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions as Record<string, unknown> : null;
      const includeSourceRoutes = opts?.includeSourceRoutes === true;
      const getOptions: ModelGroupGetOptions = includeSourceRoutes ? { includeSourceRoutes: true } : {};
      const runtime = ports.runtime();
      const waitRemote = !remoteCaller || includeSourceRoutes;
      await runtime.refreshAutoModelGroupRoutes({
        waitRemote,
        ...(waitRemote ? { preferCachedRemote: true } : {}),
      });
      if (remoteCaller) return modelGroupsConfigForRemote(readModelGroupsConfig(), getOptions);
      const autoModelPriorities = await runtime.autoModelPriorities();
      const localConfig = readLocalModelGroupsSnapshot();
      return autoModelPriorities ? { ...localConfig, autoModelPriorities } : localConfig;
    },

    set(raw: unknown, assertLocal?: () => void) {
      assertLocalOnly(assertLocal);
      const update = parseModelGroupsUpdate(raw);
      const scope = captureDataOwnerBroadcastScope();
      const notify = () => {
        if (scope.ownerStamp?.dataOwnerId && isDataOwnerBroadcastScopeCurrent(scope)) {
          try {
            tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {}, scope.ownerStamp);
          } catch {
            log.warn('failed to notify remote devices of a local route change');
          }
        }
      };
      const expectedRevision = (raw as ModelGroupsConfig).localRevision;
      if (expectedRevision !== undefined) {
        if (!expectedRevision) throwIpcError('PRECONDITION_FAILED', 'smart routing is unreadable');
        return commitModelGroupsConfig(update.config, update.keep, update.edits, {
          expectedRevision,
          assertCurrent: () => {
            if (!isDataOwnerBroadcastScopeCurrent(scope) || ports.isProfileHeld?.()) throwIpcError('OWNER_CHANGED', 'smart routing owner changed');
          },
        }).then(({ config, revision }) => {
          notify();
          return { ...config, localRevision: revision };
        });
      }
      const saved = writeModelGroupsConfig(update.config, update.keep, update.edits);
      notify();
      return saved;
    },

    async readForSettings() {
      if (inspectModelGroupsRevision() === null) return null;
      const runtime = ports.runtime();
      await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
      const autoModelPriorities = await runtime.autoModelPriorities();
      const revision = inspectModelGroupsRevision();
      if (revision === null) return null;
      const config = readModelGroupsConfig();
      return { revision, config: autoModelPriorities ? { ...config, autoModelPriorities } : config };
    },

    async saveForSettings(raw: unknown, options: { expectedRevision: string; assertCurrent(): void }) {
      const update = parseModelGroupsUpdate(raw);
      const saved = await commitModelGroupsConfig(update.config, update.keep, update.edits, options);
      const autoModelPriorities = await ports.runtime().autoModelPriorities();
      return autoModelPriorities ? { ...saved, config: { ...saved.config, autoModelPriorities } } : saved;
    },

    async resolve(raw: unknown, assertLocal?: () => void, readSharedQuota?: ReadSharedQuota) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const selection = remoteSafeSelection(value.selection);
      if (!selection) throwIpcError('INVALID_PARAMS', 'model group selection is required');
      const context = value.context && typeof value.context === 'object' ? value.context as Record<string, unknown> : null;
      const rawLocation = value.location && typeof value.location === 'object' ? value.location as Record<string, unknown> : null;
      const locationId = rawLocation
        ? rawLocation.agentDeviceId === null || rawLocation.agentDeviceId === undefined ? null : modelGroupAgentDeviceId(rawLocation.agentDeviceId)
        : null;
      if (rawLocation && rawLocation.agentDeviceId !== null && rawLocation.agentDeviceId !== undefined && !locationId) {
        throwIpcError('INVALID_PARAMS', 'model group location is invalid');
      }
      const sshHostId = typeof value.sshHostId === 'string' && value.sshHostId.trim() && value.sshHostId.trim().length <= 256
        ? value.sshHostId.trim()
        : undefined;
      const remote = ports.isDeviceLink();
      const request: ModelGroupResolveRequest = {
        selection,
        dryRun: value.dryRun === true,
        ...(value.cachedQuota === true ? { cachedQuota: true } : {}),
        ...(value.passiveQuota === true ? { passiveQuota: true } : {}),
        ...(context ? { context: {
          ...(context.hasImages === true ? { hasImages: true } : {}),
          ...(typeof context.effort === 'string' && /^[a-z]{1,32}$/.test(context.effort) ? { effort: context.effort } : {}),
          ...(context.fastMode === true || context.fastMode === 'ultrafast' ? { fastMode: context.fastMode } : {}),
          ...(context.taskEffort === true ? { taskEffort: true } : {}),
        } } : {}),
        ...(rawLocation ? { location: { agentDeviceId: locationId } } : {}),
        ...(value.remoteInvocableOnly === true ? { remoteInvocableOnly: true } : {}),
        ...(sshHostId ? { sshHostId } : {}),
      };
      const previewScope = remote && request.dryRun && request.passiveQuota && readSharedQuota
        ? captureDataOwnerBroadcastScope() : null;
      const runtime = ports.runtime();
      let result = await resolveModelGroupWithRemoteRecheck(runtime, request);
      if (result.outcome === 'missing') {
        await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
        result = await runtime.resolver.resolve(request);
      }
      if (value.existingSession === true && ports.saveDeferredRouteChoice) result.supportsDeferredSessionSelection = true;
      if (!remote) return result;
      const response = modelGroupResolveResultForRemote(result);
      return previewScope && readSharedQuota && isDataOwnerBroadcastScopeCurrent(previewScope)
        ? withSharedQuotaAccounts(response, readSharedQuota) : response;
    },

    commit(decisionId: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      if (typeof decisionId !== 'string' || decisionId.length > 64) {
        throwIpcError('INVALID_PARAMS', 'decisionId is required');
      }
      return ports.runtime().resolver.commit(decisionId);
    },

    async bindSession(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const sessionId = sessionIdOf(value);
      if (value.selection === null) {
        await detachSession(sessionId);
        return;
      }
      const selection = remoteSafeSelection(value.selection);
      const deferredChoice = sanitizeModelGroupDeferredChoice(value.deferSelection);
      if (deferredChoice && ports.saveDeferredRouteChoice) {
        if (!selection) throwIpcError('INVALID_PARAMS', 'model group selection is required');
        return withSelectionLock(sessionId, async (assertCurrent) => {
          const current = await ports.readSessionTarget(sessionId);
          assertCurrent();
          if (!current || current.status === 'deleted') {
            throwIpcError('NOT_FOUND', 'Task not found');
          }
          if (!findModelGroupRoute(readModelGroupsConfigForSelected(), selection)) {
            await ports.runtime().refreshAutoModelGroupRoutes({ waitRemote: true });
            assertCurrent();
          }
          if (!findModelGroupRoute(readModelGroupsConfigForSelected(), selection)) {
            throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected route no longer exists');
          }
          await ports.saveDeferredRouteChoice!(sessionId, selection, deferredChoice);
          return { deferred: true as const };
        }).catch((err: unknown) => {
          log.warn('deferred route choice refused', { sessionId, code: isIpcError(err) ? err.code : undefined });
          throw err;
        });
      }
      const route = value.route && typeof value.route === 'object' ? value.route as Record<string, unknown> : {};
      const agentKind = route.agentKind;
      const providerId = route.providerId;
      const model = route.model;
      const agentDeviceId = route.agentDeviceId === undefined || route.agentDeviceId === null
        ? undefined
        : modelGroupAgentDeviceId(route.agentDeviceId);
      const accountId = route.accountId === undefined || route.accountId === null
        ? undefined
        : (agentDeviceId ? null : modelGroupAccountId(route.accountId));
      if (!selection || (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')
        || typeof providerId !== 'string' || !providerId || providerId.length > MODEL_GROUP_LIMITS.field
        || (agentKind === 'acp' && !pluginEngineKeyFromProviderId(providerId))
        || typeof model !== 'string' || !model || model.length > MODEL_GROUP_LIMITS.field
        || agentDeviceId === null || accountId === null) {
        throwIpcError('INVALID_PARAMS', 'model group selection and route are required');
      }
      return withSelectionLock(sessionId, async (assertCurrent) => {
        assertCurrent();
        const bindOptions = typeof value.taskEffort === 'boolean'
          ? {
              taskEffort: value.taskEffort,
              ...(value.taskEffort && typeof value.taskEffortLevel === 'string'
                ? { taskEffortLevel: value.taskEffortLevel }
                : {}),
            }
          : undefined;
        const confirm = value.confirmBinding === true;
        const unconfirmedLocalAccount = !confirm && !agentDeviceId && !!accountId;
        const current = confirm || unconfirmedLocalAccount || (agentKind === 'acp' && ports.cancelDeferredRouteChoice)
          ? await ports.readSessionTarget(sessionId) : null;
        assertCurrent();
        if (confirm && (!current || current.status === 'deleted')) return;
        const { boundAccountId, currentAccountId } = unconfirmedLocalAccount
          ? resolveLocalAccounts(sessionId, { agentKind, providerId, agentDeviceId, accountId }, current, ports.readTaskAccount)
          : { boundAccountId: accountId, currentAccountId: current?.accountId };
        const pickedKey = modelGroupCandidateKey({ agentKind, providerId, model, agentDeviceId, accountId: boundAccountId });
        const verifyAccount = confirm && !!accountId;
        const cancelDeferred = current && current.status !== 'deleted' && current.model === model &&
          isSameAcpModelRoute({ ...current, accountId: currentAccountId }, {
            agentKind, providerId, agentDeviceId, accountId: verifyAccount ? undefined : accountId,
          }) && ports.cancelDeferredRouteChoice;
        const record = confirm || cancelDeferred ? await ports.readSessionModelChoice?.(sessionId) : null;
        assertCurrent();
        const pending = confirm ? ports.readPendingSessionTarget?.(sessionId) : undefined;
        if (confirm) {
          if (pending && !ports.markPendingModelGroupPick) return;
          if (pending?.manualChoiceRevision && record?.choice.kind !== 'manual') return;
          const target = pending ? {
            ...pending, agentDeviceId: pending.agentDeviceId === undefined ? current?.agentDeviceId : pending.agentDeviceId,
          } : current;
          if (!targetMatchesPickedKey(pickedKey, target)) return;
          if (record?.choice.kind === 'manual') {
            const intent = record.choice.intent;
            if (!pending || pending.manualChoiceRevision !== record.revision || !targetMatchesPickedKey(pickedKey, {
              agentKind: intent.targetAgentKind, providerId: intent.providerId,
              model: intent.model, agentDeviceId: intent.targetAgentDeviceId,
            })) return;
          } else if (record && !cancelDeferred) return;
        }
        let restoreAccount: (() => Promise<void>) | undefined;
        const publish = () => {
          assertCurrent();
          if (verifyAccount && ports.readTaskAccount(sessionId, providerId) !== accountId) return false;
          persistAppliedModelGroupBinding(sessionId, { selection, pickedKey, options: bindOptions }, pending?.manualChoiceRevision);
          restoreAccount = undefined;
          return true;
        };
        try {
          if (verifyAccount) {
            if (!current || !ports.pinLocalSource) return;
            const returningToLocal = !!current.agentDeviceId && pending?.agentDeviceId === null && !current.remoteHostId;
            const sdkSessionId = returningToLocal ? null : current.sdkSessionId;
            const prepareChange = !returningToLocal && (sdkSessionId || ports.hasLiveSession(sessionId)) ? async () => {
              if (current.agentDeviceId || current.remoteHostId) return false;
              assertCurrent();
              await ports.rebuildForAccountChange(sessionId, assertCurrent);
              assertCurrent();
              const saved = await ports.readSessionTarget(sessionId);
              assertCurrent();
              return !!saved && saved.status !== 'deleted' && !saved.sdkSessionId && !ports.hasLiveSession(sessionId)
                && saved.providerId === current.providerId && saved.model === current.model && saved.agentKind === current.agentKind
                && !saved.agentDeviceId && !saved.remoteHostId;
            } : undefined;
            const pinned = await ports.pinLocalSource(sessionId, {
              providerId, accountId, replace: true, assertCurrent, sdkSessionId, prepareChange,
              onReplaced: restore => { restoreAccount = restore; },
            });
            assertCurrent();
            if (pinned !== true) return;
          }
          if (cancelDeferred && record && record.choice.kind !== 'manual') {
            if (!await cancelDeferred(sessionId, undefined, { expected: record.raw, publish })) return;
            assertCurrent();
          } else if (!publish()) return;
        } finally {
          if (restoreAccount) await restoreAccount();
        }
        ports.markPendingModelGroupPick?.(sessionId, pickedKey);
        if (!agentDeviceId && !verifyAccount && ports.pinLocalSource) {
          await ports.pinLocalSource(sessionId, {
            providerId,
            ...(boundAccountId ? { accountId: boundAccountId } : {}),
            ...(unconfirmedLocalAccount && !current ? { replace: true } : {}),
          });
        }
        if (!confirm) return;
        assertCurrent();
        if (pending && ports.readPendingSessionTarget?.(sessionId)?.pickedKey !== pickedKey) return;
        const entry = readModelGroupSessionBinding(sessionId, { repair: false });
        if (!entry || entry.pickedKey !== pickedKey || entry.manualChoiceRevision !== pending?.manualChoiceRevision) return;
        if (!pending && current?.source === 'bot' && ports.onGroupSelected) {
          await ports.onGroupSelected(sessionId);
          assertCurrent();
        }
        return {
          deferred: false as const, sessionId, selection: entry.selection, pickedKey: entry.pickedKey,
          ...(entry.taskEffort ? { taskEffort: entry.taskEffort } : {}),
          ...(entry.taskEffortLevel ? { taskEffortLevel: entry.taskEffortLevel } : {}),
        };
      });
    },

    unbindSession(raw: unknown, assertLocal?: () => void, beforeMutation?: () => Promise<void>) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      return detachSession(sessionIdOf(value), beforeMutation);
    },

    async getSessionBinding(raw: unknown, assertLocal?: () => void): Promise<ModelGroupSessionBindingView | null> {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const sessionId = sessionIdOf(value);
      await ports.runtime().refreshAutoModelGroupRoutes({ waitRemote: false });
      const entry = readModelGroupSessionBinding(sessionId);
      const saved = await ports.readSessionModelChoice?.(sessionId);
      if (saved?.choice.kind === 'manual' && saved.choice.intent.runtimeSource !== 'agent') return null;
      if (saved?.choice.kind === 'applied' && !saved.choice.binding) return null;
      const applied = saved?.choice.kind === 'applied' ? saved.choice.binding : null;
      const current = await ports.readSessionTarget(sessionId);
      const pending = ports.readPendingSessionTarget?.(sessionId) ?? null;
      return projectModelGroupSessionBinding({
        binding: applied ? { ...applied, at: 0 } : entry,
        deferredRoute: saved?.choice.kind === 'route' ? saved.choice.selection : undefined,
        deferredEffort: saved?.choice.kind === 'route' ? saved.choice.options.effort : undefined,
        deferredFastMode: saved?.choice.kind === 'route' ? saved.choice.options.fastMode : undefined,
        config: readModelGroupsConfigForSelected(),
        current,
        readTaskAccount: (providerId) => ports.readTaskAccount(sessionId, providerId, current?.sdkSessionId),
        pending,
        includeAlignment: !ports.isDeviceLink(),
      });
    },

    alignmentPlan(raw: unknown, assertLocal?: () => void) {
      const { routeId, activityWindow } = alignmentRequest(raw, assertLocal);
      return alignment().plan(routeId, alignmentActivityWindow(activityWindow));
    },

    alignmentApply(raw: unknown, assertLocal?: () => void) {
      const { routeId, planId, activityWindow } = alignmentRequest(raw, assertLocal);
      return alignment().apply(routeId, alignmentPlanId(planId), alignmentActivityWindow(activityWindow));
    },

    alignmentUndo(raw: unknown, assertLocal?: () => void) {
      const { routeId, planId } = alignmentRequest(raw, assertLocal);
      return alignment().undo(routeId, alignmentPlanId(planId));
    },

    alignmentPending(raw: unknown, assertLocal?: () => void) {
      const { routeId } = alignmentRequest(raw, assertLocal);
      return alignment().pending(routeId);
    },

    async switchOffer(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const hint = {
        ...(value.providerGroupExhausted === true ? { providerGroupExhausted: true } : {}),
        ...(value.excludeCurrentModel === true ? { excludeCurrentModel: true } : {}),
      };
      return ports.runtime().readModelGroupRecoveryOffer(
        sessionIdOf(value),
        undefined,
        Object.keys(hint).length > 0 ? hint : undefined,
      );
    },

    async routeNote(raw: unknown, assertLocal?: () => void) {
      assertCaller(assertLocal);
      const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const sessionId = sessionIdOf(value);
      const note = sanitizeModelGroupRouteNote(value.note);
      if (!note) throwIpcError('INVALID_PARAMS', 'model group route note is invalid');
      const db = getCurrentDbClientSnapshot();
      const scope = captureDataOwnerBroadcastScope();
      const isCurrent = () => !!db && db === getCurrentDbClientSnapshot()
        && isDataOwnerBroadcastScopeCurrent(scope) && !ports.isProfileHeld?.();
      if (!(await acceptModelGroupRouteNote(ports.routeNotePorts, sessionId, note, isCurrent))) {
        throwIpcError('NOT_FOUND', 'session not found');
      }
    },

    decisions(assertLocal?: () => void) {
      assertLocalOnly(assertLocal);
      return readModelGroupDecisions();
    },
  };
}
