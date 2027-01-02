import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readModelGroupReserveForDispatch, readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import type { RemoteSubscriptionInvoke } from '../subscription-accounts/runtime.js';
import { parsePluginEngineProviderId, pluginEngineProviderId } from './ids.js';
import {
  acquirePluginEngineAccount,
  anyPluginEngineAccountPool,
  canSwitchPluginEngineAccount,
  accountOffersSwitchModel,
  needsPluginAccountModelHandoff,
  pluginEngineHasAccountPool,
  readPluginEngineAccountBlocked,
  readPluginEngineAccountReserveHold,
  readPluginEngineTaskAccount,
  readRemotePluginEngineAccount,
  refreshPluginEngineAccountForSend,
} from './runtime.js';
import { effectivePluginEnginePool, type PluginEngineBinding } from './store.js';

export interface PluginEngineFailoverSession {
  status: string;
  providerId: string | null;
  agentKind?: string | null;
  model?: string | null;
  sdkSessionId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export interface PluginEngineFailoverDeps {
  readSession(id: string): Promise<PluginEngineFailoverSession | null>;
  isRunning(id: string): boolean;
  rebuild(id: string, assertCurrent: () => void): Promise<void>;
  invokeRemote?: RemoteSubscriptionInvoke;
  log?(message: string, fields: Record<string, unknown>): void;
}

export interface PluginEngineModelSwitchDeps extends Pick<PluginEngineFailoverDeps, 'isRunning' | 'rebuild'> {
  assertSelectionCurrent(): void;
  detachModelGroup?: boolean;
}

interface TaskAccount {
  providerId: string;
  routeProviderId: string;
  engineKey: string;
  accountId: string;
  model: string | undefined;
  binding: PluginEngineBinding;
}

function taskAccount(sessionId: string, row: PluginEngineFailoverSession | null): TaskAccount | null {
  if (!row || row.status === 'deleted' || row.remoteHostId || row.agentDeviceId || row.agentKind !== 'acp') return null;
  const ref = parsePluginEngineProviderId(row.providerId);
  if (!ref || ref.hostProviderId || !pluginEngineHasAccountPool(ref.engineKey)) return null;
  const binding = readPluginEngineTaskAccount(ref.engineKey, sessionId, row.sdkSessionId ?? undefined)
    ?? (row.sdkSessionId ? { accountId: 'default' } : undefined);
  if (!binding) return null;
  const pool = effectivePluginEnginePool(ref.engineKey);
  const suffix = pool.placement?.[binding.accountId] ?? null;
  return {
    providerId: pool.accounts.some(account => account.id === binding.accountId)
      ? pluginEngineProviderId(ref.engineKey, suffix) : ref.providerId,
    routeProviderId: ref.providerId,
    engineKey: ref.engineKey,
    accountId: binding.accountId,
    model: row.model ?? undefined,
    binding,
  };
}

async function handOff(
  sessionId: string,
  row: PluginEngineFailoverSession,
  task: TaskAccount,
  deps: Pick<PluginEngineFailoverDeps, 'isRunning' | 'rebuild' | 'log'> & { assertSelectionCurrent?: () => void },
  reason: 'disabled' | 'blocked' | 'model' | 'belowReserve' | 'quotaUnreadable',
  reservePercent: number,
): Promise<boolean> {
  const owner = activeOwnerScopeKey();
  const lease = await acquirePluginEngineAccount(task.providerId, task.model, [], {
    resuming: false, exclude: new Set([task.accountId]), stayOnProvider: reason === 'model', modelSwitch: reason === 'model',
    ...(reservePercent > 0 ? { reservePercent } : {}),
  });
  if (!lease) return false;
  try {
    const assertCurrent = () => {
      deps.assertSelectionCurrent?.();
      if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription account owner changed');
      lease.assertDispatchable();
      if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
      if ((readPluginEngineTaskAccount(task.engineKey, sessionId, row.sdkSessionId ?? undefined)?.accountId ?? 'default') !== task.accountId)
        throw new Error('The task subscription account changed');
    };
    assertCurrent();
    if (row.sdkSessionId || reason === 'model') await deps.rebuild(sessionId, assertCurrent);
    assertCurrent();
    if (reason === 'model' && (!task.model || !accountOffersSwitchModel(task.providerId, lease.accountId, task.model)))
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The selected account no longer offers this model');
    await lease.bind([`task:${sessionId}`], task.routeProviderId, deps.assertSelectionCurrent, true);
    if (reason !== 'model') lease.reserveForTask(sessionId);
    deps.log?.('plugin engine account: moved task before send', {
      sessionId, engine: task.engineKey, reason, from: task.accountId, to: lease.accountId,
    });
    return true;
  } finally {
    lease.release();
  }
}

export async function preparePluginEngineModelSwitch(
  sessionId: string,
  row: PluginEngineFailoverSession,
  model: string,
  deps: PluginEngineModelSwitchDeps,
): Promise<boolean> {
  if (row.remoteHostId || row.agentDeviceId || row.model === model) return false;
  const task = taskAccount(sessionId, row);
  if (!task) return false;
  const owner = activeOwnerScopeKey();
  const session = { sessionId, nativeSessionId: row.sdkSessionId || undefined };
  if (!await needsPluginAccountModelHandoff(task.providerId, task.accountId, model, session)) return false;
  if (task.providerId !== task.routeProviderId || deps.isRunning(sessionId)
    || (!deps.detachModelGroup && await readModelGroupRoutedAccount(sessionId, task.routeProviderId)))
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Cannot switch the task subscription account');
  const reservePercent = await readModelGroupReserveForDispatch(sessionId, task.routeProviderId, model) ?? 0;
  if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription account owner changed');
  if (!await handOff(sessionId, row, { ...task, model }, deps, 'model', reservePercent))
    throw new Error('No subscription account is available');
  return true;
}

export async function preparePluginEngineAccountForSend(sessionId: string, deps: PluginEngineFailoverDeps): Promise<boolean> {
  const local = anyPluginEngineAccountPool();
  if (!local && !deps.invokeRemote) return false;
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription account owner changed');
  };
  const read = await deps.readSession(sessionId);
  assertOwner();
  const row = read && { ...read };
  if (row && row.status !== 'deleted' && !row.remoteHostId && row.agentDeviceId
    && !isProviderShareAgentDeviceId(row.agentDeviceId) && row.agentKind === 'acp') {
    if (!deps.invokeRemote || !row.sdkSessionId || deps.isRunning(sessionId)) return false;
    let remote: Awaited<ReturnType<typeof readRemotePluginEngineAccount>>;
    try {
      remote = await readRemotePluginEngineAccount(row, deps.invokeRemote);
    } catch {
      assertOwner();
      return false;
    }
    assertOwner();
    if (!remote) return false;
    if (remote.disabled) {
      if (!remote.available) throw new Error('No subscription account is available');
    } else if (!remote.blocked || !remote.available) {
      return false;
    }
    const assertCurrent = () => {
      assertOwner();
      if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
    };
    const current = await deps.readSession(sessionId);
    assertCurrent();
    if (!current || current.status === 'deleted' || current.providerId !== row.providerId
      || current.agentDeviceId !== row.agentDeviceId || current.remoteHostId !== row.remoteHostId
      || current.model !== row.model || current.sdkSessionId !== row.sdkSessionId)
      throw new Error('The task route changed');
    await deps.rebuild(sessionId, assertCurrent);
    deps.log?.('plugin engine account: moved remote task before send', {
      sessionId, deviceId: row.agentDeviceId, reason: remote.disabled ? 'disabled' : 'blocked',
    });
    return true;
  }
  if (!local) return false;
  const task = taskAccount(sessionId, row);
  if (!row || !task) return false;
  if (await readModelGroupRoutedAccount(sessionId, task.routeProviderId)) return false;
  assertOwner();
  const reservePercent = task.model
    ? await readModelGroupReserveForDispatch(sessionId, task.routeProviderId, task.model) ?? 0 : 0;
  assertOwner();
  const pool = effectivePluginEnginePool(task.engineKey);
  const account = pool.accounts.find(entry => entry.id === task.accountId);
  if (account && !account.paused) {
    if (deps.isRunning(sessionId)) return false;
    const placement = pool.placement?.[task.accountId] ?? null;
    if (pool.accounts.filter(entry => (pool.placement?.[entry.id] ?? null) === placement).length < 2) return false;
    await refreshPluginEngineAccountForSend(task.engineKey, task.accountId, task.model);
    assertOwner();
    const session = { sessionId, nativeSessionId: row.sdkSessionId || undefined };
    const reason = readPluginEngineAccountBlocked(task.engineKey, task.accountId, task.model, task.binding, session) ? 'blocked'
      : await readPluginEngineAccountReserveHold(task.engineKey, task.accountId, task.model, reservePercent);
    assertOwner();
    if (!reason || deps.isRunning(sessionId)) return false;
    try {
      return await handOff(sessionId, row, task, deps, reason, reservePercent);
    } catch {
      return false;
    }
  }
  if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
  if (!(await handOff(sessionId, row, task, deps, 'disabled', reservePercent))) throw new Error('No subscription account is available');
  return true;
}

export async function canSwitchPluginEngineTaskAccount(
  sessionId: string,
  readSession: PluginEngineFailoverDeps['readSession'],
  invokeRemote?: RemoteSubscriptionInvoke,
): Promise<boolean> {
  const local = anyPluginEngineAccountPool();
  if (!local && !invokeRemote) return false;
  const row = await readSession(sessionId);
  if (row && row.status !== 'deleted' && !row.remoteHostId && row.agentDeviceId
    && !isProviderShareAgentDeviceId(row.agentDeviceId) && row.agentKind === 'acp') {
    if (!invokeRemote || !row.sdkSessionId) return false;
    try {
      const remote = await readRemotePluginEngineAccount(row, invokeRemote);
      return !!remote && remote.available && (remote.blocked || remote.disabled);
    } catch {
      return false;
    }
  }
  if (!local) return false;
  const task = taskAccount(sessionId, row);
  const session = { sessionId, nativeSessionId: row?.sdkSessionId || undefined };
  if (!task || !readPluginEngineAccountBlocked(task.engineKey, task.accountId, task.model, task.binding, session)) return false;
  if (await readModelGroupRoutedAccount(sessionId, task.routeProviderId)) return false;
  return canSwitchPluginEngineAccount(task.providerId, sessionId, task.model, {
    nativeSessionId: row?.sdkSessionId ?? undefined,
    accountId: task.accountId,
  });
}
