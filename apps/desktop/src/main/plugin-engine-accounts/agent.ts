import {
  AgentNotAuthenticatedError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  NATIVE_SUBSCRIPTION_ACCOUNT,
  TurnDispatchRejectedError,
  isTerminalTurnEvent,
  type AgentEvent,
  type AgentSessionHandle,
  type BaseAgent,
  type ManualCompactReading,
  type NativeSubscriptionAccount,
  type StartSessionOptions,
} from '@cindy/maker-core';

import { PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE, PluginEngineAccountModelUnavailableError } from './accountSelectionFailure.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { resolveDesktopHostedReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { readModelGroupReserveForDispatch, readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import { poolReserveHoldError } from '../subscription-accounts/poolSchedulingCore.js';
import { parsePluginEngineProviderId, type PluginEngineProviderRef } from './ids.js';
import {
  acquirePluginEngineAccount,
  concretePluginQuotaModel,
  pluginEngineHasAccountPool,
  pluginEnginePublishesModel,
  readBoundPluginEngineReserveHold,
  readPluginEngineAccountReserveHold,
  type PluginEngineAccountLease,
} from './runtime.js';

interface SessionSelection extends Pick<StartSessionOptions, 'model'> {
  verifiedModel?: () => string | undefined;
  nativeSessionId?: () => string | undefined;
}

function accountCapability(lease: PluginEngineAccountLease, selection: SessionSelection): NativeSubscriptionAccount {
  return {
    id: `plugin-engine:${lease.accountId}`,
    configDir: lease.accountDir ?? '',
    defaultProfile: lease.accountDir === undefined,
    assertCurrent: () => lease.assertDispatchable(selection.model, selection.verifiedModel?.(), selection.nativeSessionId?.()),
    readState: async () => ({ authenticated: true }),
  };
}

function quotaReceiptModels(event: AgentEvent): string[] | undefined {
  if (event.runtimeRecovery) return;
  const data = event.data as { type?: string; usageModel?: unknown; usage?: unknown; usageParts?: unknown } | undefined;
  if (!data || !((data.type === 'acp/prompt_end' && isTerminalTurnEvent(event) && event.turnScope !== 'background')
    || (data.type === 'acp/compact_usage' && event.type === 'account_usage'))) return;
  const models = new Set<string>();
  const parts = Array.isArray(data.usageParts) && data.usageParts.length ? data.usageParts : [data];
  for (const entry of parts as readonly unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { usageModel, usage } = entry as { usageModel?: unknown; usage?: Record<string, unknown> };
    const consumed = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'].some(key => {
      const count = usage?.[key];
      return typeof count === 'number' && Number.isFinite(count) && count > 0;
    });
    if (!consumed) continue;
    const model = concretePluginQuotaModel(usageModel);
    if (!model) return [];
    models.add(model);
  }
  return models.size ? [...models] : undefined;
}

function startedWithoutRequestedModel(engineKey: string, options: StartSessionOptions, handle: AgentSessionHandle): boolean {
  const model = options.model;
  if (options.resumeSessionId || !model || handle.model === model || !pluginEnginePublishesModel(engineKey, model)) return false;
  const capabilities = handle.negotiatedCapabilities;
  const offered = capabilities?.availableModelsOmitted === true ? undefined : capabilities?.availableModels;
  return offered?.length ? !offered.some(entry => entry.id === model) : !!handle.model;
}

function resumedWithoutVerifiedModel(
  options: StartSessionOptions,
  handle: AgentSessionHandle,
  mode: 'strict' | 'cached',
): boolean {
  const model = options.model;
  if (!model) return false;
  const capabilities = handle.negotiatedCapabilities;
  const omitted = !capabilities || capabilities.availableModelsOmitted === true;
  const offered = omitted ? undefined : capabilities.availableModels;
  if (offered?.length) return !offered.some(entry => entry.id === model);
  if (omitted && mode === 'cached' && !handle.model) return false;
  return handle.model !== model;
}

function emptyCatalogVerifiedModel(
  capabilities: AgentSessionHandle['negotiatedCapabilities'],
  model: string | undefined,
  expectedModel: string | undefined,
): string | undefined {
  return capabilities && capabilities.availableModelsOmitted !== true
    && Array.isArray(capabilities.availableModels) && capabilities.availableModels.length === 0
    && model && model === expectedModel ? model : undefined;
}

function confirmedHandleModel(
  capabilities: AgentSessionHandle['negotiatedCapabilities'],
  model: string | undefined,
  expectedModel: string | undefined,
): string | undefined {
  if (!expectedModel || !capabilities || capabilities.availableModelsOmitted === true) return undefined;
  const models = Array.isArray(capabilities.availableModels) ? capabilities.availableModels : [];
  if (models.length) return models.some(entry => entry.id === expectedModel) ? expectedModel : undefined;
  return model === expectedModel ? expectedModel : undefined;
}

interface LocalReserveGuard {
  check(kind: 'send' | 'compact', signal?: AbortSignal): Promise<void>;
  stop(): void;
}

function createLocalReserveGuard(
  options: StartSessionOptions, ref: PluginEngineProviderRef, accountId: string, currentModel: () => string | undefined,
): LocalReserveGuard | undefined {
  const { sessionId } = options;
  if (options.deviceHosted || !sessionId) return undefined;
  const owner = activeOwnerScopeKey();
  let generation = 0;
  const assertOwner = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription account owner changed');
  };
  const assertReserve = async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const model = currentModel();
      const percent = model ? await readModelGroupReserveForDispatch(sessionId, ref.providerId, model) : undefined;
      assertOwner();
      const hold = percent ? await readPluginEngineAccountReserveHold(ref.engineKey, accountId, model, percent) : null;
      assertOwner();
      if (currentModel() !== model) continue;
      if (hold) throw poolReserveHoldError([hold]);
      return;
    }
    throw poolReserveHoldError(['quotaUnreadable']);
  };
  return {
    async check(kind, signal) {
      if (kind === 'send') generation += 1;
      const current = generation;
      await assertReserve();
      signal?.throwIfAborted();
      if (current !== generation) throw new TurnDispatchRejectedError('Turn stopped before dispatch');
    },
    stop() { generation += 1; },
  };
}

interface TrackedSessionModel {
  owner: string;
  handle: AgentSessionHandle;
  selection: Pick<StartSessionOptions, 'model'>;
  onModelSync?: () => void;
}

const trackedSessionModels = new Map<string, Set<TrackedSessionModel>>();

function trackSessionModel(
  sessionId: string | undefined,
  owner: string,
  handle: AgentSessionHandle,
  selection: Pick<StartSessionOptions, 'model'>,
  onModelSync?: () => void,
): () => void {
  if (!sessionId) return () => {};
  const entry: TrackedSessionModel = { owner, handle, selection, onModelSync };
  const entries = trackedSessionModels.get(sessionId) ?? new Set<TrackedSessionModel>();
  entries.add(entry);
  trackedSessionModels.set(sessionId, entries);
  return () => {
    entries.delete(entry);
    if (!entries.size && trackedSessionModels.get(sessionId) === entries) {
      trackedSessionModels.delete(sessionId);
    }
  };
}

export function syncPluginEngineLiveModel(sessionId: string, model: string, nativeSessionId?: string): void {
  if (isAppSessionBoundaryPending()) return;
  const entries = trackedSessionModels.get(sessionId);
  if (!entries) return;
  const owner = activeOwnerScopeKey();
  for (const entry of entries) {
    if (entry.owner !== owner) continue;
    if (nativeSessionId && entry.handle.id && entry.handle.id !== nativeSessionId) continue;
    entry.selection.model = model;
    entry.onModelSync?.();
  }
}

function wrapHandle(
  handle: AgentSessionHandle, lease: PluginEngineAccountLease, options: StartSessionOptions, ref: PluginEngineProviderRef,
  selection: SessionSelection, owner: string, initialVerifiedModel: string | undefined,
): AgentSessionHandle {
  let closing = false;
  let hasCapabilityUpdate = false;
  let latestCapabilities = handle.negotiatedCapabilities;
  let emptyCatalogModel: string | undefined = !handle.negotiatedCapabilities
    || handle.negotiatedCapabilities.availableModelsOmitted === true
    || handle.negotiatedCapabilities.availableModels?.length === 0
    ? initialVerifiedModel : undefined;
  let offeredModels: ReadonlySet<string> | undefined;
  let persistedVerifiedModel: string | undefined = initialVerifiedModel;
  let verifiedSync = Promise.resolve();
  const bindingIds = () => [
    options.sessionId ? `task:${options.sessionId}` : '',
    handle.id ? `native:${handle.id}` : '',
  ].filter(Boolean);
  const currentCapabilities = () => (hasCapabilityUpdate ? latestCapabilities : handle.negotiatedCapabilities);
  const syncPersistedVerifiedModel = (nextModel: string | undefined) => {
    if (nextModel === persistedVerifiedModel) return;
    persistedVerifiedModel = nextModel;
    const ids = bindingIds();
    if (!ids.length) return;
    verifiedSync = verifiedSync.then(
      () => lease.syncVerifiedModel(ids, nextModel),
      () => lease.syncVerifiedModel(ids, nextModel),
    ).catch(() => {});
  };
  const verifiedEmptyCatalogModel = () => (
    emptyCatalogModel && handle.model === emptyCatalogModel && selection.model === emptyCatalogModel
      ? emptyCatalogModel : undefined
  );
  const supportsLiveModel = (model: string) => (
    !closing && (verifiedEmptyCatalogModel() === model || Boolean(offeredModels?.has(model)))
  );
  const syncLiveModelSupport = () => {
    if (closing) {
      lease.setLiveModelSupport({}, null);
      return;
    }
    const verifiedEmpty = verifiedEmptyCatalogModel();
    const models = offeredModels?.size
      ? (verifiedEmpty && !offeredModels.has(verifiedEmpty) ? [...offeredModels, verifiedEmpty] : [...offeredModels])
      : (verifiedEmpty ? [verifiedEmpty] : []);
    lease.setLiveModelSupport(
      { sessionId: options.sessionId, nativeSessionId: handle.id || undefined },
      supportsLiveModel,
      models,
    );
  };
  const syncHandleModelSupport = (capabilities: AgentSessionHandle['negotiatedCapabilities']) => {
    if (!capabilities || capabilities.availableModelsOmitted === true) {
      offeredModels = undefined;
      if (emptyCatalogModel && (handle.model !== emptyCatalogModel || selection.model !== emptyCatalogModel)) {
        emptyCatalogModel = undefined;
      }
      const nextPersisted = emptyCatalogModel
        ?? (persistedVerifiedModel && (!handle.model || handle.model === persistedVerifiedModel) && selection.model === persistedVerifiedModel
          ? persistedVerifiedModel : undefined);
      syncPersistedVerifiedModel(nextPersisted);
      syncLiveModelSupport();
      return;
    }
    const models = Array.isArray(capabilities.availableModels) ? capabilities.availableModels : [];
    offeredModels = models.length ? new Set(models.map(entry => entry.id)) : undefined;
    emptyCatalogModel = emptyCatalogVerifiedModel(capabilities, handle.model, selection.model);
    syncPersistedVerifiedModel(confirmedHandleModel(capabilities, handle.model, selection.model));
    syncLiveModelSupport();
  };
  selection.verifiedModel = () => (
    selection.model && supportsLiveModel(selection.model) ? selection.model : undefined
  );
  selection.nativeSessionId = () => handle.id || undefined;
  const guard = createLocalReserveGuard(options, ref, lease.accountId, () => selection.model);
  const untrack = trackSessionModel(options.sessionId, owner, handle, selection, () => {
    if (!closing) syncHandleModelSupport(currentCapabilities());
  });
  const prepareDispatch = () => {
    if (closing) throw new Error('Subscription account runtime is closing');
    lease.assertDispatchable(selection.model, selection.verifiedModel?.(), handle.id || undefined);
    lease.prepareQuotaDispatch();
  };
  syncHandleModelSupport(handle.negotiatedCapabilities);
  if (handle.negotiatedCapabilities && handle.negotiatedCapabilities.availableModelsOmitted !== true) {
    lease.observeModels(handle.negotiatedCapabilities.availableModels);
  }
  const stopModelUpdates = handle.onCapabilitiesChange?.(capabilities => {
    if (closing) return;
    hasCapabilityUpdate = true;
    latestCapabilities = capabilities;
    syncHandleModelSupport(capabilities);
    if (capabilities && capabilities.availableModelsOmitted !== true) lease.observeModels(capabilities.availableModels);
    lease.updateRunningModel(handle.model ?? '');
  });
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'send' || (property === 'steer' && target.steer))
        return async (...args: Parameters<AgentSessionHandle['send']>) => {
          if (closing) throw new Error('Subscription account runtime is closing');
          const recheck = lease.recheckDispatch(selection.model);
          if (recheck) {
            const settled = await recheck.then(() => undefined, (error: unknown) => ({ error }));
            args[1]?.signal?.throwIfAborted();
            if (closing) throw new Error('Subscription account runtime is closing');
            if (settled) throw settled.error;
          }
          if (guard) await guard.check('send', args[1]?.signal);
          prepareDispatch();
          if (property === 'steer') return target.steer!(...args);
          lease.running(true, target.model ?? '');
          try {
            return await target.send(...args);
          } catch (error) {
            lease.observeFailure(error, selection.model, 'run');
            if (!closing) lease.running(false);
            throw error;
          }
        };
      if (property === 'abort' && guard)
        return (...args: Parameters<AgentSessionHandle['abort']>) => {
          guard.stop();
          return target.abort(...args);
        };
      if (property === 'compactSession' && target.compactSession)
        return async (instructions?: string, beforeDispatch?: (() => Promise<void>) & { assertCurrent?: () => void }, reading?: ManualCompactReading) => {
          if (!closing) await guard?.check('compact');
          const assertCurrent = beforeDispatch?.assertCurrent;
          return target.compactSession!(instructions, Object.assign(async () => {
            await beforeDispatch?.();
            const refresh = lease.recheckDispatch(selection.model);
            if (refresh) await refresh;
            assertCurrent?.();
            prepareDispatch();
          }, { assertCurrent }), reading);
        };
      if (property === 'setModel' && target.setModel)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['setModel']>>) => {
          const result = await target.setModel!(...args);
          selection.model = args[0];
          if (!closing) {
            syncHandleModelSupport(currentCapabilities());
            await verifiedSync;
          }
          return result;
        };
      if (property === 'close' || property === 'detach') {
        const method = target[property];
        return method
          ? async (...args: Parameters<AgentSessionHandle['close']>) => {
              closing = true;
              emptyCatalogModel = undefined;
              offeredModels = undefined;
              lease.setLiveModelSupport({}, null);
              untrack();
              stopModelUpdates?.();
              lease.running(true);
              const result = await method.apply(target, args);
              await verifiedSync;
              lease.release();
              return result;
            }
          : undefined;
      }
      if (property === 'events')
        return async function* () {
          for await (const event of target.events()) {
            if (event.type === 'error' && isTerminalTurnEvent(event)) lease.observeFailure(event.data, selection.model, 'run');
            if (event.type === 'session_id') {
              syncLiveModelSupport();
              await lease.bind([`native:${target.id}`], undefined, undefined, false, persistedVerifiedModel);
            }
            if (!closing) {
              const models = quotaReceiptModels(event);
              if (models) lease.observeQuotaUse(models);
              if (isTerminalTurnEvent(event)) lease.running(false);
              else if (event.type === 'status' && (event.data as { isRunning?: boolean })?.isRunning) {
                lease.running(true, target.model ?? '');
              }
            }
            yield event;
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function guardLocalReserve(
  handle: AgentSessionHandle, options: StartSessionOptions, ref: PluginEngineProviderRef, owner: string,
): AgentSessionHandle {
  const selection: Pick<StartSessionOptions, 'model'> = { model: options.model };
  let closed = false;
  const guard = createLocalReserveGuard(options, ref, 'default', () => selection.model);
  if (!guard) return handle;
  const untrack = trackSessionModel(options.sessionId, owner, handle, selection);
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'abort')
        return (...args: Parameters<AgentSessionHandle['abort']>) => {
          guard.stop();
          return target.abort(...args);
        };
      if (property === 'send')
        return async (...args: Parameters<AgentSessionHandle['send']>) => {
          if (!closed) await guard.check('send', args[1]?.signal);
          return target.send(...args);
        };
      if (property === 'compactSession' && target.compactSession)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['compactSession']>>) => {
          if (!closed) await guard.check('compact');
          return target.compactSession!(...args);
        };
      if (property === 'setModel' && target.setModel)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['setModel']>>) => {
          const result = await target.setModel!(...args);
          selection.model = args[0];
          return result;
        };
      if (property === 'close' || property === 'detach') {
        const finish = target[property];
        return finish && ((...args: Parameters<AgentSessionHandle['close']>) => {
          closed = true;
          untrack();
          guard.stop();
          return finish.apply(target, args);
        });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function withPluginEngineAccounts<T extends BaseAgent>(agent: T): T {
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'startSession')
        return async (options: StartSessionOptions) => {
          const ref = parsePluginEngineProviderId(options.providerId);
          if (!ref || ref.hostProviderId) return target.startSession(options);
          const pooled = pluginEngineHasAccountPool(ref.engineKey);
          const owner = activeOwnerScopeKey();
          const routedAccountId = options.sessionId
            ? await readModelGroupRoutedAccount(options.sessionId, ref.providerId) : undefined;
          if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
            throw new AgentStartupStoppedError(new Error('Subscription account owner changed'));
          const reservePercent = options.deviceHosted
            ? resolveDesktopHostedReservePercent({
                providerId: ref.providerId,
                controllerReserve: options.subscriptionReservePercent,
                guest: Boolean(options.deviceHosted.guest),
              })
            : options.sessionId && options.model
              ? await readModelGroupReserveForDispatch(options.sessionId, ref.providerId, options.model)
              : undefined;
          if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
            throw new AgentStartupStoppedError(new Error('Subscription account owner changed'));
          if (!pooled && !routedAccountId) {
            if (reservePercent && reservePercent > 0) {
              const hold = await readBoundPluginEngineReserveHold(
                ref.providerId, options.sessionId ?? '', options.model, reservePercent, options.resumeSessionId,
              ).catch(() => undefined);
              if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
                throw new AgentStartupStoppedError(new Error('Subscription account owner changed'));
              if (hold) throw new AgentStartupStoppedError(poolReserveHoldError([hold]));
            }
            return guardLocalReserve(await target.startSession(options), options, ref, owner);
          }
          const keys = [
            options.sessionId ? `task:${options.sessionId}` : '',
            options.resumeSessionId ? `native:${options.resumeSessionId}` : '',
          ].filter(Boolean);
          const tried = new Set<string>();
          let lastFailure: unknown;
          for (;;) {
            let lease: PluginEngineAccountLease | null;
            try {
              lease = await acquirePluginEngineAccount(ref.providerId, options.model, keys, {
                resuming: !!options.resumeSessionId,
                ...(options.deviceHosted?.guest ? { stayOnProvider: true } : {}),
                ...(reservePercent ? { reservePercent } : {}),
                routedAccountId,
                ...(tried.size ? { exclude: tried } : {}),
              });
            } catch (error) {
              if (lastFailure !== undefined) throw lastFailure;
              const stopped = new AgentStartupStoppedError(error);
              if (error instanceof PluginEngineAccountModelUnavailableError) {
                Object.assign(stopped, { code: error.code });
              }
              throw stopped;
            }
            if (!lease) {
              if (lastFailure !== undefined) throw lastFailure;
              return target.startSession(options);
            }
            const current = lease;
            let handle: AgentSessionHandle | undefined;
            try {
              const selection: SessionSelection = { model: options.model };
              handle = await target.startSession({ ...options, [NATIVE_SUBSCRIPTION_ACCOUNT]: accountCapability(current, selection) });
              if (current.verifyResumedModel
                ? resumedWithoutVerifiedModel(options, handle, current.verifyResumedModel)
                : startedWithoutRequestedModel(ref.engineKey, options, handle))
                throw new PluginEngineAccountModelUnavailableError();
              const verifiedModel = confirmedHandleModel(handle.negotiatedCapabilities, handle.model, options.model)
                ?? (current.verifyResumedModel === 'strict' && handle.model === options.model
                  && (!handle.negotiatedCapabilities || handle.negotiatedCapabilities.availableModelsOmitted === true)
                  ? handle.model : undefined);
              await current.bind([...keys, `native:${handle.id}`], undefined, undefined, false, verifiedModel);
              return wrapHandle(handle, current, options, ref, selection, owner, verifiedModel);
            } catch (error) {
              let failure: unknown = error;
              const modelMissing = error instanceof PluginEngineAccountModelUnavailableError;
              const switchable = modelMissing || current.observeFailure(error, options.model, 'start');
              let stopped = false;
              if (handle) {
                await handle.close();
                if (modelMissing && current.pinned) {
                  if (keys.length) await current.syncVerifiedModel(keys, undefined).catch(() => {});
                  if (options.resumeSessionId && options.model) {
                    current.recordResumeModelFailure(options.resumeSessionId, options.model);
                    if (handle.id && handle.id !== options.resumeSessionId) {
                      current.recordResumeModelFailure(handle.id, options.model);
                    }
                  }
                }
                current.release();
                stopped = true;
                const stoppedError = new AgentStartupStoppedError(error);
                failure = modelMissing ? Object.assign(stoppedError, { code: PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE }) : stoppedError;
              } else if (error instanceof AgentStartupStoppedError || error instanceof AgentNotAuthenticatedError) {
                current.release();
                stopped = true;
              } else if (error instanceof AgentStartupCleanupPendingError) {
                void error.whenStopped.then(() => current.release(), () => {});
              }
              if (!stopped || !switchable || current.pinned || options.resumeSessionId) throw failure;
              tried.add(current.accountId);
              lastFailure = failure;
            }
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
