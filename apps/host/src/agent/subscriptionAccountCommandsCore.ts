import { randomUUID } from 'node:crypto';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { hardenLocalCredentialDirectory } from '../../../desktop/src/main/security/localCredentialDirProtection.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { apiKeyPoolMember, apiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { clearCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { revokeOpenAiAccounts } from '../../../desktop/src/main/subscription-accounts/openAiPause.js';
import { accountProviderId, createSubscriptionProvider, deleteCreatedSubscriptionProvider, discardUnusedSubscriptionAccountPlacement,
  placeSubscriptionAccount, providerAccounts, renameCreatedSubscriptionProvider, resolveSubscriptionPoolProvider, writeProviderStrategy,
  writeSubscriptionAccountName } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { poolProfileGroups } from '../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { accountDirectory, accountOwnerPrefix, defaultPool, readBoundSubscriptionAccountIds, readLegacyCodexProviderId, readPool, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { concurrencyLimitPatch } from '../../../desktop/src/shared/providerGroup.js';
import { DEFAULT_SUBSCRIPTION_ACCOUNT, MAX_SUBSCRIPTION_ACCOUNTS, type SubscriptionAccountCommand, type SubscriptionPoolConfig,
  type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { subscriptionBrandName } from '../../../desktop/src/shared/subscriptionProviderName.js';
import type { HostSubscriptionAccountFactsSource } from './wave4/providerGroup/subscriptionAccountFactsCore.js';

export const HOST_SUBSCRIPTION_ACCOUNT_COMMANDS_NOTES = {
  scope: '在 Host 上添加、登录、暂停、改名、移除额外的 Claude 和 ChatGPT 账号。合并和移动账号、关联外部登录、长期令牌、API 密钥成员仍如实报不支持。',
  add: '先登录，成功后才写账号文件。取消、失败、换用户或桌面中途接管时，账号列表和独立连接都保持原样；最多留下一个没人用的登录目录。写进账号列表的那一刻还会再看一次有没有取消，取消了就把刚放好的归属一起撤回；写进去以后再点取消，按登录成功算。正在往一个连接里加账号时，这个连接不能删；它若从别处消失了，新账号不写进去。',
  renew: 'Claude 重新登录前先把预期邮箱写进账号文件，登录成功才清掉。登成了别人时，这个账号会显示要重新登录，不会用别人的登录继续。登录成功后记下邮箱，以后过期了才知道该让谁登录。登录没成功也马上重读一次登录：还是原来的人就照常用，换了人就停下，已经开着的任务同样停下。关联到外部登录的账号换了人也报错。Cindy 自己目录里的 ChatGPT 账号，新登录先放在临时目录，确认后才替换。',
  first: '还没有账号列表时，第一次改动会把已连接的主账号带进去，主账号不会因为添加了第二个账号而消失。主账号没连接、也没有任务绑着它时不列出来。',
  once: '同一服务同时只有一个登录；正在使用的账号不能重新登录或移除。登录期间这个账号标为登录中，任务不会选它。',
  groups: '账号分组有自己的占用和登录缓存，接线时用 shareSubscriptionAccountUse 登记：分组正在用的账号同样不能移除或重新登录，登录变化后分组也马上重读；登录成功或移除后，分组自己记的冷却也一起清掉，否则分组会继续跳过已经能用的账号。登录没成功不清。',
  peers: '同一连接里登录到同一个账号的几条记录，界面显示成一条，所以暂停、改名和移除对它们一起生效，和桌面一致。',
  handover: '登录期间每秒核对一次，桌面接管或换用户就停掉登录程序。每一步写文件前都核对请求到达时的属主和占用代次。账号文件和归属文件的写入还会再核对一次，占用开始前批准的请求不会在交还后补写。',
} as const;

type Kind = SubscriptionProvider;
type Change = Extract<SubscriptionAccountCommand, { action: 'add' | 'connect' | 'create' | 'login' | 'cancel' | 'remove' | 'remove-provider' | 'configure' }>;
type Account = SubscriptionPoolConfig['accounts'][number];
const OWNER_CHECK_MS = 1_000;
const CHANGES: ReadonlySet<string> = new Set<Change['action']>(['add', 'connect', 'create', 'login', 'cancel', 'remove', 'remove-provider', 'configure']);

export interface HostAccountSignIn {
  readonly kind: Kind;
  readonly accountId: string;
  readonly directory: string;
  readonly login: 'main' | 'outside' | 'own';
  readonly connection?: string;
  readonly renew: boolean;
  readonly expectedEmail?: string;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
}

export interface HostSubscriptionAccountCommandPorts {
  facts: Pick<HostSubscriptionAccountFactsSource, 'facts' | 'known' | 'invalidate'>;
  occupied(kind: Kind, accountId: string): boolean;
  clearCooling(kind: Kind, accountId: string): void;
  captureCheck(): () => void;
  signIn(request: HostAccountSignIn): Promise<{ identity?: string }>;
  setConnectionPaused(providerId: string, paused: boolean): void;
  changed(kind: Kind): Promise<void>;
}

export interface SubscriptionAccountUser {
  running(kind: Kind, accountId: string): number;
  invalidate(kind: Kind, accountId: string, reason: 'login' | 'logout'): void;
  clearCooling(kind: Kind, accountId: string): void;
}

const users = new Set<SubscriptionAccountUser>();
export function shareSubscriptionAccountUse(user: SubscriptionAccountUser): () => void {
  users.add(user);
  return () => { users.delete(user); };
}

const log = createLogger('host-subscription-account-commands');
export const isHostSubscriptionAccountChange = (command: SubscriptionAccountCommand): command is Change => CHANGES.has(command.action);

export function createHostSubscriptionAccountCommands(ports: HostSubscriptionAccountCommandPorts) {
  const logins = new Map<string, { kind: Kind; accountId: string; providerId: string; abort: AbortController }>();
  function firstPool(kind: Kind): SubscriptionPoolConfig {
    if (!isNativeProviderAuthBound(kind, { repair: false }))
      return readBoundSubscriptionAccountIds(kind).has('default') ? defaultPool() : { ...defaultPool(), accounts: [] };
    return { ...defaultPool(), ...(kind === 'openai' && !isNativeProviderAuthSharedSystemCredential(kind, { repair: false }) ? { legacyCodexDefault: true } : {}) };
  }
  const poolOf = (kind: Kind) => readPool(kind) ?? firstPool(kind);
  const accountsOf = (kind: Kind) => poolOf(kind).accounts;
  const inUse = (kind: Kind, id: string) => ports.occupied(kind, id) || [...users].some(user => user.running(kind, id) > 0);
  const invalidate = (kind: Kind, id: string, reason: 'login' | 'logout') => {
    ports.facts.invalidate(kind, id, reason);
    for (const user of users) user.invalidate(kind, id, reason);
  };
  const clearCooling = (kind: Kind, id: string) => {
    ports.clearCooling(kind, id);
    for (const user of users) user.clearCooling(kind, id);
  };
  const signingIn = (kind: Kind, accountId?: string) => [...logins.values()].some(login =>
    login.kind === kind && (accountId === undefined || login.accountId === accountId));

  async function peersOf(kind: Kind, providerId: string, accountId: string, check: () => void): Promise<ReadonlySet<string>> {
    const own = providerAccounts(kind, accountsOf(kind), providerId);
    await Promise.all(own.map(account => ports.facts.facts(kind, account.id, check).catch(() => null)));
    check();
    const latest = accountsOf(kind);
    if (!latest.some(account => account.id === accountId) || accountProviderId(kind, accountId) !== providerId) throw new Error('Account not found');
    const groups = poolProfileGroups(latest, account => accountProviderId(kind, account.id), account => {
      const known = ports.facts.known(kind, account.id);
      return known?.authenticated && !known.unavailable ? known.accountKey : undefined;
    });
    return new Set(groups.find(group => group.some(account => account.id === accountId))?.map(account => account.id) ?? [accountId]);
  }

  async function renameGenerated(kind: Kind, providerId: string, check: () => void): Promise<void> {
    if (!resolveSubscriptionPoolProvider(providerId)?.created) return;
    const own = providerAccounts(kind, accountsOf(kind), providerId);
    const total = own.length + (kind === 'openai' ? apiKeyPoolMembers(providerId).length : 0);
    if (total === 0) return;
    const identities = own.flatMap(account => (ports.facts.known(kind, account.id)?.identity ?? account.lastConfirmedIdentity)?.trim() || []);
    const brand = subscriptionBrandName(kind);
    check();
    await renameCreatedSubscriptionProvider(providerId, total === 1 && identities[0] ? `${brand} · ${identities[0]}` : brand,
      { onlyIfGenerated: true, identities, assertCurrent: check });
  }

  async function edit(kind: Kind, check: () => void, change: (pool: SubscriptionPoolConfig) => SubscriptionPoolConfig): Promise<void> {
    check();
    await updatePool(kind, pool => { check(); return change(readPool(kind) ? pool : firstPool(kind)); });
    check();
  }

  async function configure(kind: Kind, providerId: string, command: Extract<Change, { action: 'configure' }>, check: () => void): Promise<void> {
    const { strategy, label, paused, limit, weight } = command;
    const managed = command.accountId ? await peersOf(kind, providerId, command.accountId, check) : new Set<string>();
    if (strategy && providerId !== kind) await writeProviderStrategy(providerId, strategy, check);
    if (label !== undefined && managed.size > 0) await writeSubscriptionAccountName(kind, [...managed], label, check);
    await edit(kind, check, pool => ({ ...pool, ...(strategy && providerId === kind ? { strategy } : {}),
      accounts: pool.accounts.map(account => !managed.has(account.id) ? account : { ...account,
        ...(paused !== undefined ? { paused } : {}), ...(limit !== undefined ? concurrencyLimitPatch(limit) : {}), ...(weight !== undefined ? { weight } : {}) }) }));
    if (kind !== 'openai' || paused === undefined) return;
    if (paused) revokeOpenAiAccounts(activeOwnerScopeKey(), managed);
    for (const connection of new Set([...managed].flatMap(id => readLegacyCodexProviderId(id) ?? []))) {
      if (providerAccounts(kind, accountsOf(kind), connection).every(account => managed.has(account.id))) ports.setConnectionPaused(connection, paused);
    }
  }

  async function remove(kind: Kind, removed: ReadonlySet<string>, check: () => void): Promise<void> {
    const assertUnused = () => {
      if ([...removed].some(id => inUse(kind, id))) throw new Error('Account is in use');
      if ([...removed].some(id => signingIn(kind, id))) throw new Error('login_in_progress');
    };
    assertUnused();
    await edit(kind, check, pool => {
      assertUnused();
      return { ...pool, accounts: pool.accounts.filter(account => !removed.has(account.id)) };
    });
    if (kind === 'openai') revokeOpenAiAccounts(activeOwnerScopeKey(), removed);
    for (const id of removed) {
      check();
      invalidate(kind, id, 'logout');
      clearCooling(kind, id);
      const leftovers = await Promise.allSettled([writeStoredAccountUsage(kind, id, null), ...(kind === 'openai' ? [clearCodexModelSnapshot(id)] : [])]);
      if (leftovers.some(result => result.status === 'rejected')) log.warn('could not clear everything saved about a removed account', { kind });
    }
    await writeSubscriptionAccountName(kind, [...removed], null, check).catch(() => log.warn('could not clear a removed account name', { kind }));
  }

  async function signIn(kind: Kind, providerId: string, command: Extract<Change, { action: 'add' | 'connect' | 'create' | 'login' }>, check: () => void): Promise<string> {
    const renew = command.action === 'login';
    const main = command.action === 'connect' && command.target === 'default';
    const accountId = renew ? command.accountId : main ? 'default' : `cindy-${accountOwnerPrefix()}-${randomUUID()}`;
    const saved = (): Account | undefined => accountsOf(kind).find(account => account.id === accountId);
    if (signingIn(kind)) throw new Error('login_in_progress');
    if (inUse(kind, accountId)) throw new Error('Account is in use');
    if (renew && (!saved() || accountProviderId(kind, accountId) !== providerId)) throw new Error('Account not found');
    if (main && saved() && accountProviderId(kind, accountId) !== kind) throw new Error('Account already belongs to another provider');
    const full = (accounts: readonly Account[]) => !accounts.some(account => account.id === accountId) && accounts.length >= MAX_SUBSCRIPTION_ACCOUNTS;
    if (full(accountsOf(kind))) throw new Error('Too many subscription accounts');

    const abort = new AbortController();
    const key = `${kind}:${command.loginKey}`;
    logins.set(key, { kind, accountId, providerId, abort });
    const watch = setInterval(() => { try { check(); } catch { abort.abort(); } }, OWNER_CHECK_MS);
    watch.unref();
    const live = () => { if (abort.signal.aborted) throw new Error('login_cancelled'); check(); };
    let target = providerId;
    const joinable = () => { live(); if (resolveSubscriptionPoolProvider(target)?.kind !== kind) throw new Error('Unknown subscription provider'); };
    let failure: unknown;
    try {
      const expectedEmail = kind === 'anthropic' && renew
        ? (saved()?.reloginIdentity ?? saved()?.lastConfirmedIdentity ?? ports.facts.known(kind, accountId)?.identity)?.trim() : undefined;
      if (kind === 'anthropic' && renew && !expectedEmail) throw new Error('account_identity_unknown');
      if (expectedEmail) await edit(kind, live, pool => ({ ...pool, accounts: pool.accounts.map(account =>
        account.id === accountId ? { ...account, reloginIdentity: expectedEmail } : account) }));
      const directory = saved()?.linkedLogin?.directory ?? accountDirectory(kind, accountId);
      if (accountId !== 'default' && !saved()?.linkedLogin) await hardenLocalCredentialDirectory(directory, { writeMarkers: false });
      live();
      const connection = kind === 'openai' ? readLegacyCodexProviderId(accountId) : undefined;
      const login = saved()?.linkedLogin ? 'outside' : accountId !== 'default' ? 'own' : poolOf(kind).legacyCodexDefault ? 'main' : 'outside';
      const { identity } = await ports.signIn({ kind, accountId, directory, login, ...(connection ? { connection } : {}), renew,
        ...(expectedEmail ? { expectedEmail } : {}), signal: abort.signal,
        isCurrent() { try { live(); return true; } catch { return false; } } });
      live();
      if (command.action === 'create') {
        const brand = subscriptionBrandName(kind);
        target = await createSubscriptionProvider(kind, accountId, identity ? `${brand} · ${identity}` : brand,
          () => randomUUID().replaceAll('-', '').slice(0, 8), live);
      } else if (!renew) await placeSubscriptionAccount(kind, accountId, providerId, joinable);
      try {
        await edit(kind, check, pool => {
          if (!renew) joinable();
          if (full(pool.accounts)) throw new Error('Too many subscription accounts');
          if (renew && !pool.accounts.some(account => account.id === accountId)) throw new Error('Account not found');
          const accounts = pool.accounts.some(account => account.id === accountId) ? pool.accounts
            : [...pool.accounts, { ...DEFAULT_SUBSCRIPTION_ACCOUNT, id: accountId }];
          return { ...pool, ...(target === kind ? { disconnected: false } : {}), accounts: accounts.map(account => {
            if (account.id !== accountId) return account;
            const { reloginIdentity: _expected, ...confirmed } = account;
            return kind === 'anthropic' && identity ? { ...confirmed, lastConfirmedIdentity: identity } : confirmed;
          }) };
        });
      } catch (error) {
        if (!renew && !saved()) await (command.action === 'create' ? deleteCreatedSubscriptionProvider(target, check)
          : discardUnusedSubscriptionAccountPlacement(kind, accountId, check)).catch(() => undefined);
        throw error;
      }
      clearCooling(kind, accountId);
    } catch (error) {
      failure = abort.signal.aborted ? new Error('login_cancelled') : error;
      if (!renew) throw failure;
    } finally {
      clearInterval(watch);
      logins.delete(key);
    }
    invalidate(kind, accountId, 'login');
    const facts = await ports.facts.facts(kind, accountId, check).catch(() => null);
    if (failure) throw failure;
    if (renew && saved()?.linkedLogin && facts && !facts.authenticated && !facts.unavailable) throw new Error('account_mismatch');
    if (command.action !== 'create') await renameGenerated(kind, target, check);
    return target;
  }

  return {
    signingIn,
    async run(command: Change): Promise<string> {
      const ref = resolveSubscriptionPoolProvider(command.providerId);
      if (!ref) throw new Error('Unknown subscription provider');
      const { kind, providerId } = ref;
      if (command.action === 'cancel') {
        logins.get(`${kind}:${command.loginKey}`)?.abort.abort();
        return providerId;
      }
      const check = ports.captureCheck();
      check();
      if ('accountId' in command && command.accountId && kind === 'openai' && apiKeyPoolMember(command.accountId)) throw new Error('Unsupported API key account action');
      let shown = providerId;
      try {
        if (command.action === 'configure') await configure(kind, providerId, command, check);
        else if (command.action === 'remove') {
          await remove(kind, await peersOf(kind, providerId, command.accountId, check), check);
          await renameGenerated(kind, providerId, check);
        } else if (command.action === 'remove-provider') {
          if (!ref.created) throw new Error('Only providers created for subscription accounts can be deleted here');
          if (kind === 'openai' && apiKeyPoolMembers(providerId).length > 0) throw new Error('Unsupported API key account action');
          if ([...logins.values()].some(login => login.providerId === providerId)) throw new Error('login_in_progress');
          await remove(kind, new Set(providerAccounts(kind, accountsOf(kind), providerId).map(account => account.id)), check);
          await deleteCreatedSubscriptionProvider(providerId, check);
          shown = kind;
        } else shown = await signIn(kind, providerId, command, check);
      } finally {
        await ports.changed(kind);
      }
      return shown;
    },
    cancelLogins(): void { for (const login of logins.values()) login.abort.abort(); },
  };
}

export type HostSubscriptionAccountCommands = ReturnType<typeof createHostSubscriptionAccountCommands>;
