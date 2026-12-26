import type { AgentSessionHandle } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { accountProviderId } from './placement.js';
import { readPool } from './store.js';

const log = desktopMakerLogger.child('openai-pause');
const listeners = new Set<(owner: string, accounts: ReadonlySet<string>) => void>();

function disabled() {
  return new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
}

export function assertOpenAiDefaultAvailable() {
  const pool = readPool('openai');
  if (pool && (pool.disconnected || !pool.accounts.some(a => a.id === 'default' && !a.paused))) throw disabled();
}

export function revokeOpenAiAccounts(owner: string, accounts: ReadonlySet<string>) {
  for (const notify of [...listeners]) notify(owner, accounts);
}

async function interrupt(handle: AgentSessionHandle) {
  try {
    await handle.abort();
  } catch {
    log.warn('Subscription paused but the active turn interrupt was not confirmed');
  }
}

export function watchOpenAiPause(current: () => string | undefined, handle?: AgentSessionHandle) {
  const owner = activeOwnerScopeKey();
  let active: { id: string; controller: AbortController } | undefined;
  let closed = false;
  const revoke = (scope: string, accounts: ReadonlySet<string>) => {
    if (owner !== scope || !active || !accounts.has(active.id)) return;
    const previous = active;
    active = undefined;
    listeners.delete(revoke);
    previous.controller.abort(disabled());
    if (handle && current() === previous.id) void interrupt(handle);
  };
  const admit = () => {
    const id = current();
    if (!id) return;
    if (closed || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw disabled();
    const pool = readPool('openai');
    const account = pool?.accounts.find(a => a.id === id);
    if (pool?.disconnected && accountProviderId('openai', id) === 'openai') throw disabled();
    if (pool ? !account || account.paused : id !== 'default') throw disabled();
    if (active?.id !== id) {
      active = { id, controller: new AbortController() };
      listeners.add(revoke);
    }
    return active.controller.signal;
  };
  handle?.setSubscriptionTurnGuard?.(admit);
  return {
    admit,
    dispose(completed: boolean) {
      closed = true;
      if (!completed && active) revoke(owner, new Set([active.id]));
      listeners.delete(revoke);
      active = undefined;
    },
  };
}
