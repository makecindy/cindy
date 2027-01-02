import type { AgentKind } from '@cindy/maker-core';
import { apiKeyMemberForConnection, apiKeyPoolMember, legacyApiKeyPoolBinding } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { providerAccounts, resolveSubscriptionPoolProvider } from '../../../../../desktop/src/main/subscription-accounts/placement.js';
import { readAccountBinding, readPool } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import type { SubscriptionAccountLease } from '../../../../../desktop/src/main/subscription-accounts/runtime.js';
import { assertTaskApiKeyKept } from '../../removedApiKeyCore.js';

type Account = Pick<SubscriptionAccountLease, 'accountId' | 'apiConnectionId' | 'assertDispatchable' |
  'release' | 'verifyLinkedLogin' | 'running' | 'observeFailure' | 'observeSuccess' | 'bind'>;

export interface MixedPoolRequest {
  sessionId: string;
  providerId: string;
  model: string;
  nativeId: string | null;
  agent: AgentKind;
  remote: boolean;
  resuming: boolean;
  allowExhaustion?: boolean;
  reservePercent?: number;
  exclude: ReadonlySet<string>;
}

export type AcquireMixedAccount = (provider: string, model: string, keys: string[], control: false, options: {
  includeApiKeys: true;
  remote: boolean;
  ownComputer: boolean;
  agent: AgentKind;
  resuming: boolean;
  exclude: ReadonlySet<string>;
  accountId?: string;
  reservePercent?: number;
}, check: () => void) => Promise<Account | null>;

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Mixed pool route cannot be proved');
}

export async function reserveMixedAccount(input: MixedPoolRequest, acquire: AcquireMixedAccount, check: () => void) {
  check();
  const { sessionId, providerId, nativeId, agent, remote, resuming, exclude, model, reservePercent } = input;
  const task = 'task:' + sessionId, native = nativeId && 'native:' + nativeId;
  const keys = native ? [task, native] : [task];
  assertTaskApiKeyKept(keys, providerId);
  const bound = () => keys.map(key => readAccountBinding(key, 'openai')?.accountId);
  const previous = bound();
  const legacy = legacyApiKeyPoolBinding(sessionId, providerId);
  const pinned = previous[1] ?? previous[0] ?? legacy;
  const own = apiKeyMemberForConnection(providerId);
  if (!acquire || (own && own.providerId !== providerId) || resolveSubscriptionPoolProvider(providerId)?.kind !== 'openai'
    || (resuming && (!pinned || previous.some(id => id && id !== pinned)))) refused();
  const acquired = await acquire(providerId, model, [...keys], false, {
    includeApiKeys: true, remote, ownComputer: remote, agent, resuming, exclude: new Set(exclude), reservePercent,
    accountId: resuming ? pinned : undefined,
  }, check).catch(error => {
    if (input.allowExhaustion && error instanceof Error && (error.message === 'No subscription account is available'
      || error.message === '[SUBSCRIPTION_ACCOUNTS_FULL] every available subscription account has reached its concurrency limit')) return null;
    throw error;
  });
  if (acquired === null) {
    check();
    if (!input.allowExhaustion || resuming || !readPool('openai') || bound().some((id, index) => id !== previous[index])) refused();
    return null;
  }
  const account = acquired;
  const { accountId, apiConnectionId } = account;
  let released = false, running = false;
  function release() {
    if (released) return;
    released = true;
    try { if (running) account.running(false); } finally { account.release(); }
  }
  function current() {
    check();
    const api = apiKeyPoolMember(accountId);
    const member = api ?? providerAccounts('openai', readPool('openai')?.accounts ?? [], providerId).find(row => row.id === accountId);
    if (released || !member || member.paused || exclude.has(accountId) || (resuming && accountId !== pinned)
      || api?.connectionId !== apiConnectionId || (api && api.providerId !== providerId)) refused();
    account.assertDispatchable(model);
  }
  function dispatch() {
    current();
    if (bound().some(id => id !== accountId)) refused();
  }
  try {
    const beforeBind = () => {
      current();
      if (bound().some((id, index) => id !== previous[index])) refused();
    };
    beforeBind();
    await account.verifyLinkedLogin?.();
    beforeBind();
    await account.bind(keys, beforeBind);
    dispatch();
    account.running(true);
    running = true;
    return {
      accountId, apiConnectionId, dispatch, release,
      failure(error: unknown) { dispatch(); return account.observeFailure(error, model, 'start'); },
      success() {
        try { dispatch(); } catch { return; }
        account.observeSuccess?.(model);
      },
    };
  } catch (error) {
    try { release(); } catch {}
    throw error;
  }
}
