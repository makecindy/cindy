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
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { resolveDesktopHostedReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { readModelGroupReserveForDispatch, readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import { poolReserveHoldError } from '../subscription-accounts/poolSchedulingCore.js';
import { parsePluginEngineProviderId, type PluginEngineProviderRef } from './ids.js';
import { readPluginEngineBinding, readPluginEnginePool } from './store.js';
import {
  acquirePluginEngineAccount,
  concretePluginQuotaModel,
  isPluginEngineDefaultAccountOnBase,
  pluginEngineHasAccountPool,
  pluginEnginePublishesModel,
  readBoundPluginEngineReserveHold,
  readPluginEngineAccountReserveHold,
  refreshPluginEngineAccountForSend,
  type PluginEngineAccountLease,
} from './runtime.js';

interface DispatchGuardTracker {
  assert(lease: PluginEngineAccountLease, trackMessage?: boolean): void;
  isDirectError(error: unknown): boolean;
  consumeError(error: unknown): boolean;
  consumeEvent(data: unknown): boolean;
}

const SUBSCRIPTION_GUARD_MESSAGE_PREFIX = /^\[SUBSCRIPTION_ACCOUNT_[A-Z_]+\]/;
const MAX_TRACKED_GUARD_MESSAGES = 32;

function decrementCount(counts: Map<string, number>, key: string): boolean {
  const current = counts.get(key);
  if (!current) return false;
  if (current <= 1) counts.delete(key);
  else counts.set(key, current - 1);
  return true;
}

function createDispatchGuardTracker(): DispatchGuardTracker {
  const errors = new WeakSet<object>();
  const trackedMessages = new WeakSet<object>();
  const consumed = new WeakSet<object>();
  const pendingMessages = new Map<string, number>();
  const findError = (error: unknown): object | null => {
    let current: unknown = error;
    for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
      if (errors.has(current)) return current;
      current = (current as { cause?: unknown }).cause;
    }
    return null;
  };
  return {
    assert(lease, trackMessage = false) {
      try {
        lease.assertDispatchable();
      } catch (error) {
        if (error && typeof error === 'object') {
          errors.add(error);
          if (trackMessage && error instanceof Error && error.message) {
            trackedMessages.add(error);
            if (!pendingMessages.has(error.message) && pendingMessages.size >= MAX_TRACKED_GUARD_MESSAGES) {
              const oldest = pendingMessages.keys().next().value;
              if (oldest !== undefined) pendingMessages.delete(oldest);
            }
            pendingMessages.set(error.message, (pendingMessages.get(error.message) ?? 0) + 1);
          }
        }
        throw error;
      }
    },
    isDirectError(error) {
      return Boolean(error && typeof error === 'object' && errors.has(error));
    },
    consumeError(error) {
      const found = findError(error);
      if (!found) return false;
      if (!consumed.has(found)) {
        consumed.add(found);
        if (trackedMessages.has(found) && found instanceof Error && found.message) {
          decrementCount(pendingMessages, found.message);
        }
      }
      return true;
    },
    consumeEvent(data) {
      if (!data || typeof data !== 'object') return false;
      const record = data as Record<string, unknown>;
      const message = typeof record.message === 'string' ? record.message : '';
      if (record.reason === 'acp-prompt-not-sent') {
        const matched = message ? decrementCount(pendingMessages, message) : false;
        return matched || SUBSCRIPTION_GUARD_MESSAGE_PREFIX.test(message);
      }
      if (record.reason === 'acp-request-failed' && message && !record.signals && !record.usageLimit
        && record.errorStatus === undefined && !record.sdkError && !record.codexErrorInfo) {
        return decrementCount(pendingMessages, message);
      }
      return false;
    },
  };
}

function accountCapability(lease: PluginEngineAccountLease, guard: DispatchGuardTracker): NativeSubscriptionAccount {
  return {
    id: `plugin-engine:${lease.accountId}`,
    configDir: lease.accountDir ?? '',
    defaultProfile: lease.accountDir === undefined,
    assertCurrent: () => guard.assert(lease, true),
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
  const offered = handle.negotiatedCapabilities?.availableModels;
  return !!offered?.length && !offered.some(entry => entry.id === model);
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

const GUARDED_DISPATCH_METHODS: ReadonlySet<string> = new Set([
  'setEffort',
  'setPermissionMode',
  'setPlanMode',
  'setFastMode',
  'setThinkingEnabled',
  'resumeBackgroundTask',
  'commitRewindFiles',
]);

interface HostedPluginEngineSessionEntry {
  owner: string;
  providerId: string;
  assertDispatchable(): void;
}

const hostedPluginEngineSessions = new Map<string, HostedPluginEngineSessionEntry>();

export function isHostedPluginEngineSessionDispatchable(providerId: string, sessionId: string): boolean {
  const entry = hostedPluginEngineSessions.get(sessionId);
  if (!entry) return true;
  if (entry.owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || entry.providerId !== providerId) {
    return false;
  }
  try {
    entry.assertDispatchable();
    return true;
  } catch {
    return false;
  }
}

function wrapHandle(
  handle: AgentSessionHandle,
  lease: PluginEngineAccountLease,
  options: StartSessionOptions,
  ref: PluginEngineProviderRef,
  hosted: boolean,
  guard: DispatchGuardTracker,
  hostedRegistration?: { sessionId: string; owner: string; providerId: string },
): AgentSessionHandle {
  let closing = false;
  let currentModel = options.model;
  const reserveGuard = createLocalReserveGuard(options, ref, lease.accountId, () => currentModel);
  const assertOpenAndDispatchable = (trackMessage = false) => {
    if (closing) throw new Error('Subscription account runtime is closing');
    guard.assert(lease, trackMessage);
  };
  const hostedEntry = hostedRegistration
    ? { owner: hostedRegistration.owner, providerId: hostedRegistration.providerId, assertDispatchable: () => assertOpenAndDispatchable() }
    : null;
  if (hostedRegistration && hostedEntry) hostedPluginEngineSessions.set(hostedRegistration.sessionId, hostedEntry);
  if (handle.negotiatedCapabilities && handle.negotiatedCapabilities.availableModelsOmitted !== true) {
    lease.observeModels(handle.negotiatedCapabilities.availableModels);
  }
  const stopModelUpdates = handle.onCapabilitiesChange?.(capabilities => {
    if (closing) return;
    if (capabilities && capabilities.availableModelsOmitted !== true) lease.observeModels(capabilities.availableModels);
    lease.updateRunningModel(handle.model ?? '');
  });
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'send')
        return async (...args: Parameters<AgentSessionHandle['send']>) => {
          if (closing) throw new Error('Subscription account runtime is closing');
          const recheck = lease.recheckIdentity();
          if (recheck) {
            const settled = await recheck.then(() => undefined, (error: unknown) => ({ error }));
            args[1]?.signal?.throwIfAborted();
            if (closing) throw new Error('Subscription account runtime is closing');
            if (settled) throw settled.error;
          }
          if (reserveGuard) await reserveGuard.check('send', args[1]?.signal);
          assertOpenAndDispatchable();
          lease.prepareQuotaDispatch();
          lease.running(true, target.model ?? '');
          try {
            return await target.send(...args);
          } catch (error) {
            const guardRejected = guard.consumeError(error);
            if (!(hosted && guardRejected)) lease.observeFailure(error, currentModel, 'run');
            if (!closing) lease.running(false);
            throw error;
          }
        };
      if (property === 'abort' && reserveGuard)
        return (...args: Parameters<AgentSessionHandle['abort']>) => {
          reserveGuard.stop();
          return target.abort(...args);
        };
      if (property === 'steer' && target.steer)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['steer']>>) => {
          assertOpenAndDispatchable();
          lease.prepareQuotaDispatch();
          try {
            return await target.steer!(...args);
          } catch (error) {
            guard.consumeError(error);
            throw error;
          }
        };
      if (property === 'compactSession' && target.compactSession)
        return async (
          instructions?: string,
          beforeDispatch?: (() => Promise<void>) & { assertCurrent?: () => void },
          reading?: ManualCompactReading,
        ) => {
          assertOpenAndDispatchable();
          if (reserveGuard) {
            await reserveGuard.check('compact');
            assertOpenAndDispatchable();
          }
          const callerAssert = beforeDispatch?.assertCurrent;
          const assertCurrent = () => {
            assertOpenAndDispatchable(true);
            callerAssert?.();
          };
          const guardedBefore = Object.assign(async () => {
            assertCurrent();
            await beforeDispatch?.();
            assertCurrent();
            lease.prepareQuotaDispatch();
          }, { assertCurrent });
          try {
            return await target.compactSession!(instructions, guardedBefore, reading);
          } catch (error) {
            guard.consumeError(error);
            throw error;
          }
        };
      if (property === 'setModel' && target.setModel)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['setModel']>>) => {
          assertOpenAndDispatchable();
          try {
            const result = await target.setModel!(...args);
            currentModel = args[0];
            return result;
          } catch (error) {
            guard.consumeError(error);
            throw error;
          }
        };
      if (typeof property === 'string' && GUARDED_DISPATCH_METHODS.has(property)) {
        const method = Reflect.get(target, property, target);
        if (typeof method === 'function') {
          return (...args: unknown[]) => {
            assertOpenAndDispatchable();
            try {
              const result = method.apply(target, args);
              if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                return (result as Promise<unknown>).catch(error => {
                  guard.consumeError(error);
                  throw error;
                });
              }
              return result;
            } catch (error) {
              guard.consumeError(error);
              throw error;
            }
          };
        }
      }
      if (property === 'close' || property === 'detach') {
        const method = target[property];
        return method
          ? async (...args: Parameters<AgentSessionHandle['close']>) => {
              closing = true;
              if (hostedRegistration && hostedPluginEngineSessions.get(hostedRegistration.sessionId) === hostedEntry) {
                hostedPluginEngineSessions.delete(hostedRegistration.sessionId);
              }
              reserveGuard?.stop();
              stopModelUpdates?.();
              lease.running(true);
              try {
                return await method.apply(target, args);
              } finally {
                lease.release();
              }
            }
          : undefined;
      }
      if (property === 'events')
        return async function* () {
          for await (const event of target.events()) {
            if (event.type === 'error' && isTerminalTurnEvent(event) && !(hosted && guard.consumeEvent(event.data))) {
              lease.observeFailure(event.data, currentModel, 'run');
            }
            if (event.type === 'session_id') {
              if (hosted) {
                try {
                  assertOpenAndDispatchable();
                  await lease.bind([`native:${target.id}`]);
                } catch {
                }
              } else {
                await lease.bind([`native:${target.id}`]);
              }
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

function guardLocalReserve(handle: AgentSessionHandle, options: StartSessionOptions, ref: PluginEngineProviderRef): AgentSessionHandle {
  let model = options.model;
  let closed = false;
  const guard = createLocalReserveGuard(options, ref, 'default', () => model);
  if (!guard) return handle;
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
          model = args[0];
          return result;
        };
      if (property === 'close' || property === 'detach') {
        const finish = target[property];
        return finish && ((...args: Parameters<AgentSessionHandle['close']>) => {
          closed = true;
          guard.stop();
          return finish.apply(target, args);
        });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function wrapHostedUnpooledHandle(
  handle: AgentSessionHandle,
  hosted: { sessionId?: string; owner: string; providerId: string },
  assertOpenAndDispatchable: () => void,
  markClosing: () => void,
): AgentSessionHandle {
  const hostedEntry = hosted.sessionId
    ? { owner: hosted.owner, providerId: hosted.providerId, assertDispatchable: assertOpenAndDispatchable }
    : null;
  if (hosted.sessionId && hostedEntry) hostedPluginEngineSessions.set(hosted.sessionId, hostedEntry);
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'send' || property === 'steer' || property === 'setModel') {
        const method = target[property];
        if (typeof method === 'function') {
          return async (...args: unknown[]) => {
            assertOpenAndDispatchable();
            return await (method as (...callArgs: unknown[]) => Promise<unknown>).apply(target, args);
          };
        }
      }
      if (property === 'compactSession' && target.compactSession) {
        return async (
          instructions?: string,
          beforeDispatch?: (() => Promise<void>) & { assertCurrent?: () => void },
          reading?: ManualCompactReading,
        ) => {
          assertOpenAndDispatchable();
          const callerAssert = beforeDispatch?.assertCurrent;
          const assertCurrent = () => {
            assertOpenAndDispatchable();
            callerAssert?.();
          };
          const guardedBefore = Object.assign(async () => {
            assertCurrent();
            await beforeDispatch?.();
            assertCurrent();
          }, { assertCurrent });
          return target.compactSession!(instructions, guardedBefore, reading);
        };
      }
      if (typeof property === 'string' && GUARDED_DISPATCH_METHODS.has(property)) {
        const method = Reflect.get(target, property, target);
        if (typeof method === 'function') {
          return (...args: unknown[]) => {
            assertOpenAndDispatchable();
            return method.apply(target, args);
          };
        }
      }
      if (property === 'close' || property === 'detach') {
        const method = target[property];
        return method
          ? async (...args: Parameters<AgentSessionHandle['close']>) => {
              markClosing();
              if (hosted.sessionId && hostedPluginEngineSessions.get(hosted.sessionId) === hostedEntry) {
                hostedPluginEngineSessions.delete(hosted.sessionId);
              }
              return await method.apply(target, args);
            }
          : undefined;
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function startHostedUnpooledSession(
  target: BaseAgent,
  options: StartSessionOptions,
  ref: { engineKey: string; providerId: string },
  owner: string,
): Promise<AgentSessionHandle> {
  const keys = [
    options.sessionId ? `task:${options.sessionId}` : '',
    options.resumeSessionId ? `native:${options.resumeSessionId}` : '',
  ].filter(Boolean);
  const startEngineGen = getPluginHarnessRegistry().engineGeneration?.(ref.engineKey);
  let closing = false;
  const assertOpenAndDispatchable = () => {
    if (closing) throw new Error('Subscription account runtime is closing');
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
      throw new Error('Subscription account owner changed');
    }
    if (pluginEngineHasAccountPool(ref.engineKey)
      || (startEngineGen !== undefined && getPluginHarnessRegistry().engineGeneration?.(ref.engineKey) !== startEngineGen)
      || !isPluginEngineDefaultAccountOnBase(ref.engineKey)) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
    }
    if (options.resumeSessionId) {
      for (const key of keys) {
        const existing = readPluginEngineBinding(ref.engineKey, key);
        if (existing && (existing.accountId !== 'default' || (existing.via ?? ref.providerId) !== ref.providerId)) {
          throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
        }
      }
    }
  };
  try {
    assertOpenAndDispatchable();
  } catch (error) {
    throw new AgentStartupStoppedError(error);
  }
  const capability: NativeSubscriptionAccount = {
    id: 'plugin-engine:default',
    configDir: '',
    defaultProfile: true,
    assertCurrent: assertOpenAndDispatchable,
    readState: async () => ({ authenticated: true }),
  };
  const handle = await target.startSession({ ...options, [NATIVE_SUBSCRIPTION_ACCOUNT]: capability });
  try {
    assertOpenAndDispatchable();
  } catch (error) {
    closing = true;
    await handle.close?.().catch(() => {});
    throw new AgentStartupStoppedError(error);
  }
  return wrapHostedUnpooledHandle(
    handle,
    { sessionId: options.sessionId, owner, providerId: ref.providerId },
    assertOpenAndDispatchable,
    () => { closing = true; },
  );
}

export function withPluginEngineAccounts<T extends BaseAgent>(agent: T): T {
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'startSession')
        return async (options: StartSessionOptions) => {
          const ref = parsePluginEngineProviderId(options.providerId);
          if (!ref || ref.hostProviderId) return target.startSession(options);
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
          const pooled = pluginEngineHasAccountPool(ref.engineKey);
          const hosted = Boolean(options.deviceHosted);
          if (!pooled && !routedAccountId) {
            if (ref.suffix !== null) {
              throw new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable'));
            }
            if (reservePercent && reservePercent > 0) {
              const hold = await readBoundPluginEngineReserveHold(
                ref.providerId, options.sessionId ?? '', options.model, reservePercent, options.resumeSessionId,
              ).catch(() => undefined);
              if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
                throw new AgentStartupStoppedError(new Error('Subscription account owner changed'));
              if (hold) throw new AgentStartupStoppedError(poolReserveHoldError([hold]));
            }
            return hosted ? startHostedUnpooledSession(target, options, ref, owner)
              : guardLocalReserve(await target.startSession(options), options, ref);
          }
          const keys = [
            options.sessionId ? `task:${options.sessionId}` : '',
            options.resumeSessionId ? `native:${options.resumeSessionId}` : '',
          ].filter(Boolean);
          if (hosted && !routedAccountId && options.resumeSessionId && !keys.some(key => readPluginEngineBinding(ref.engineKey, key))) {
            if (ref.suffix !== null || options.deviceHosted?.guest) {
              throw new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable'));
            }
            if (!isPluginEngineDefaultAccountOnBase(ref.engineKey)) {
              const pool = readPluginEnginePool(ref.engineKey);
              const defaultAccount = pool?.accounts.find(entry => entry.id === 'default');
              const canProbeDefault = Boolean(
                pool && defaultAccount && (pool.placement?.default ?? null) === null
                && !defaultAccount.paused && !defaultAccount.pendingRemoteExposureConfirmation
                && !defaultAccount.reloginIdentity && !defaultAccount.reloginAccountKey && !defaultAccount.reloginRequireEmail,
              );
              if (canProbeDefault) {
                await refreshPluginEngineAccountForSend(ref.engineKey, 'default', false).catch(() => {});
                if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
                  throw new AgentStartupStoppedError(new Error('Subscription account owner changed'));
                }
              }
              if (!isPluginEngineDefaultAccountOnBase(ref.engineKey)) {
                throw new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable'));
              }
            }
          }
          const tried = new Set<string>();
          let lastFailure: unknown;
          for (;;) {
            let lease: PluginEngineAccountLease | null;
            try {
              lease = await acquirePluginEngineAccount(ref.providerId, options.model, keys, {
                resuming: !!options.resumeSessionId,
                ...(hosted ? { stayOnProvider: true } : {}),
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
              if (ref.suffix !== null) {
                throw new AgentStartupStoppedError(new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable'));
              }
              return hosted ? startHostedUnpooledSession(target, options, ref, owner)
                : guardLocalReserve(await target.startSession(options), options, ref);
            }
            const current = lease;
            const guard = createDispatchGuardTracker();
            let handle: AgentSessionHandle | undefined;
            try {
              handle = await target.startSession({ ...options, [NATIVE_SUBSCRIPTION_ACCOUNT]: accountCapability(current, guard) });
              current.assertDispatchable();
              if (startedWithoutRequestedModel(ref.engineKey, options, handle)) throw new PluginEngineAccountModelUnavailableError();
              await current.bind([...keys, `native:${handle.id}`]);
              current.assertDispatchable();
              return wrapHandle(
                handle,
                current,
                options,
                ref,
                hosted,
                guard,
                hosted && options.sessionId ? { sessionId: options.sessionId, owner, providerId: ref.providerId } : undefined,
              );
            } catch (error) {
              let failure: unknown = error;
              const guardRejected = guard.consumeError(error);
              const modelMissing = error instanceof PluginEngineAccountModelUnavailableError;
              const switchable = modelMissing || (!(hosted && (handle || guardRejected))
                && current.observeFailure(error, options.model, 'start'));
              let stopped = false;
              if (handle) {
                try {
                  await handle.close?.();
                } finally {
                  current.release();
                  stopped = true;
                  const stoppedError = new AgentStartupStoppedError(error);
                  failure = modelMissing ? Object.assign(stoppedError, { code: PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE }) : stoppedError;
                }
              } else if (error instanceof AgentStartupStoppedError || error instanceof AgentNotAuthenticatedError) {
                current.release();
                stopped = true;
              } else if (error instanceof AgentStartupCleanupPendingError) {
                void error.whenStopped.then(() => current.release(), () => {});
              } else if (guard.isDirectError(error)) {
                current.release();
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
