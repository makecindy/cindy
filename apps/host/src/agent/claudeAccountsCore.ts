import { AgentStartupStoppedError, NATIVE_SUBSCRIPTION_ACCOUNT, resolveAgentCredentialMode, type AuthState, type BaseAgent,
  type ForkSdkSessionOptions, type NativeSubscriptionAccount, type StartSessionOptions } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { providerGroupMemberUsageState } from '../../../desktop/src/main/provider-group/usage.js';
import { createSubscriptionAccountAgents, type SubscriptionAccountAgentPorts,
  type SubscriptionAccountRouting } from '../../../desktop/src/main/subscription-accounts/agentCore.js';
import { accountProviderId, pinnedOwnAccount, providerAccounts,
  resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { accountDirectory, accountOwnerPrefix, readAccountBinding, readOpenAiLegacyAccountsIfReadable, readPool } from '../../../desktop/src/main/subscription-accounts/store.js';
import type { SubscriptionAccountView } from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { createMixedAccountAllocator } from './wave4/providerGroup/mixedAccountCore.js';
import type { HostSubscriptionAccountFacts, HostSubscriptionAccountFactsSource } from './wave4/providerGroup/subscriptionAccountFactsCore.js';

export const HOST_CLAUDE_ACCOUNTS_NOTES = {
  role: '已有的额外 Claude 账号在 Host 上的唯一状态来源：登录事实、账号选择和启动租约都在这里，随供应商配置建立和关闭，同一属主只有一份。',
  launch: '普通任务和智能路由都经桌面共用的 createSubscriptionAccountAgents 启动。选中的账号写进租约，启动参数里的 CLAUDE_CONFIG_DIR 只来自这份租约；账号不可用时抛出原因，不改用主账号或别的账号。',
  bound: '已绑定账号的任务带 keepBound，账号暂停、限额、登出或移除都不换号。没绑定的新任务才按用户设的顺序和策略挑一个可用账号。',
  unselected: '没带账号就走到引擎的启动和派生，由 guardUnselectedAccount 再查一次：账号文件读不出、独立连接已不存在或任务绑着别的账号时拒绝，不落到主账号。',
  limit: '额度用完只停下并记录冷却，不自动换号；observeFailure 对外恒为 false。',
  view: '账号列表、任务账号、供应商已连接和智能路由可用性都读同一份事实。已知事实先返回并在后台刷新，第一次读最多等 firstReadMs，晚到的结果用 changed 通知。',
  kinds: '这里只接 Claude。ChatGPT 账号池仍按原路径处理。',
} as const;

const KIND = 'anthropic';
const FIRST_READ_MS = 5_000;
const UNAVAILABLE = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable';

export interface HostClaudeAccountsPorts {
  facts: Pick<HostSubscriptionAccountFactsSource, 'facts' | 'known' | 'rejectCredential'>;
  allocator: Pick<ReturnType<typeof createMixedAccountAllocator>, 'acquire' | 'load' | 'memoryCooling'>;
  held(): boolean;
  holdGeneration(): number;
  changed(): void;
  firstReadMs?: number;
}

const signIn = (info: HostSubscriptionAccountFacts | null) =>
  info && JSON.stringify([info.authenticated, info.unavailable === true, info.identity ?? '']);

export function claudeAccountStatus(info: HostSubscriptionAccountFacts, model?: string, now = Date.now()): SubscriptionAccountView['status'] {
  if (info.unavailable) return 'unavailable';
  if (!info.authenticated) return 'signed-out';
  return providerGroupMemberUsageState(info.usage ?? {}, model, now, 'claude-code').limited ? 'limited' : 'ready';
}

interface UnselectedStart {
  providerId?: string | null;
  model?: string;
  remoteHostId?: string | null;
  [NATIVE_SUBSCRIPTION_ACCOUNT]?: NativeSubscriptionAccount;
}

const isSeparateConnection = (providerId: string) => providerId.startsWith(`${KIND}-sub-`);

async function usesMainAccount(options: UnselectedStart, getState: SubscriptionAccountRouting['getState']): Promise<boolean> {
  const providerId = options.providerId?.trim();
  if (providerId) return providerId === KIND || isSeparateConnection(providerId);
  if (resolveAgentCredentialMode({ agentKind: 'claude-code', model: options.model })) return false;
  const state = await getState({ model: options.model });
  return state.authenticated && state.authSource === 'oauth';
}

function guardUnselectedAccount<T extends BaseAgent>(agent: T, getState: SubscriptionAccountRouting['getState']): T {
  const check = async (options: UnselectedStart, keys: string[]) => {
    if (options[NATIVE_SUBSCRIPTION_ACCOUNT] || options.remoteHostId || !await usesMainAccount(options, getState)) return;
    const readable = readOpenAiLegacyAccountsIfReadable() !== null;
    if (!readable || isSeparateConnection(options.providerId?.trim() ?? '')
      || keys.some(key => (readAccountBinding(key, KIND)?.accountId ?? 'default') !== 'default')) throw new Error(UNAVAILABLE);
  };
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'startSession') return async (options: StartSessionOptions) => {
        try {
          await check(options, [`task:${options.sessionId}`, `native:${options.resumeSessionId}`]);
        } catch (error) {
          throw new AgentStartupStoppedError(error);
        }
        return target.startSession(options);
      };
      if (property === 'forkSdkSession') return async (options: ForkSdkSessionOptions) => {
        await check(options, [`native:${options.sourceSdkSessionId}`]);
        return target.forkSdkSession(options);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function createHostClaudeAccountsCore(ports: HostClaudeAccountsPorts) {
  const { facts, allocator } = ports;
  const owner = activeOwnerScopeKey();
  const reads = new Map<string, Promise<HostSubscriptionAccountFacts | null>>();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending() && !ports.held();
  const assertCurrent = () => { if (!current()) throw new Error('Subscription account owner changed'); };
  const captureCheck = () => {
    const generation = ports.holdGeneration();
    return () => {
      assertCurrent();
      if (ports.holdGeneration() !== generation) throw new Error('Subscription account owner changed');
    };
  };

  function refresh(accountId: string, before: HostSubscriptionAccountFacts | null, late: () => boolean) {
    const pending = reads.get(accountId);
    if (pending) return pending;
    const flight = facts.facts(KIND, accountId, captureCheck()).then(after => {
      if (late() && signIn(after) !== signIn(before)) ports.changed();
      return after;
    }).catch(() => null).finally(() => { reads.delete(accountId); });
    reads.set(accountId, flight);
    return flight;
  }

  async function read(accountId: string): Promise<HostSubscriptionAccountFacts | null> {
    if (!current()) return null;
    const known = facts.known(KIND, accountId);
    let late = known !== null;
    const flight = refresh(accountId, known, () => late);
    if (known) return known;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<null>(resolve => {
      timer = setTimeout(() => { late = true; resolve(null); }, ports.firstReadMs ?? FIRST_READ_MS);
    });
    return Promise.race([flight, waited]).finally(() => clearTimeout(timer));
  }

  function serving(providerId: string) {
    const ref = resolveSubscriptionPoolProvider(providerId);
    const pool = ref?.kind === KIND ? readPool(KIND) : null;
    if (!ref || !pool) return [];
    const own = ref.providerId === KIND ? undefined : pinnedOwnAccount(ref);
    return (own ? pool.accounts.filter(account => account.id === own) : providerAccounts(KIND, pool.accounts, ref.providerId))
      .filter(account => !(pool.disconnected && accountProviderId(KIND, account.id) === KIND));
  }

  const acquire: SubscriptionAccountAgentPorts['acquireSubscriptionAccount'] = async (providerId, model, keys, control = false, options = {}) => {
    const ref = resolveSubscriptionPoolProvider(providerId);
    if (ref?.kind !== KIND || !readPool(KIND)) return null;
    const lease = await allocator.acquire(ref.providerId, model ?? '', keys, control, {
      includeApiKeys: true, agent: 'claude-code', remote: options.remote === true, ownComputer: options.ownComputer === true,
      resuming: options.resuming === true, exclude: options.exclude ?? new Set(), keepBound: true,
      ...(options.accountId ? { accountId: options.accountId } : {}),
      ...(options.reservePercent ? { reservePercent: options.reservePercent } : {}),
    }, captureCheck());
    const { accountId } = lease;
    let running = model;
    const assertLease = () => { assertCurrent(); lease.assertCurrent(); };
    return {
      accountId,
      pinned: lease.pinned,
      account: {
        id: `${accountOwnerPrefix()}:${KIND}:${accountId}`,
        contextProviderId: ref.providerId,
        configDir: accountDirectory(KIND, accountId),
        defaultProfile: accountId === 'default',
        assertCurrent: assertLease,
        async readState(): Promise<AuthState> {
          assertLease();
          const info = await facts.facts(KIND, accountId, assertCurrent);
          assertLease();
          if (!info || info.unavailable) throw new Error(UNAVAILABLE);
          return { authenticated: info.authenticated, authSource: 'oauth', ...(info.identity ? { identity: info.identity } : {}),
            ...(info.authenticated ? {} : { errorReason: 'not_connected' }) };
        },
        invalidateAuth() {
          assertLease();
          facts.rejectCredential(KIND, accountId, { owner });
        },
      },
      assertDispatchable(next) {
        assertCurrent();
        lease.assertDispatchable(next ?? running);
      },
      ...(lease.verifyLinkedLogin ? { verifyLinkedLogin: lease.verifyLinkedLogin } : {}),
      observeFailure(error, failedModel, phase) {
        lease.observeFailure(error, failedModel, phase);
        return false;
      },
      async changeModel(next, apply) {
        assertLease();
        const previous = running;
        running = next;
        try {
          await apply();
        } catch (error) {
          running = previous;
          throw error;
        }
        assertLease();
      },
      bind: lease.bind,
      reserveForTask() { throw new Error('Cannot transfer the subscription account reservation'); },
      running: lease.running,
      release: lease.release,
    };
  };

  const agents = createSubscriptionAccountAgents({
    kinds: [KIND],
    acquireSubscriptionAccount: acquire,
    async refreshSubscriptionPoolClaudeModels(_force, providerId, refreshModels: (account: NativeSubscriptionAccount | undefined) => Promise<boolean>) {
      const lease = await acquire(providerId ?? KIND, undefined, [], true);
      if (!lease) return false;
      try { return await refreshModels(lease.account); } finally { lease.release(); }
    },
    codexSubscriptionAccountForHistoryHome: () => undefined,
    isOrphanedCodexAccount: () => false,
    isStandaloneApiKeyPoolConnection: () => false,
    observeSubscriptionAccountUsage: () => {},
    rediscoverSubscriptionPoolCodexModels: async () => false,
    captureOpenAiGroupApiResponse: () => undefined,
    settleOpenAiGroupAccountHealth: async () => {},
  });

  return {
    read,
    async warm(): Promise<void> {
      await Promise.all((readPool(KIND)?.accounts ?? []).map(account => read(account.id)));
    },
    connected(providerId: string): boolean | undefined {
      const known = serving(providerId).map(account => facts.known(KIND, account.id));
      if (known.some(info => info?.authenticated)) return true;
      return known.includes(null) ? undefined : false;
    },
    unreadable: (providerId: string) => serving(providerId).some(account => facts.known(KIND, account.id)?.unavailable === true),
    running: (accountId: string) => allocator.load(accountId),
    cooling(accountId: string): Record<string, number> | undefined {
      const scopes = allocator.memoryCooling(KIND, accountId);
      return typeof scopes === 'object' ? scopes : undefined;
    },
    acquire,
    wrap: <T extends BaseAgent>(agent: T, routing: SubscriptionAccountRouting): T =>
      agents.withSubscriptionAccounts(guardUnselectedAccount(agent, routing.getState), routing),
  };
}

export type HostClaudeAccounts = ReturnType<typeof createHostClaudeAccountsCore>;

let active: HostClaudeAccounts | null = null;

export function setActiveHostClaudeAccounts(accounts: HostClaudeAccounts): () => void {
  active = accounts;
  return () => { if (active === accounts) active = null; };
}

export function activeHostClaudeAccounts(): HostClaudeAccounts | null {
  return active;
}
