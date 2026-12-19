import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { deleteAccountBindings, readAccountBinding, readPool, writeAccountBindings } from './store.js';
import { resolveSubscriptionPoolProvider as resolveSubscriptionPoolProviderRef, accountProviderId } from './placement.js';
import { acquireSubscriptionAccount, codexSubscriptionAccountForHistoryHome, isOrphanedCodexAccount } from './runtime.js';
import { readTaskPoolAccount } from './taskAccount.js';
import { subscriptionRouteAllowsModel } from './legacyAccountAccess.js';
import { apiKeyPoolMember } from './apiKeyMembers.js';
import { readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import { assertCodexSourceReselectionCurrent, finishCodexSourceReselection, readCodexSourceReselection, restoreCodexSourceReselection } from './codexSourceReselection.js';

interface PrepareAccountSendDeps {
  readSession(id: string): Promise<SessionRowSnapshot | null>;
  isRunning(id: string): boolean;
  resolveCodexHistoryHome?(threadId: string): Promise<string | undefined>;
  matchesSourceSwitch?(providerId: string | null): boolean;
  consumeSourceSwitch?(): void | Promise<void>;
  log?(message: string, fields: Record<string, unknown>): void;
  rebuild(id: string, assertCurrent: () => void): Promise<void>;
  moveRoute?(id: string, providerId: string, assertCurrent: () => void, fromProviderId: string): Promise<void>;
}

export function hasCodexHandoffPool(providerId: string | null): boolean {
  return resolveSubscriptionPoolProviderRef(providerId)?.kind === 'openai' && !!readPool('openai');
}

async function prepareCodexSourceReselection(
  sessionId: string,
  row: SessionRowSnapshot,
  deps: PrepareAccountSendDeps,
): Promise<boolean> {
  if (row.status !== 'active' || row.agentKind !== 'codex' || row.providerId !== 'openai'
    || row.remoteHostId || row.agentDeviceId || !row.model) return false;
  const choice = await restoreCodexSourceReselection(sessionId, row.model);
  if (!choice || choice.model !== row.model) return false;
  if ((row.sdkSessionId && row.sdkSessionId !== choice.nativeSessionId)
    || await readModelGroupRoutedAccount(sessionId, 'openai')) {
    await finishCodexSourceReselection(sessionId, choice);
    return false;
  }
  const assertChoice = () => {
    if (readCodexSourceReselection(sessionId) !== choice) throw new Error('The task subscription account changed');
    if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
  };
  assertChoice();
  if (choice.prepared && !row.sdkSessionId) return true;
  const lease = await acquireSubscriptionAccount('openai', choice.model, [], false, {
    agent: 'codex', resuming: false, planQuotaOnly: true,
  });
  if (!lease) throw new Error('No subscription account is available');
  try {
    const assertCurrent = () => {
      assertChoice();
      lease.assertDispatchable();
      if (accountProviderId('openai', lease.accountId) !== 'openai') throw new Error('The task subscription account changed');
    };
    const latest = await deps.readSession(sessionId);
    assertCurrent();
    if (!latest || latest.status !== row.status || latest.agentKind !== row.agentKind
      || latest.providerId !== row.providerId || latest.model !== row.model
      || latest.sdkSessionId !== row.sdkSessionId || latest.remoteHostId || latest.agentDeviceId)
      throw new Error('The task route changed');
    await assertCodexSourceReselectionCurrent(sessionId, choice);
    assertCurrent();
    const taskKey = `task:${sessionId}`;
    if (!readAccountBinding(taskKey, 'openai')) {
      await writeAccountBindings([taskKey], 'openai', choice.accountId, 'openai', assertCurrent);
    }
    await deps.rebuild(sessionId, assertCurrent);
    assertChoice();
    choice.prepared = true;
    return true;
  } finally {
    lease.release();
  }
}

export async function prepareSubscriptionAccountForSend(
  sessionId: string,
  deps: PrepareAccountSendDeps,
): Promise<boolean> {
  const owner = activeOwnerScopeKey();
  const assertOwner = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription account owner changed');
  };
  assertOwner();
  const consumeRecord = async () => {
    try {
      await deps.consumeSourceSwitch?.();
    } catch (error) {
      deps.log?.('subscription account handoff: source switch record was not cleared', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const taskAccountIsUsable = () => {
    const bound = readAccountBinding(`task:${sessionId}`, 'openai');
    const destination = readPool('openai');
    return !!bound && !!destination && !destination.disconnected
      && destination.accounts.some(account => account.id === bound.accountId && !account.paused);
  };
  const read = await deps.readSession(sessionId);
  assertOwner();
  const row = read && { ...read };
  if (row && await prepareCodexSourceReselection(sessionId, row, deps)) return true;
  if (row?.status !== 'deleted' && row?.providerId && row.agentKind === 'codex' && !row.remoteHostId && !row.agentDeviceId
    && deps.matchesSourceSwitch?.(row.providerId) && hasCodexHandoffPool(row.providerId)) {
    if (deps.isRunning(sessionId)) return false;
    try {
      await acquireSubscriptionAccount(row.providerId, row.model ?? undefined, [], false, { dryRun: true });
    } catch {
      return false;
    }
    assertOwner();
    if (taskAccountIsUsable()) {
      await consumeRecord();
      return false;
    }
    deps.log?.('subscription account handoff: user moved the task to another source', {
      sessionId, providerId: row.providerId, model: row.model ?? null,
    });
    if (row.sdkSessionId) {
      await deps.rebuild(sessionId, () => {
        assertOwner();
        if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
      });
    }
    await deleteAccountBindings([`task:${sessionId}`], 'openai');
    await consumeRecord();
    return true;
  }
  let historyAccountId: string | undefined;
  if (row?.status !== 'deleted' && row?.agentKind === 'codex'
    && row?.providerId && resolveSubscriptionPoolProviderRef(row.providerId)?.kind === 'openai'
    && row.sdkSessionId && !row.remoteHostId && !row.agentDeviceId && readPool('openai')
    && !readAccountBinding(`task:${sessionId}`, 'openai')
    && !readAccountBinding(`native:${row.sdkSessionId}`, 'openai') && deps.resolveCodexHistoryHome) {
    const home = await deps.resolveCodexHistoryHome(row.sdkSessionId);
    assertOwner();
    const latest = await deps.readSession(sessionId);
    assertOwner();
    if (!latest || latest.status !== row.status || latest.providerId !== row.providerId
      || latest.agentKind !== row.agentKind || latest.sdkSessionId !== row.sdkSessionId
      || latest.remoteHostId !== row.remoteHostId || latest.agentDeviceId !== row.agentDeviceId
      || latest.model !== row.model) throw new Error('The task route changed');
    historyAccountId = home ? codexSubscriptionAccountForHistoryHome(home, sessionId) : undefined;
  }
  const task = row && readTaskPoolAccount(sessionId, row, historyAccountId);
  if (!task || (task.previousProviderId && !deps.moveRoute)) return false;
  const { provider } = task;
  const pool = readPool(provider);
  if (!pool || (pool.disconnected && task.providerId === provider)) return false;
  const original = pool.accounts.find(account => account.id === task.accountId)
    ?? (provider === 'openai' ? apiKeyPoolMember(task.accountId) : undefined);
  if (original && !original.paused) return false;
  if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
  const orphan = row?.agentKind === 'codex' && row.providerId === 'openai' && task.providerId === 'openai'
    && isOrphanedCodexAccount(sessionId, task.accountId);
  if (orphan && await readModelGroupRoutedAccount(sessionId, 'openai')) return false;
  if (!(await subscriptionRouteAllowsModel(task.providerId, row!.model ?? undefined)))
    throw new Error('No subscription account is available');
  assertOwner();

  const lease = orphan
    ? await acquireSubscriptionAccount('openai', row.model ?? undefined, [], false, {
      agent: 'codex', resuming: false, planQuotaOnly: true, exclude: new Set([task.accountId]),
    })
    : await acquireSubscriptionAccount(task.providerId, row!.model ?? undefined, [], false, {
      includeApiKeys: true, agent: row?.agentKind === 'pi' ? 'pi' : 'codex',
    });
  if (!lease) throw new Error('No subscription account is available');
  try {
    const assertCurrent = () => {
      assertOwner();
      lease.assertDispatchable();
      const current = readTaskPoolAccount(sessionId, row!, historyAccountId);
      if (current?.providerId !== task.providerId || current.accountId !== task.accountId
        || (orphan && !isOrphanedCodexAccount(sessionId, task.accountId)))
        throw new Error('The task subscription account changed');
      if (deps.isRunning(sessionId)) throw new Error('Cannot switch a running task subscription account');
    };
    if (orphan) {
      assertCurrent();
      const latest = await deps.readSession(sessionId);
      assertOwner();
      if (!latest || latest.status !== row.status || latest.providerId !== row.providerId
        || latest.agentKind !== row.agentKind || latest.sdkSessionId !== row.sdkSessionId
        || latest.remoteHostId || latest.agentDeviceId || latest.model !== row.model) throw new Error('The task route changed');
    }
    assertCurrent();
    await deps.rebuild(sessionId, assertCurrent);
    assertCurrent();
    if (task.previousProviderId) {
      const latest = await deps.readSession(sessionId);
      if (latest?.providerId !== task.previousProviderId) throw new Error('The task route changed');
      await deps.moveRoute!(sessionId, task.providerId, assertCurrent, task.previousProviderId);
      assertCurrent();
    }
    await lease.bind([`task:${sessionId}`], orphan ? assertCurrent : undefined);
    lease.reserveForTask(sessionId);
    return true;
  } finally {
    lease.release();
  }
}
