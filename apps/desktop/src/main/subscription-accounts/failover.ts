/**
 * Accounts inside one provider fail over like provider group members (2026-11-11 user decision;
 * provider-groups.md §5 发送前核对额度 and §6.1 自动换电脑, subscription-account-pools.md).
 *
 * A task stays on its bound account while that account works. Before the next send (a user
 * message, a retry or an automatic continuation), a bound account that remembers a real failure
 * (usage limit, sign-in, overload), whose trusted quota for the task model is exhausted, or that
 * is signed out moves the task to another usable account chosen by the pool policy. A ChatGPT
 * account whose plan window is used up may still run on credits, so it only moves to an account
 * with plan quota left (2026-11-24 user decision). The running turn is never interrupted, and with
 * nowhere to go the message is sent to the original account.
 *
 * Paused or removed accounts are handled by their own pre-send handoff, not here. A same-account
 * remote Agent task is handed off by the native-session recovery before send
 * (`needsSubscriptionAccountHandoff`); its executing computer picks the replacement account.
 *
 * Every local pool task can move (2026-11-13 user decision): after the merge users can no longer
 * switch connections by hand, so tasks on a merged legacy Codex connection, or bound to an account
 * that came from one, move like any other. A task still routed through the old connection id
 * continues on the merged `openai` route, whose own model switches must allow its model.
 */
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readPool } from './store.js';
import { accountProviderId, providerAccounts } from './placement.js';
import { apiKeyPoolAllowsAutoSwitch, apiKeyPoolMembers, hasApiKeyPoolWithMultipleMembers } from './apiKeyMembers.js';
import {
  acquireSubscriptionAccount,
  readRemoteSubscriptionAccountSwitch,
  readRemoteSubscriptionAccountHandoff,
  readSubscriptionAccountBlockReason,
  type RemoteSubscriptionInvoke,
} from './runtime.js';
import { readTaskPoolAccount, type TaskPoolAccount } from './taskAccount.js';
import { readSessionSubscriptionAccountBinding } from './session.js';
import { subscriptionRouteAllowsModel } from './legacyAccountAccess.js';
import { readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';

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
  /** A running turn, including background work after the main turn, is never moved. */
  isRunning(id: string): boolean;
  /**
   * Retires this task's idle runtime and durably saves a context handoff for a fresh native
   * session on the same route. Must call `assertCurrent` before committing.
   */
  rebuild(id: string, assertCurrent: () => void): Promise<void>;
  /**
   * Moves an idle task off a merged connection id onto the account's current provider
   * (runtime routing and the saved task source), after its context handoff. Must call
   * `assertCurrent` before writing. Without it such tasks stay on their account.
   */
  moveRoute?(id: string, providerId: string, assertCurrent: () => void, fromProviderId: string): Promise<void>;
  /** Owner-only session-account read on the task's executing computer. */
  invokeRemote?: RemoteSubscriptionInvoke;
  log?(message: string, fields: Record<string, unknown>): void;
}

interface BoundAccount extends TaskPoolAccount {
  model: string | undefined;
}

/** Local pool task with at least two accounts to choose from; SSH and other computers are excluded. */
function boundAccount(sessionId: string, row: AccountFailoverSession): BoundAccount | null {
  const task = readTaskPoolAccount(sessionId, row);
  if (!task) return null;
  const pool = readPool(task.provider);
  const keys = task.provider === 'openai' ? apiKeyPoolMembers(task.providerId).length : 0;
  if (!pool || (keys && !apiKeyPoolAllowsAutoSwitch(task.providerId)) || (pool.disconnected && task.providerId === task.provider)
    || providerAccounts(task.provider, pool.accounts, task.providerId).length + keys < 2) return null;
  return { ...task, model: row.model ?? undefined };
}

/** A task leaving a merged connection id also needs the merged route to allow its model. */
async function routeAdmits(bound: BoundAccount): Promise<boolean> {
  return subscriptionRouteAllowsModel(bound.providerId, bound.model);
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

/**
 * Synchronous hint for a live local pure-subscription multi-account turn (mixed pools use
 * `isLocalAccountPoolTurn`). `readSubscriptionAccountSwitch` still verifies eligibility,
 * Smart Routing ownership, and an available sibling account before switching.
 */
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

/**
 * The bound account this task would move away from when another account can take it right now
 * (used to continue a failed turn at once); null otherwise. A same-account remote Agent task asks
 * its executing computer, whose next fresh start picks the replacement; SSH and provider shares
 * never move. The token only identifies the account within this task (no identity or directory).
 */
export async function readSubscriptionAccountSwitch(
  sessionId: string,
  readSession: AccountFailoverDeps['readSession'],
  invokeRemote?: RemoteSubscriptionInvoke,
): Promise<string | null> {
  const local = hasMultiAccountPool();
  // Most tasks have no multi-account pool anywhere: skip the session read entirely.
  if (!local && !invokeRemote) return null;
  const row = await readSession(sessionId);
  if (!row || row.status === 'deleted' || row.remoteHostId) return null;
  if (row.agentDeviceId) {
    return invokeRemote
      ? readRemoteSubscriptionAccountSwitch({ ...row, agentKind: row.agentKind ?? '' }, invokeRemote)
      : null;
  }
  const bound = local ? boundAccount(sessionId, row) : null;
  const agent = row.agentKind === 'pi' ? 'pi' : 'codex';
  const reason = bound && readSubscriptionAccountBlockReason(bound.provider, bound.accountId, bound.model, agent);
  if (!bound || !reason) return null;
  // Smart Routing moves its account-source tasks itself, only to sources the route allows (model-groups.md §3.5).
  if (await readModelGroupRoutedAccount(sessionId, bound.providerId)) return null;
  if (!(await routeAdmits(bound))) return null;
  try {
    await acquireSubscriptionAccount(bound.providerId, bound.model, [], false, {
      includeApiKeys: true, agent, exclude: new Set([bound.accountId]), planQuotaOnly: reason === 'plan-exhausted', dryRun: true,
    });
    return `local#${bound.provider}:${bound.accountId}`;
  } catch {
    return null;
  }
}

/** Whether another account can take this task right now (used to continue a failed turn at once). */
export async function canSwitchSubscriptionAccount(
  sessionId: string,
  readSession: AccountFailoverDeps['readSession'],
  invokeRemote?: RemoteSubscriptionInvoke,
): Promise<boolean> {
  return (await readSubscriptionAccountSwitch(sessionId, readSession, invokeRemote)) !== null;
}

/** Capture the failed binding before probing so the send can require a different member of that pool. */
export async function captureCompanionQuotaSwitch(
  sessionId: string,
  live: { agentKind?: string; agentDeviceId?: string | null; remoteHostId?: string | null } | null | undefined,
  readSession: AccountFailoverDeps['readSession'],
): Promise<(() => Promise<void>) | null> {
  if (live?.agentKind !== 'codex' || live.agentDeviceId || live.remoteHostId) return null;
  const guard = await captureLocalAccountSwitchGuard(sessionId, readSession);
  return guard && await canSwitchSubscriptionAccount(sessionId, readSession) ? guard : null;
}

/** Immediate Worker recovery may queue a send while the selected sibling loses
 * admission. Recheck the actual durable binding after normal send preparation,
 * so that an accepted continuation cannot fall back to the failed member. */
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

/** Called under the ordinary send lock before lazy bootstrap or reuse of a live runtime. */
export async function prepareSubscriptionAccountFailover(
  sessionId: string,
  deps: AccountFailoverDeps,
): Promise<boolean> {
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription account owner changed');
  };
  // Remote legacy aliases belong to their executor, even when this computer has no account pool.
  const local = hasMultiAccountPool();
  if (!local && !deps.invokeRemote) return false;
  const read = await deps.readSession(sessionId);
  assertOwner();
  // Later checks compare against what this send saw, even if the caller reuses its row object.
  const row = read && { ...read };
  if (row?.agentDeviceId && row.providerId && row.providerId !== 'openai' && row.providerId !== 'anthropic') {
    if (!deps.invokeRemote || !deps.moveRoute || deps.isRunning(sessionId)) return false;
    let available: Awaited<ReturnType<typeof readRemoteSubscriptionAccountHandoff>>;
    try {
      available = await readRemoteSubscriptionAccountHandoff({ ...row, agentKind: row.agentKind ?? '' }, deps.invokeRemote);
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
    // The executing host admitted the merged destination; a fresh start there chooses the account.
    if (destination !== row.providerId) await deps.moveRoute(sessionId, destination, assertCurrent, row.providerId);
    deps.log?.('subscription account failover: moved remote legacy task before send', { sessionId });
    return true;
  }
  if (!local) return false;
  const bound = row && boundAccount(sessionId, row);
  if (!bound || deps.isRunning(sessionId)) return false;
  const agent = row?.agentKind === 'pi' ? 'pi' : 'codex';
  const reason = readSubscriptionAccountBlockReason(bound.provider, bound.accountId, bound.model, agent);
  if (!reason) return false;
  if (await readModelGroupRoutedAccount(sessionId, bound.providerId)) return false;
  assertOwner();
  if (bound.previousProviderId && !deps.moveRoute) return false;
  if (!(await routeAdmits(bound))) return false;
  assertOwner();
  // Reserve the replacement with the same pool policy, limits and quota order as a new task.
  // None left (all blocked or full): keep the original account and let the send report it.
  // A ChatGPT account with a used-up plan window can still spend credits, so it only hands the
  // task to an account with plan quota left; otherwise the task keeps its native context.
  let lease: import('./runtime.js').SubscriptionAccountLease | null;
  try {
    lease = await acquireSubscriptionAccount(bound.providerId, bound.model, [], false, {
      includeApiKeys: true, agent, exclude: new Set([bound.accountId]), planQuotaOnly: reason === 'plan-exhausted',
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
      const current = readTaskPoolAccount(sessionId, row!);
      if (current?.accountId !== bound.accountId || current.providerId !== bound.providerId)
        throw new Error('The task subscription account changed');
    };
    assertCurrent();
    // Keep the old native id bound to the account that owns its history; only the task moves.
    if (row!.sdkSessionId) await deps.rebuild(sessionId, assertCurrent);
    assertCurrent();
    if (bound.previousProviderId) {
      // The old id would pin the old account again; continue on the merged route instead.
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
