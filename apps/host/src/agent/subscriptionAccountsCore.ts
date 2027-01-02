import { AgentStartupStoppedError, isTerminalTurnEvent, NATIVE_SUBSCRIPTION_ACCOUNT, resolveAgentCredentialMode, type AgentKind,
  type AgentSessionHandle, type AuthState, type BaseAgent, type ForkSdkSessionOptions, type NativeSubscriptionAccount, type StartSessionOptions } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { providerGroupMemberUsageState, providerGroupUsageSnapshot } from '../../../desktop/src/main/provider-group/usage.js';
import type { SubscriptionAccountSwitchRuntime } from '../../../desktop/src/main/subscription-accounts/accountSwitchRuntime.js';
import { createSubscriptionAccountAgents, type SubscriptionAccountAgentPorts,
  type SubscriptionAccountRouting } from '../../../desktop/src/main/subscription-accounts/agentCore.js';
import { apiKeyPoolMember, apiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { accountProviderId, pinnedOwnAccount, providerAccounts, readCreatedSubscriptionProvidersIfReadable,
  resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { poolBoundReserveHold, poolReserveHold, type PoolReserveHold } from '../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { accountDirectory, accountOwnerPrefix, defaultPool, readAccountBinding, readLegacyCodexProviderId, readOpenAiLegacyAccountsIfReadable, readPool,
  replaceTaskAccountBinding } from '../../../desktop/src/main/subscription-accounts/store.js';
import type { SubscriptionAccountView, SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { CHATGPT_MODEL_PREFIX } from '../../../desktop/src/shared/subscriptionModels.js';
import type { HostChatgptAccounts } from './chatgptAccountsCore.js';
import { assertTaskApiKeyKept, forgetRemovedApiKey, UNAVAILABLE } from './removedApiKeyCore.js';
import type { HostSubscriptionAccountCommands } from './subscriptionAccountCommandsCore.js';
import { defaultAccountBound, LOGIN_REQUIRED, SIGNING_IN, type createMixedAccountAllocator } from './wave4/providerGroup/mixedAccountCore.js';
import type { HostSubscriptionAccountFacts, HostSubscriptionAccountFactsSource } from './wave4/providerGroup/subscriptionAccountFactsCore.js';

export const HOST_SUBSCRIPTION_ACCOUNTS_NOTES = {
  role: '已有的额外 Claude 和 ChatGPT 账号在 Host 上的唯一状态来源：登录事实、账号选择和启动租约都在这里，随供应商配置建立和关闭，同一属主只有一份。ChatGPT 特有的目录、登录文件和模型读取在 chatgptAccountsCore。',
  launch: '普通任务和智能路由都经桌面共用的 createSubscriptionAccountAgents 启动。选中的账号写进租约，启动参数里的账号目录（CLAUDE_CONFIG_DIR、CODEX_HOME）和令牌只来自这份租约；账号不可用时抛出原因，不改用主账号或别的账号。',
  bound: '续着原会话启动的任务带 keepBound，只用原账号；会话历史在那个账号的目录里。没有原会话可续时，账号暂停、限额、登出或移除就在同一连接里换一个，和桌面一致；没有可换的仍用原账号报错。用户指定了账号的任务不换。没绑定的新任务按用户设的顺序和策略挑一个可用账号。',
  apiKeys: '绑在 API Key 上的任务，Key 的连接被删后，启动、续会话和发下一条消息都拒绝，不换到订阅账号：两者计费不同，由用户自己重选连接或账号。这一点和桌面不同。Key 的账号编号后半段没有短横线，订阅账号的有，所以删掉后仍能认出来。旧版本只记了连接、没记账号的任务同样拒绝。判断只有 removedApiKeyCore 一份，普通启动、混合池和发送前共用；Key 列表读不出时不当成已删，也不当成没删，报稍后重试。用户重选过模型或连接后，forgetRemovedApiKey 去掉旧 Key 的记录：选了 ChatGPT 连接就从主账号接着跑，主账号用不了时照常换；选了别的连接就不留账号记录。',
  load: '任务开始或结束占用一个账号时，用 loadChanged 通知打开的窗口，任务上显示的账号和设置里的占用数随之更新，和桌面一致。',
  switching: '已有对话的任务在每条消息发出前检查一次（accountSwitchCore）：账号暂停、限额或登录失效时，在同一连接里换到可用账号，再带着对话另起会话。规则用桌面那份 failoverCore 和 prepareSendCore，这里只提供 switching 里的几个读取和取账号的入口。',
  linked: '关联到外部登录的账号，那份登录可能随时被别的程序换成别人。每次启动和每次发送前都不看缓存、重读一次，对不上就要求重新登录，和桌面一致。',
  mixed: '含 API 密钥成员的 ChatGPT 池在普通任务里明确拒绝，不跳过密钥成员去用订阅账号。分组自己的分配路径不受影响。旧版本把任务记在某个 API 密钥上、那个连接后来被删掉时，任务没有别的账号记录也没有智能路由的选择，就拒绝，不改用主账号。',
  unselected: '没带账号就走到引擎的启动和派生，由 guardUnselectedAccount 再查一次：账号文件读不出、独立连接已不存在、任务绑着别的账号或智能路由选了别的账号时拒绝，不落到主账号。',
  mainFirst: '主账号在建立账号列表之前就开着的任务没有租约，由 followMainAccount 补上同样的保护：正在回复时算作占用，不能重新登录或移除；登录中、或重新登录成了别人时，下一条消息拒绝发送。中途换供应商或模型后按新的来源重新判断。',
  waiting: '一轮回复结束后，任务可能还在等后台子代理或后台命令，完成时引擎会自己接着跑，不经过发送检查。重新登录和移除前用 occupied 直接问每个开着的任务，还在等的也算占用，不另外记数。引擎进程意外退出时任务不会再调 close，所以事件流一结束也算任务结束，否则账号会一直显示正在使用。一直开着的服务类命令（例如开发服务器）不算，否则账号过期后没法重新登录。',
  handoff: '进行中的任务换到另一个订阅连接时，原会话的历史在原账号目录里，不能直接续。needsNewSession 先确认新连接有可用账号（只试算，不占名额，也不影响下一个任务轮到谁），再让发送前的恢复步骤用已有对话另起会话。没有账号记录的旧 Claude 会话按主账号算；没有账号记录的旧 Codex、Pi 会话能带着历史直接换账号，和桌面一致。新连接不可用就报错，任务留在原处。',
  routedChange: '智能路由在任务中途换账号或换连接时，用 routedChange 先改写任务账号，再另起会话；写库失败会还原，路由提交前不启动。',
  placement: '账号归属文件读不出时，分不清哪个账号属于独立连接，没有账号记录的新任务一律拒绝；已有记录的任务照旧用原账号。',
  limit: '额度用完先记录冷却。启动时失败，由桌面共用的启动循环排除试过的账号再取一个；续旧会话、指定账号、引擎没停下时都不换。运行中失败只记冷却，换不换由 executionCore 判断。全部账号都用完时停下，等最早的重置时间。Claude 账号在启动前就拒绝；ChatGPT 账号可能还有额外额度，续旧会话的任务照旧交给 OpenAI 判断，和桌面一致。',
  reserve: '别的电脑或分享来宾来用时，按本机设的最低保留配额停下。已绑定或指定了账号的任务由启动租约拒绝；没有账号表、只有 ChatGPT 主登录时，由 readLegacySubscriptionBelowReserve 在启动和每次发送前拒绝。它和 runHost 发送前的检查读同一处：同一份登录的实时额度和存下来的记录，哪个新用哪个，只更新记录里有的那几项限额，和桌面一致。都没有时先重读一次，仍没有就按读不到额度拦下。读到了但账号本来就没有限额的照常放行。没写明属于哪个登录的记录，要先读到过这份登录自己的额度才算数。设了保留配额时，ChatGPT 额度超过 30 秒就重读，Claude 只在接近保留线时才这么勤。本人在本机直接选用时，也按智能路由的最低保留配额检查；发送前已到保留线或读不到额度，先换到同一连接里有余量的账号，没有可换的才拦下。没进账号表的单独 ChatGPT 登录由 readStandaloneReserveHold 在每次发送前检查，和桌面共用 standaloneCodexReserveCore；登录文件或额度读不出就停下，已登出和用 API 密钥的照常交给引擎。',
  login: '主账号或旧式独立 ChatGPT 连接登录、退出后，loginChanged 立即作废这个账号的缓存并重读（没有账号表、只登录了一个账号时也一样），刚登录完就能发消息，也不显示上一个登录的额度。换登录的途中（settled 为 false）只作废不重读，否则会拿旧登录又启动一次 Codex；主 ChatGPT 账号要等旧进程关掉（onAuthBoundary）才算换完。',
  handover: '桌面占用资料期间可能给任务换账号、新建独立连接或改智能路由的选择。交还后第一次读账号文件、归属文件和智能路由绑定都会重新读盘，不用占用前的缓存，也不把旧账号写回去。',
  view: '账号列表、任务账号、供应商已连接和智能路由可用性都读同一份事实。分享额度和分组经 activeHostSubscriptionAccounts().facts 读它，不另建一份；那里提供 facts、known、onAccountChange，分组还可以经 credentialOf、rejectCredential 上报坏登录；分享只用前三个；都不能作废登录。已知事实先返回并在后台刷新，第一次读最多等 firstReadMs，晚到的结果用 changed 通知。没有绑定到 Cindy 的主账号一律当作未登录，不看之前读到的登录状态，所以智能路由不会把任务记到它名下。',
} as const;

const KINDS = ['anthropic', 'openai'] as const;
const FIRST_READ_MS = 5_000;
const NOT_OFFERED = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account does not offer this model';
const API_KEY_POOL = '[UNSUPPORTED_CAPABILITY] Host does not run ordinary tasks on a ChatGPT pool with API key members';

type Allocator = Pick<ReturnType<typeof createMixedAccountAllocator>, 'acquire' | 'load' | 'memoryCooling' | 'hasOtherAccount' | 'readSwitchReason'>;

export interface HostSubscriptionAccountsPorts {
  facts: Pick<HostSubscriptionAccountFactsSource, 'facts' | 'known' | 'credentialOf' | 'invalidate' | 'rejectCredential' | 'onAccountChange'>;
  allocators: Record<SubscriptionProvider, Allocator>;
  chatgpt: HostChatgptAccounts;
  readLegacySubscriptionBelowReserve: SubscriptionAccountAgentPorts['readLegacySubscriptionBelowReserve'];
  routeAllowsModel(providerId: string, model: string | undefined): boolean;
  readStandaloneReserveHold(providerId: string, model: string, reservePercent: number): Promise<PoolReserveHold | null>;
  held(): boolean;
  holdGeneration(): number;
  changed(provider: SubscriptionProvider): void;
  firstReadMs?: number;
}

export function subscriptionAccountStatus(kind: SubscriptionProvider, info: HostSubscriptionAccountFacts, model?: string,
  now = Date.now()): SubscriptionAccountView['status'] {
  if (info.unavailable) return 'unavailable';
  if (!info.authenticated) return 'signed-out';
  return providerGroupMemberUsageState(info.usage ?? {}, model, now, kind === 'openai' ? 'codex' : 'claude-code').limited ? 'limited' : 'ready';
}

const shown = (kind: SubscriptionProvider, info: HostSubscriptionAccountFacts | null) =>
  info && JSON.stringify([subscriptionAccountStatus(kind, info), info.identity ?? '']);

type UnselectedStart = Partial<Pick<ForkSdkSessionOptions, 'providerId' | 'model' | 'remoteHostId' | typeof NATIVE_SUBSCRIPTION_ACCOUNT>>;

export interface SubscriptionTaskRow {
  agentKind: string; providerId?: string | null; model?: string | null;
  sdkSessionId?: string | null; remoteHostId?: string | null; agentDeviceId?: string | null;
}

const isClaudeCode = (agentKind: string) => ['cc', 'claude-code'].includes(agentKind);
const separateConnectionKind = (providerId: string) => KINDS.find(kind => providerId.startsWith(`${kind}-sub-`));

async function mainAccountKind(agent: AgentKind, options: UnselectedStart, routing: SubscriptionAccountRouting): Promise<SubscriptionProvider | undefined> {
  const providerId = options.providerId?.trim();
  const usable = (kind: SubscriptionProvider | undefined) => kind === 'anthropic' && agent !== 'claude-code' ? undefined : kind;
  if (providerId) return usable(KINDS.find(kind => kind === providerId) ?? separateConnectionKind(providerId));
  if (agent !== 'codex' && options.model?.startsWith(CHATGPT_MODEL_PREFIX)) return 'openai';
  if (agent === 'pi' || resolveAgentCredentialMode({ agentKind: agent, model: options.model })) return undefined;
  const native = agent === 'codex' ? 'openai' : 'anthropic';
  const source = agent === 'codex' ? await routing.resolveDefaultProvider?.(options.model) : null;
  if (source && source !== native) return undefined;
  const state = await routing.getState({ model: options.model });
  return state.authenticated && state.authSource === 'oauth' ? native : undefined;
}

interface MainAccountUse {
  assertUsable(kind: SubscriptionProvider): void;
  turn(task: symbol, kind: SubscriptionProvider | undefined): void;
  opened(handle: AgentSessionHandle, account: () => string | undefined): () => void;
  idle(account: NativeSubscriptionAccount): void;
}

const accountKey = (kind: SubscriptionProvider, accountId: string) => `${accountOwnerPrefix()}:${kind}:${accountId}`;
const occupied = (handle: AgentSessionHandle) => handle.isTurnRunning?.() === true || (handle.countPendingWakeContinuations?.() ?? 0) > 0
  || handle.listBackgroundTasks?.().some(task => task.backgroundCommandKind !== 'service') === true;

function followOpenTask(handle: AgentSessionHandle, main: MainAccountUse, account: () => string | undefined, idle: () => void): AgentSessionHandle {
  const forget = main.opened(handle, account);
  const ended = () => { forget(); idle(); };
  return new Proxy(handle, {
    get(target, property) {
      if ((property === 'close' || property === 'detach') && target[property]) return async (...args: Parameters<AgentSessionHandle['close']>) => {
        const result = await target[property]!(...args);
        ended();
        return result;
      };
      if (property === 'events') return async function* () {
        try { yield* target.events(); } finally { ended(); }
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function followMainAccount(handle: AgentSessionHandle, started: UnselectedStart, first: SubscriptionProvider | undefined, main: MainAccountUse,
  kindOf: (options: UnselectedStart) => Promise<SubscriptionProvider | undefined>): AgentSessionHandle {
  const task = Symbol('main-account-task');
  let kind = first;
  let using = { providerId: started.providerId, model: started.model };
  const running = (value: boolean) => main.turn(task, value ? kind : undefined);
  return new Proxy(followOpenTask(handle, main, () => kind && accountKey(kind, 'default'), () => running(false)), {
    get(target, property) {
      if (property === 'send') return async (...args: Parameters<AgentSessionHandle['send']>) => {
        if (kind) main.assertUsable(kind);
        running(true);
        try {
          return await target.send(...args);
        } catch (error) {
          running(false);
          throw error;
        }
      };
      if (property === 'events') return async function* () {
        for await (const event of target.events()) {
          if (isTerminalTurnEvent(event)) running(false);
          else if (event.type === 'status' && (event.data as { isRunning?: boolean })?.isRunning) running(true);
          yield event;
        }
      };
      if (property === 'setModel' && target.setModel) return async (...args: Parameters<NonNullable<AgentSessionHandle['setModel']>>) => {
        const next = { providerId: args[1]?.providerId !== undefined ? args[1].providerId : using.providerId, model: args[0] };
        const nextKind = await kindOf(next);
        await target.setModel!(...args);
        using = next;
        kind = nextKind;
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function guardUnselectedAccount<T extends BaseAgent>(agent: T, routing: SubscriptionAccountRouting, main: MainAccountUse): T {
  const kindOf = async (options: UnselectedStart) => agent.kind === 'acp' ? undefined : mainAccountKind(agent.kind, options, routing);
  const check = async (options: UnselectedStart, keys: string[], sessionId?: string) => {
    if (options[NATIVE_SUBSCRIPTION_ACCOUNT] || options.remoteHostId) return;
    const kind = await kindOf(options);
    if (!kind) return;
    const providerId = options.providerId?.trim();
    const readable = readOpenAiLegacyAccountsIfReadable() !== null;
    const routed = sessionId ? await routing.routedAccount?.(sessionId, providerId || kind) : undefined;
    const chosen = [...keys.map(key => readAccountBinding(key, kind)?.accountId), routed];
    if (kind === 'openai' && !routed) assertTaskApiKeyKept(keys, providerId || kind);
    if (!readable || separateConnectionKind(providerId ?? '')
      || chosen.some(accountId => (accountId ?? 'default') !== 'default')) throw new Error(UNAVAILABLE);
    return kind;
  };
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'startSession') return async (options: StartSessionOptions) => {
        let kind: SubscriptionProvider | undefined;
        try {
          kind = await check(options, [`task:${options.sessionId}`, `native:${options.resumeSessionId}`], options.sessionId);
        } catch (error) {
          throw new AgentStartupStoppedError(error);
        }
        const handle = await target.startSession(options);
        const own = options[NATIVE_SUBSCRIPTION_ACCOUNT];
        if (own) return followOpenTask(handle, main, () => own.id, () => main.idle(own));
        return options.remoteHostId ? handle : followMainAccount(handle, options, kind, main, kindOf);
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

export function createHostSubscriptionAccountsCore(ports: HostSubscriptionAccountsPorts) {
  const { facts, allocators, chatgpt } = ports;
  const owner = activeOwnerScopeKey();
  const reads = new Map<string, Promise<HostSubscriptionAccountFacts | null>>();
  const mainTurns = new Map<symbol, SubscriptionProvider>();
  const open = new Set<{ handle: AgentSessionHandle; account(): string | undefined }>();
  const current = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending() && !ports.held();
  const assertCurrent = () => { if (!current()) throw new Error('Subscription account owner changed'); };
  const captureCheck = () => {
    const generation = ports.holdGeneration();
    return () => {
      assertCurrent();
      if (ports.holdGeneration() !== generation) throw new Error('Subscription account owner changed');
    };
  };

  const leases = new WeakMap<NativeSubscriptionAccount['assertCurrent'], () => void>();
  const main: MainAccountUse = {
    idle: account => leases.get(account.assertCurrent)?.(),
    opened(handle, account) {
      const task = { handle, account };
      open.add(task);
      return () => { open.delete(task); };
    },
    assertUsable(kind) {
      const known = facts.known(kind, 'default');
      if (known?.signingIn) throw new Error(SIGNING_IN);
      if (kind === 'anthropic' && !known?.authenticated && readPool(kind)?.accounts.some(account => account.id === 'default' && account.reloginIdentity))
        throw new Error(LOGIN_REQUIRED);
    },
    turn(task, kind) {
      const before = mainTurns.get(task);
      if (before === kind) return;
      if (kind) mainTurns.set(task, kind);
      else mainTurns.delete(task);
      for (const changed of new Set([before, kind])) if (changed && readPool(changed)) ports.changed(changed);
    },
  };

  function refresh(kind: SubscriptionProvider, accountId: string, before: HostSubscriptionAccountFacts | null, late: () => boolean) {
    const key = `${kind}:${accountId}`;
    const pending = reads.get(key);
    if (pending) return pending;
    const flight = facts.facts(kind, accountId, captureCheck()).then(after => {
      if (late() && shown(kind, after) !== shown(kind, before)) ports.changed(kind);
      return after;
    }).catch(() => null).finally(() => { reads.delete(key); });
    reads.set(key, flight);
    return flight;
  }

  async function read(kind: SubscriptionProvider, accountId: string): Promise<HostSubscriptionAccountFacts | null> {
    if (!current()) return null;
    const known = facts.known(kind, accountId);
    let late = known !== null;
    const flight = refresh(kind, accountId, known, () => late);
    if (known) return known;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<null>(resolve => {
      timer = setTimeout(() => { late = true; resolve(null); }, ports.firstReadMs ?? FIRST_READ_MS);
    });
    return Promise.race([flight, waited]).finally(() => clearTimeout(timer));
  }

  function poolRef(providerId: string | null | undefined) {
    const ref = resolveSubscriptionPoolProvider(providerId);
    return ref && !ref.apiKey && readPool(ref.kind) ? ref : null;
  }

  function serving(providerId: string) {
    const ref = poolRef(providerId);
    const pool = ref && readPool(ref.kind);
    if (!ref || !pool) return [];
    const { kind } = ref;
    const own = ref.providerId === kind ? undefined : pinnedOwnAccount(ref);
    return (own ? pool.accounts.filter(account => account.id === own) : providerAccounts(kind, pool.accounts, ref.providerId))
      .filter(account => !(pool.disconnected && accountProviderId(kind, account.id) === kind))
      .map(account => ({ kind, id: account.id, paused: account.paused === true,
        known: account.id === 'default' && !defaultAccountBound(kind, pool) ? { authenticated: false } : facts.known(kind, account.id) }));
  }

  function assertNoApiKeys(providerId: string, keys: readonly string[]) {
    if (apiKeyPoolMembers(providerId).length > 0
      || keys.some(key => apiKeyPoolMember(readAccountBinding(key, 'openai')?.accountId ?? ''))) throw new Error(API_KEY_POOL);
  }

  async function assertOffered(accountId: string, model: string, check: () => void) {
    if (readLegacyCodexProviderId(accountId)) return;
    const info = await facts.facts('openai', accountId, check);
    const bare = (id: string) => id.startsWith(CHATGPT_MODEL_PREFIX) ? id.slice(CHATGPT_MODEL_PREFIX.length) : id;
    if (!info?.models?.some(id => bare(id) === bare(model))) throw new Error(NOT_OFFERED);
  }

  const acquireAs = (probe: boolean): SubscriptionAccountAgentPorts['acquireSubscriptionAccount'] => async (providerId, model, keys, control = false, options = {}) => {
    const ref = resolveSubscriptionPoolProvider(providerId);
    if (!ref || !readPool(ref.kind)) return null;
    const { kind } = ref;
    if (kind === 'openai') assertNoApiKeys(ref.providerId, keys);
    if (!options.accountId && readCreatedSubscriptionProvidersIfReadable() === null && !keys.some(key => readAccountBinding(key, kind)))
      throw new Error(UNAVAILABLE);
    const lease = await allocators[kind].acquire(ref.providerId, model ?? '', keys, control, {
      includeApiKeys: true, agent: options.agent ?? (kind === 'openai' ? 'codex' : 'claude-code'), remote: options.remote === true,
      ownComputer: options.ownComputer === true, resuming: options.resuming === true, exclude: options.exclude ?? new Set(),
      keepBound: control || options.resuming !== false, ...(options.planQuotaOnly ? { planQuotaOnly: true } : {}),
      ...(probe ? { probe } : {}),
      ...(options.accountId ? { accountId: options.accountId } : {}),
      ...(options.reservePercent ? { reservePercent: options.reservePercent } : {}),
    }, captureCheck());
    const { accountId } = lease;
    let running = model;
    const assertLease = () => { assertCurrent(); lease.assertCurrent(); };
    let profile: Omit<NativeSubscriptionAccount, 'id' | 'assertCurrent' | 'readState' | 'invalidateAuth'>;
    try {
      profile = kind === 'openai' ? await chatgpt.profile(accountId, facts.known(kind, accountId)?.identity, assertLease)
        : { contextProviderId: ref.providerId, configDir: accountDirectory(kind, accountId) };
    } catch (error) {
      lease.release();
      throw error;
    }
    const account: NativeSubscriptionAccount = {
      ...profile,
      id: accountKey(kind, accountId),
      defaultProfile: accountId === 'default',
      assertCurrent: assertLease,
      async readState(): Promise<AuthState> {
        assertLease();
        const info = await facts.facts(kind, accountId, assertCurrent);
        assertLease();
        if (!info || info.unavailable) throw new Error(UNAVAILABLE);
        return { authenticated: info.authenticated, authSource: 'oauth', ...(info.identity ? { identity: info.identity } : {}),
          ...(info.authenticated ? {} : { errorReason: 'not_connected' }) };
      },
      invalidateAuth(_reason, token) {
        assertLease();
        if (kind === 'openai' && token) chatgpt.rejectToken(accountId, token);
        facts.rejectCredential(kind, accountId, { owner, ...(kind === 'openai' && token ? { token } : {}) });
      },
    };
    leases.set(assertLease, () => lease.running(false));
    return {
      accountId,
      pinned: lease.pinned,
      account,
      assertDispatchable(next) {
        assertCurrent();
        lease.assertDispatchable(next ?? running);
      },
      ...(lease.verifyLinkedLogin ? { verifyLinkedLogin: lease.verifyLinkedLogin } : {}),
      observeFailure: lease.observeFailure,
      async changeModel(next, apply) {
        assertLease();
        if (kind === 'openai') await assertOffered(accountId, next, assertLease);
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
      reserveForTask: lease.reserveForTask,
      running: lease.running,
      release: lease.release,
    };
  };

  const acquire = acquireAs(false);
  const hasApiKeys = (kind: SubscriptionProvider, accountId: string) => kind === 'openai' && apiKeyPoolMembers(accountProviderId(kind, accountId)).length > 0;
  const readSubscriptionAccountReserveHold: SubscriptionAccountSwitchRuntime['readSubscriptionAccountReserveHold'] = async (kind, accountId, model, reservePercent) => {
    if (reservePercent <= 0) return null;
    const info = await facts.facts(kind, accountId, captureCheck(), { reservePercent });
    if (info?.unavailable) return 'quotaUnreadable';
    return info?.authenticated ? poolReserveHold(kind, info.usage, model, reservePercent, Date.now()) : null;
  };
  const switching: SubscriptionAccountSwitchRuntime = {
    async acquireSubscriptionAccount(providerId, model, keys, control, { dryRun, ...options }) {
      const lease = await acquireAs(dryRun === true)(providerId, model, keys, control, options);
      if (!dryRun) return lease;
      lease?.release();
      return null;
    },
    codexSubscriptionAccountForHistoryHome: chatgpt.accountForHistoryHome,
    isOrphanedCodexAccount: chatgpt.isOrphaned,
    readSubscriptionAccountBlockReason: (kind, accountId, model, agent) => !current() || hasApiKeys(kind, accountId) ? null
      : allocators[kind].readSwitchReason(accountId, model, agent ?? (kind === 'openai' ? 'codex' : 'claude-code')),
    readSubscriptionAccountReserveHold,
    prepareClaudeUsageRefreshForFailover(accountId) {
      if (!current() || !allocators.anthropic.hasOtherAccount(accountId)
        || providerGroupUsageSnapshot(facts.known('anthropic', accountId)?.usage?.claudeUsage, Date.now())) return undefined;
      return async () => { await facts.facts('anthropic', accountId, captureCheck()); };
    },
    subscriptionRouteAllowsModel: ports.routeAllowsModel,
  };
  const agents = createSubscriptionAccountAgents({
    kinds: KINDS,
    acquireSubscriptionAccount: acquire,
    async refreshSubscriptionPoolClaudeModels(_force, providerId, refreshModels: (account: NativeSubscriptionAccount | undefined) => Promise<boolean>) {
      const lease = await acquire(providerId ?? 'anthropic', undefined, [], true);
      if (!lease) return false;
      try { return await refreshModels(lease.account); } finally { lease.release(); }
    },
    codexSubscriptionAccountForHistoryHome: chatgpt.accountForHistoryHome,
    isOrphanedCodexAccount: chatgpt.isOrphaned,
    isStandaloneApiKeyPoolConnection: connectionId => {
      const members = apiKeyPoolMembers(connectionId);
      return members.length === 1 && members[0]?.connectionId === connectionId
        && providerAccounts('openai', readPool('openai')?.accounts ?? [], connectionId).length === 0;
    },
    observeSubscriptionAccountUsage: () => {},
    readLegacySubscriptionBelowReserve: ports.readLegacySubscriptionBelowReserve,
    readSubscriptionAccountReserveHold,
    async rediscoverSubscriptionPoolCodexModels(providerId, refreshLegacy) {
      await Promise.all(serving(providerId).map(account => read('openai', account.id)));
      const check = captureCheck();
      return chatgpt.rediscover(providerId, serving(providerId).filter(account => !account.paused && account.known?.authenticated), check, refreshLegacy,
        accountId => facts.facts('openai', accountId, check, { fresh: true, cacheOnly: true }));
    },
    captureOpenAiGroupApiResponse: () => undefined,
    settleOpenAiGroupAccountHealth: async () => {},
  });

  const running = (kind: SubscriptionProvider, accountId: string) => allocators[kind].load(accountId)
    + (accountId === 'default' ? [...mainTurns.values()].filter(used => used === kind).length : 0);

  return {
    read,
    facts: {
      facts: facts.facts,
      known: facts.known,
      ...(facts.credentialOf ? { credentialOf: facts.credentialOf } : {}),
      rejectCredential: facts.rejectCredential,
      onAccountChange: facts.onAccountChange,
    },
    async boundReserveHold(kind: SubscriptionProvider, accountId: string, model: string, reservePercent: number): Promise<PoolReserveHold | false | undefined> {
      const info = await facts.facts(kind, accountId, captureCheck(), { reservePercent });
      if (info?.unavailable) return reservePercent > 0 && 'quotaUnreadable';
      return info?.authenticated
        ? poolBoundReserveHold(kind, info.usage ?? {}, model, reservePercent, Date.now()) : undefined;
    },
    readStandaloneReserveHold: ports.readStandaloneReserveHold,
    known: (kind: SubscriptionProvider, accountId: string) => current() ? facts.known(kind, accountId) : null,
    captureCheck,
    loginChanged(providerId: string, settled = true): void {
      const kind = providerId === 'anthropic' ? 'anthropic' : 'openai';
      const account = (readPool(kind) ?? defaultPool()).accounts.find(({ id }) => (id === 'default' ? kind : readLegacyCodexProviderId(id)) === providerId);
      if (!account || !current()) return;
      facts.invalidate(kind, account.id, 'login');
      if (settled) void refresh(kind, account.id, null, () => true);
    },
    async warm(): Promise<void> {
      await Promise.all(KINDS.flatMap(kind => (readPool(kind)?.accounts ?? []).map(account => read(kind, account.id))));
    },
    connected(providerId: string): boolean | undefined {
      const known = serving(providerId).map(account => account.known);
      if (known.some(info => info?.authenticated)) return true;
      return known.includes(null) ? undefined : false;
    },
    unreadable: (providerId: string) => serving(providerId).some(account => account.known?.unavailable === true),
    running,
    occupied: (kind: SubscriptionProvider, accountId: string) => running(kind, accountId) > 0
      || [...open].some(task => task.account() === accountKey(kind, accountId) && occupied(task.handle)),
    cooling(kind: SubscriptionProvider, accountId: string): Record<string, number> | undefined {
      const scopes = allocators[kind].memoryCooling(kind, accountId);
      return typeof scopes === 'object' ? scopes : undefined;
    },
    acquire,
    switching,
    async readTaskUsage(kind: SubscriptionProvider, { sessionId, nativeSessionId }: { sessionId: string; nativeSessionId?: string | null }) {
      const key = [`task:${sessionId}`, ...(nativeSessionId ? [`native:${nativeSessionId}`] : [])].find(entry => readAccountBinding(entry, kind));
      if (!key) return undefined;
      const { accountId } = readAccountBinding(key, kind)!;
      const bound = () => {
        const pool = readPool(kind);
        return !!pool?.accounts.some(account => account.id === accountId) && !(pool.disconnected && accountProviderId(kind, accountId) === kind)
          && (accountId !== 'default' || defaultAccountBound(kind, pool)) && readAccountBinding(key, kind)?.accountId === accountId;
      };
      if (!current() || !bound()) return null;
      const info = await facts.facts(kind, accountId, captureCheck(), { fresh: true });
      return bound() && info?.authenticated ? info.usage ?? null : null;
    },
    serves: (providerId: string) => poolRef(providerId) !== null,
    async needsNewSession(sessionId: string, row: SubscriptionTaskRow): Promise<boolean> {
      if (row.remoteHostId || row.agentDeviceId || !row.sdkSessionId) return false;
      const ref = poolRef(row.providerId);
      if (!ref || (ref.kind === 'anthropic' && !isClaudeCode(row.agentKind))) return false;
      const { kind } = ref;
      const binding = readAccountBinding(`task:${sessionId}`, kind) ?? readAccountBinding(`native:${row.sdkSessionId}`, kind);
      if (!binding && !isClaudeCode(row.agentKind)) return false;
      if (ref.providerId === (binding?.via ?? kind)
        || accountProviderId(kind, binding?.accountId ?? 'default') === ref.providerId) return false;
      (await acquireAs(true)(ref.providerId, row.model ?? undefined, [], false, { agent: isClaudeCode(row.agentKind) ? 'claude-code' : row.agentKind as AgentKind }))?.release();
      return true;
    },
    forgetRemovedApiKey: (sessionId: string, task: Pick<SubscriptionTaskRow, 'providerId' | 'sdkSessionId'>) =>
      forgetRemovedApiKey(sessionId, task, captureCheck()),
    routedChange(sessionId: string, providerId: string, accountId: string | undefined, commitRoute?: () => void) {
      const ref = resolveSubscriptionPoolProvider(providerId);
      const check = captureCheck();
      return {
        changes: true,
        validate() {
          if (ref && accountId && !serving(providerId).some(account => account.id === accountId && !account.paused
            && account.known?.authenticated !== false)) throw new Error(UNAVAILABLE);
        },
        prepare: () => replaceTaskAccountBinding(sessionId, accountId && ref && readPool(ref.kind)
          ? { providerId: ref.kind, accountId, ...(ref.providerId === ref.kind ? {} : { via: ref.providerId }) } : undefined, check),
        commit: async () => { commitRoute?.(); },
      };
    },
    wrap: <T extends BaseAgent>(agent: T, routing: SubscriptionAccountRouting): T =>
      agents.withSubscriptionAccounts(guardUnselectedAccount(agent, routing, main), routing),
  };
}

export type HostSubscriptionAccounts = ReturnType<typeof createHostSubscriptionAccountsCore>
  & Pick<HostSubscriptionAccountCommands, 'signingIn'> & { change: HostSubscriptionAccountCommands['run'] };

let active: HostSubscriptionAccounts | null = null;

export function setActiveHostSubscriptionAccounts(accounts: HostSubscriptionAccounts): () => void {
  active = accounts;
  return () => { if (active === accounts) active = null; };
}

export const activeHostSubscriptionAccounts = (): HostSubscriptionAccounts | null => active;
