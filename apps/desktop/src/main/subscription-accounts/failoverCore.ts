import type { AgentKind } from '@cindy/model-providers';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { readAccountBinding, readPool } from './store.js';
import { accountProviderId, providerAccounts } from './placement.js';
import { apiKeyPoolAllowsAutoSwitch, apiKeyPoolMembers, hasApiKeyPoolWithMultipleMembers } from './apiKeyMembers.js';
import type { AccountSwitchLease, SubscriptionAccountSwitchRuntime } from './accountSwitchRuntime.js';
import type { RemoteSubscriptionInvoke } from './runtime.js';
import { readTaskPoolAccount, type TaskPoolAccount } from './taskAccount.js';
import { getSessionSubscriptionAccountSignal, readSessionSubscriptionAccountBinding } from './session.js';
import { readModelGroupReserveForDispatch, readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';

export interface AccountFailoverSession {
  status: string;
  providerId: string | null;
  agentKind?: string | null;
  model?: string | null;
  sdkSessionId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export interface AccountFailoverDeps {
  readSession(id: string): Promise<AccountFailoverSession | null>;
  isRunning(id: string): boolean;
  rebuild(id: string, assertCurrent: () => void): Promise<void>;
  moveRoute?(id: string, providerId: string, assertCurrent: () => void, fromProviderId: string): Promise<void>;
  invokeRemote?: RemoteSubscriptionInvoke;
  log?(message: string, fields: Record<string, unknown>): void;
}

interface BoundAccount extends TaskPoolAccount {
  model: string | undefined;
}

function failoverAgentKind(agentKind: string | null | undefined): AgentKind {
  if (agentKind === 'cc' || agentKind === 'claude-code') return 'claude-code';
  if (agentKind === 'pi') return 'pi';
  return 'codex';
}

function boundAccount(sessionId: string, row: AccountFailoverSession): BoundAccount | null {
  const task = readTaskPoolAccount(sessionId, row);
  if (!task) return null;
  const pool = readPool(task.provider);
  const keys = task.provider === 'openai' ? apiKeyPoolMembers(task.providerId).length : 0;
  if (!pool || (keys && !apiKeyPoolAllowsAutoSwitch(task.providerId)) || (pool.disconnected && task.providerId === task.provider)
    || providerAccounts(task.provider, pool.accounts, task.providerId).length + keys < 2) return null;
  return { ...task, model: row.model ?? undefined };
}

async function routeAdmits(runtime: SubscriptionAccountSwitchRuntime, bound: BoundAccount): Promise<boolean> {
  return runtime.subscriptionRouteAllowsModel(bound.providerId, bound.model);
}

function hasMultiAccountPool(): boolean {
  if (hasApiKeyPoolWithMultipleMembers()) return true;
  return (['anthropic', 'openai'] as const).some((provider) => {
    const pool = readPool(provider);
    if (!pool) return false;
    const counts = new Map<string, number>();
    for (const account of pool.accounts) {
      const owner = accountProviderId(provider, account.id);
      if (pool.disconnected && owner === provider) continue;
      if (provider === 'openai' && apiKeyPoolMembers(owner).length) return true;
      const count = (counts.get(owner) ?? 0) + 1;
      if (count > 1) return true;
      counts.set(owner, count);
    }
    return false;
  });
}

export function isLocalSubscriptionMultiAccountTurn(sessionId: string): boolean {
  let binding;
  try {
    binding = readSessionSubscriptionAccountBinding(sessionId);
  } catch {
    return false;
  }
  if (!binding || binding.deviceHosted || binding.mixedOpenAiPool) return false;
  const provider = binding.account.id.endsWith(`:openai:${binding.poolAccountId}`)
    ? 'openai'
    : binding.account.id.endsWith(`:anthropic:${binding.poolAccountId}`)
      ? 'anthropic'
      : null;
  if (!provider) return false;
  const pool = readPool(provider);
  if (!pool) return false;
  const owner = accountProviderId(provider, binding.poolAccountId);
  if (pool.disconnected && owner === provider) return false;
  return providerAccounts(provider, pool.accounts, owner).length >= 2;
}

type ResolveHistoryHome = (threadId: string) => Promise<string | undefined>;

function localCodexSwitchSource(sessionId: string, row: AccountFailoverSession) {
  if (row.status === 'deleted' || row.remoteHostId || row.agentDeviceId || row.agentKind !== 'codex'
    || row.providerId !== 'openai' || !row.sdkSessionId || !row.model || isAppSessionBoundaryPending()) return null;
  const pool = readPool('openai');
  if (!pool || !apiKeyPoolAllowsAutoSwitch('openai')) return null;
  const taskBinding = () => readAccountBinding(`task:${sessionId}`, 'openai');
  const nativeBinding = () => readAccountBinding(`native:${row.sdkSessionId}`, 'openai');
  const taskId = taskBinding()?.accountId;
  const nativeId = nativeBinding()?.accountId;
  if (taskId && nativeId && taskId !== nativeId) return null;
  const original = readTaskPoolAccount(sessionId, row);
  if (!original && (taskId || nativeId)) return null;
  const unchanged = () => taskBinding()?.accountId === taskId && nativeBinding()?.accountId === nativeId;
  return { pool, original, unchanged, threadId: row.sdkSessionId, model: row.model };
}

export function maySwitchOrphanedCodexAccount(
  runtime: SubscriptionAccountSwitchRuntime,
  sessionId: string,
  live: Omit<AccountFailoverSession, 'status' | 'providerId'> | null | undefined,
): boolean {
  if (!live) return false;
  const source = localCodexSwitchSource(sessionId, {
    status: 'active', providerId: getSessionProvider(sessionId), agentKind: live.agentKind, model: live.model,
    sdkSessionId: live.sdkSessionId, remoteHostId: live.remoteHostId, agentDeviceId: live.agentDeviceId,
  });
  if (!source) return false;
  const oldId = source.original?.accountId ?? 'default';
  return runtime.isOrphanedCodexAccount(sessionId, oldId)
    && providerAccounts('openai', source.pool.accounts).some(account => !account.paused && account.id !== oldId);
}

async function readOrphanedCodexSwitch(
  runtime: SubscriptionAccountSwitchRuntime,
  sessionId: string,
  row: AccountFailoverSession,
  readSession: AccountFailoverDeps['readSession'],
  resolveHome: ResolveHistoryHome | undefined,
  owner: string,
): Promise<string | null> {
  const currentOwner = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  if (!currentOwner()) return null;
  const source = localCodexSwitchSource(sessionId, row);
  if (!source) return null;
  const { original, threadId, model, unchanged } = source;
  let historyAccountId: string | undefined;
  if (!original && resolveHome) {
    const home = await resolveHome(threadId);
    if (!home || !currentOwner()) return null;
    historyAccountId = runtime.codexSubscriptionAccountForHistoryHome(home, sessionId);
  }
  const id = original?.accountId ?? historyAccountId;
  if (!id) return null;
  const eligible = () => {
    if (!currentOwner() || !runtime.isOrphanedCodexAccount(sessionId, id) || !apiKeyPoolAllowsAutoSwitch('openai')) return false;
    if (!unchanged()) return false;
    const task = readTaskPoolAccount(sessionId, row);
    return original ? task?.accountId === id && task.providerId === 'openai' : !task;
  };
  if (!eligible() || await readModelGroupRoutedAccount(sessionId, 'openai') || !eligible()
    || !runtime.subscriptionRouteAllowsModel('openai', model)) return null;
  await runtime.acquireSubscriptionAccount('openai', model, [], false, {
    agent: 'codex', exclude: new Set([id]), resuming: false, planQuotaOnly: true, dryRun: true,
  });
  if (!eligible()) return null;
  const latest = await readSession(sessionId);
  if (!latest || latest.status !== row.status || latest.providerId !== row.providerId || latest.model !== row.model
    || latest.agentKind !== row.agentKind || latest.sdkSessionId !== row.sdkSessionId
    || latest.remoteHostId || latest.agentDeviceId || !eligible()) return null;
  return `local#openai:${id}`;
}

export async function readSubscriptionAccountSwitch(
  runtime: SubscriptionAccountSwitchRuntime,
  sessionId: string,
  readSession: AccountFailoverDeps['readSession'],
  invokeRemote?: RemoteSubscriptionInvoke,
  resolveHome?: ResolveHistoryHome,
  orphanOnly = false,
): Promise<string | null> {
  const owner = activeOwnerScopeKey();
  const local = !orphanOnly && hasMultiAccountPool();
  if (!local && !invokeRemote && !readPool('openai')) return null;
  const read = await readSession(sessionId);
  const row = read && { ...read };
  if (!row || row.status === 'deleted' || row.remoteHostId || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return null;
  if (row.agentDeviceId) {
    return !orphanOnly && invokeRemote && runtime.remote
      ? runtime.remote.readRemoteSubscriptionAccountSwitch({ ...row, agentKind: row.agentKind ?? '' }, invokeRemote)
      : null;
  }
  const orphan = await readOrphanedCodexSwitch(runtime, sessionId, row, readSession, resolveHome, owner).catch(() => null);
  if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return null;
  if (orphanOnly || orphan) return orphan;
  const bound = local ? boundAccount(sessionId, row) : null;
  const agent = failoverAgentKind(row.agentKind);
  const reason = bound && runtime.readSubscriptionAccountBlockReason(bound.provider, bound.accountId, bound.model, agent);
  if (!bound || !reason) return null;
  if (await readModelGroupRoutedAccount(sessionId, bound.providerId)) return null;
  if (!(await routeAdmits(runtime, bound))) return null;
  try {
    await runtime.acquireSubscriptionAccount(bound.providerId, bound.model, [], false, {
      includeApiKeys: true, agent, exclude: new Set([bound.accountId]), planQuotaOnly: reason === 'plan-exhausted', dryRun: true,
    });
    return `local#${bound.provider}:${bound.accountId}`;
  } catch {
    return null;
  }
}

export async function canSwitchSubscriptionAccount(
  runtime: SubscriptionAccountSwitchRuntime,
  sessionId: string,
  readSession: AccountFailoverDeps['readSession'],
  invokeRemote?: RemoteSubscriptionInvoke,
  resolveHome?: ResolveHistoryHome,
): Promise<boolean> {
  return (await readSubscriptionAccountSwitch(runtime, sessionId, readSession, invokeRemote, resolveHome)) !== null;
}

export async function captureLocalAccountSwitchGuard(
  sessionId: string,
  readSession: AccountFailoverDeps['readSession'],
): Promise<(() => Promise<void>) | null> {
  const owner = activeOwnerScopeKey();
  const row = await readSession(sessionId);
  const original = row && readTaskPoolAccount(sessionId, row);
  if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()
    || !row || !original || original.provider !== 'openai') return null;
  const model = row.model, agent = row.agentKind;
  return async () => {
    const latest = await readSession(sessionId);
    const current = latest && readTaskPoolAccount(sessionId, latest);
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()
      || !latest || latest.model !== model || latest.agentKind !== agent
      || !current || current.provider !== original.provider || current.providerId !== original.providerId
      || current.accountId === original.accountId || !apiKeyPoolAllowsAutoSwitch(original.providerId)) {
      throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The replacement account is no longer available');
    }
  };
}

export async function prepareSubscriptionAccountFailover(
  runtime: SubscriptionAccountSwitchRuntime,
  sessionId: string,
  deps: AccountFailoverDeps,
): Promise<boolean> {
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription account owner changed');
  };
  const local = hasMultiAccountPool();
  if (!local && !deps.invokeRemote) return false;
  const read = await deps.readSession(sessionId);
  assertOwner();
  const row = read && { ...read };
  if (row?.agentDeviceId && row.providerId && row.providerId !== 'openai' && row.providerId !== 'anthropic') {
    if (!deps.invokeRemote || !runtime.remote || !deps.moveRoute || deps.isRunning(sessionId)) return false;
    let available: Awaited<ReturnType<NonNullable<SubscriptionAccountSwitchRuntime['remote']>['readRemoteSubscriptionAccountHandoff']>>;
    try {
      available = await runtime.remote.readRemoteSubscriptionAccountHandoff({ ...row, agentKind: row.agentKind ?? '' }, deps.invokeRemote);
    } catch {
      assertOwner();
      return false;
    }
    assertOwner();
    if (!available?.available || (!available.blocked && !available.paused)) return false;
    const destination = available.replacementProviderId ?? row.providerId;
    const assertCurrent = () => {
      assertOwner();
      if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
    };
    const assertSource = async (afterRebuild: boolean) => {
      const current = await deps.readSession(sessionId);
      assertCurrent();
      if (!current || current.status === 'deleted' || current.providerId !== row.providerId
        || current.agentDeviceId !== row.agentDeviceId || current.remoteHostId !== row.remoteHostId
        || current.model !== row.model
        || (afterRebuild ? !!current.sdkSessionId : current.sdkSessionId !== row.sdkSessionId))
        throw new Error('The task route changed');
    };
    await assertSource(false);
    if (row.sdkSessionId) await deps.rebuild(sessionId, assertCurrent);
    await assertSource(true);
    if (destination !== row.providerId) await deps.moveRoute(sessionId, destination, assertCurrent, row.providerId);
    deps.log?.('subscription account failover: moved remote legacy task before send', { sessionId });
    return true;
  }
  if (!local) return false;
  const bound = row && boundAccount(sessionId, row);
  if (!row || !bound || deps.isRunning(sessionId)) return false;
  const agent = failoverAgentKind(row.agentKind);
  let reason: ReturnType<typeof runtime.readSubscriptionAccountBlockReason> | Awaited<ReturnType<typeof runtime.readSubscriptionAccountReserveHold>>
    = runtime.readSubscriptionAccountBlockReason(bound.provider, bound.accountId, bound.model, agent);
  const stillBound = async () => {
    const latest = await deps.readSession(sessionId);
    assertOwner();
    if (!latest || latest.sdkSessionId !== row.sdkSessionId || latest.model !== row.model
      || latest.providerId !== row.providerId || latest.agentKind !== row.agentKind) return false;
    const current = readTaskPoolAccount(sessionId, latest);
    return current?.accountId === bound.accountId && current.providerId === bound.providerId && !deps.isRunning(sessionId);
  };
  const reservePercent = bound.model
    ? await readModelGroupReserveForDispatch(sessionId, bound.providerId, bound.model) ?? 0 : 0;
  assertOwner();
  if (!reason && reservePercent > 0) {
    reason = await runtime.readSubscriptionAccountReserveHold(bound.provider, bound.accountId, bound.model, reservePercent);
    assertOwner();
    if (reason && !(await stillBound())) return false;
  }
  const refreshUsage = !reason && bound.provider === 'anthropic' && !getSessionSubscriptionAccountSignal(sessionId)
    ? runtime.prepareClaudeUsageRefreshForFailover(bound.accountId) : undefined;
  if (!reason && !refreshUsage) return false;
  if (await readModelGroupRoutedAccount(sessionId, bound.providerId)) return false;
  assertOwner();
  if (bound.previousProviderId && !deps.moveRoute) return false;
  if (!(await routeAdmits(runtime, bound))) return false;
  assertOwner();
  if (refreshUsage) {
    await refreshUsage();
    assertOwner();
    reason = runtime.readSubscriptionAccountBlockReason(bound.provider, bound.accountId, bound.model, agent);
    if (!reason || await readModelGroupRoutedAccount(sessionId, bound.providerId)) return false;
    assertOwner();
    if (!(await stillBound()) || getSessionSubscriptionAccountSignal(sessionId)
      || !runtime.subscriptionRouteAllowsModel(bound.providerId, bound.model)) return false;
  }
  let lease: AccountSwitchLease | null;
  try {
    lease = await runtime.acquireSubscriptionAccount(bound.providerId, bound.model, [], false, {
      includeApiKeys: true, agent, exclude: new Set([bound.accountId]),
      planQuotaOnly: reason === 'plan-exhausted' || (bound.provider === 'openai' && (reason === 'belowReserve' || reason === 'quotaUnreadable')),
      ...(reservePercent > 0 ? { reservePercent } : {}),
    });
  } catch {
    return false;
  }
  if (!lease) return false;
  try {
    const assertCurrent = () => {
      assertOwner();
      lease!.assertDispatchable();
      if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
      const current = readTaskPoolAccount(sessionId, row);
      if (current?.accountId !== bound.accountId || current.providerId !== bound.providerId)
        throw new Error('The task subscription account changed');
    };
    assertCurrent();
    if (row.sdkSessionId) await deps.rebuild(sessionId, assertCurrent);
    assertCurrent();
    if (bound.previousProviderId) {
      const latest = await deps.readSession(sessionId);
      if (latest?.providerId !== bound.previousProviderId) throw new Error('The task route changed');
      await deps.moveRoute!(sessionId, bound.providerId, assertCurrent, bound.previousProviderId);
      assertCurrent();
    }
    await lease.bind([`task:${sessionId}`]);
    lease.reserveForTask(sessionId);
    deps.log?.('subscription account failover: moved task before send', {
      sessionId, provider: bound.provider, from: bound.accountId, to: lease.accountId, reason,
      ...(bound.previousProviderId ? { mergedRoute: true } : {}),
    });
    return true;
  } finally {
    lease.release();
  }
}
