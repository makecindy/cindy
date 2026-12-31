import {
  createHostProviderGroupContinuity, type HostProviderGroupContinuityDeviceLink, type HostProviderGroupContinuitySources,
} from './provider-group-continuity-ports.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionCommitted, onAppSessionStable }
  from '../../../desktop/src/main/appSessionState.js';
import {
  PROVIDER_GROUP_REAL_TIMERS, type ProviderGroupBoundTimers,
} from '../agent/wave4/providerGroup/boundedSourceCore.js';
import { readDeviceProviderCatalog } from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { readHostProviderShareReserve } from '../../../desktop/src/main/device-link/providerShareReserveRuntime.js';
import { PROVIDER_GROUP_IPC } from '../../../desktop/src/shared/providerGroup.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { refuseApprovalWatch, refuseUntilShareCutover } from '../agent/wave4/providerGroup/groupCutoverGuardCore.js';
import { createProviderGroupWriterSlot, type ProviderGroupWriterSlot } from '../agent/wave4/providerGroup/hostRuntimeCore.js';
import type { GroupDeviceAccess, GroupDeviceLink } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import type { HostNativeHistoryLink } from '../agent/wave4/nativeHistoryRelocateCore.js';
import { createShareApprovalGate, createShareGroupReader, type ShareApprovalHooks } from '../agent/wave4/providerShareGroupSourcesCore.js';
import { linkRevocation } from '../device-link/hostShareRevocationCore.js';
import {
  createHostProviderGroupExecution, HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES, type HostProviderGroupExecutionPrerequisites,
} from './provider-group-execution.js';
import { createHostProviderGroupDeviceAuthorization, type HostProviderGroupDeviceAuthorizationLink } from './provider-group-device-authorization.js';
import { GROUP_DEVICE_AUTHORIZATION_EXPIRED } from '../agent/wave4/providerGroup/deviceAuthorizationCore.js';
import type { ProviderExecutionSources } from '../agent/wave4/providerGroup/executionCore.js';
import { providerGroupExecutionOpen, type ProviderGroupExecutionGate } from '../agent/wave4/providerGroup/executionGateCore.js';
import { createHostGroupReshare } from './provider-group-reshare.js';
import { createHostGroupShareRead, type GroupShareReadLink } from './provider-group-share-read.js';
import { createHostGroupStorage } from './provider-group-storage.js';
import type { HostPoolSchedulingSources } from '../agent/wave4/providerGroup/poolSchedulingSourcesCore.js';
import type { HostSubscriptionAccountFactsSource, SubscriptionAccountFactsOwner } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';
import { hostProviderGroupPoolSources, type HostPoolSchedulingDeps } from './provider-group-pool-sources.js';
import { createHostProviderGroupRemote, createHostProviderGroupRemoteSource, type HostProviderGroupRemoteSources } from './provider-group-remote.js';
import { createHostNativeHistoryRelocator, type HostNativeHistoryRelocateSources } from './native-history-relocate.js';
import { wireProviderGroupServices, type ProviderGroupWiringServices, type ProviderGroupWiringSources } from './provider-group-wiring.js';
import type { SharedWiringServices } from './wiring/services.js';

export const HOST_PROVIDER_GROUP_OWNER_NOTES = {
  role: '7a-2 分组切换的 Host 装配：一份写者槽与分组存储、一份只读分享端口、一个转分享执行者和属主运行时（wireProviderGroupServices），加上 7a-1 的执行枢纽与原生历史搬迁器；main.ts 只调这里，生命周期经 wiring 钩子。',
  writer: '分组文件与绑定文件只经这里的存储写，写权由分组属主绑定的写者策略给出；写者绑定或释放、换号、边界结束时通知转分享执行者补跑。',
  execution: '执行枢纽的 current 读属主运行时当前 bundle 的 execution（D4 C 包）；执行来源由枢纽按前置口拼出，前置口任一为 null 就不交给运行时，bundle 不建执行者。',
  remote: '远控管理沿 Host 设备链接发出；读对方目录用桌面同款 readDeviceProviderCatalog。经 Host 的远控建链在发往对方电脑之前就被拒绝，审批窗口登记回调同样拒绝；只有 shareApprovals 给出正在运行的分享域登记口时才放行。',
  link: '远控管理按链接对象的身份判断连接有没有换，所以同一条设备链接只包一次；每次现包会让每个远控请求都被判成连接已变。',
  share: 'shareGroup 给分享域一个窄把手：对某台电脑取一次关注连接检查、通知一次 Fast 策略。它和 bundle 一一对应，bundle 换了就是新的把手；不给出 bundle、命令、远控管理或发送口。',
  catalog: 'notifyShareCatalogChanged 在 7a 不做事：属主侧分享在桌面客户端模式与 Host 都没跑，没有可通知的来宾；桌面这侧由 provider-group:changed 推送接上。',
  lifecycle: '关闭先撤下执行枢纽来源（立即中止在途交接与搬迁）、连贯性、对端入站并停转分享，再并行等待在途执行（含交接失败后的 release/leave 收尾）、入站排空与属主运行时关闭（避免在途执行等运行时退出而死锁），最后在排空完成后按有界超时释放 shareExecution.dispose()（失败或超时记入关闭错误，不吞错也不永久卡死），再关连贯性、分享读口、号池、账号分配和搬迁器。启动期（wireHostProviderGroupOwner 返回前）任一步骤同步抛错时，统一按同序回滚所有已建或已挂内部资源（detach、detachContinuity、offSession、reshare.stop、detachRemote、wired.close、continuity.close、shares.close、pool.close、relocator.close）并继续关闭调用方传入的 sources.accounts（因其在入口已同步接管并完成 accountFacts 包装绑定，启动失败一并由属主装配在 pool.close 之后收尾，与 provider-group-host.ts 交接语义一致）；而 sources.shareExecution 为懒读供给且 dispose 可异步，启动同步失败时仅清空 observedShareExecutions、不调 dispose，所有权保留给调用方直到 wireHostProviderGroupOwner 成功返回。',
  usage: '成员报量只交给 partyUsage 给出的 D1 party 实例（与 7b 归因合装同一个实例、同一个写闸），不再直接写桌面的 party store 单例；没有注入时明确拒绝，成员保留序号稍后重发。同账号报量走 D1 的账号级窄许可，没开分享、没连中继也照常落盘；设备与中继的来宾用量不经这里，仍要分享授权。admit 必填，D1 从入队前到替换前一刻会同步调用多次，这里传的是入站提交前检查加 bundle 复核，都是可重复的同步检查；任一次失败都不落盘、不记序号，成员同序号重发即可。',
  pool: '订阅池只读口（D2 hostProviderGroupPoolSources）在这里建一份：held、holdGeneration 用属主同一份 isProfileHeld 与 taskWriteAdmission.profileHoldGeneration（即 inputQueue 的 isHeldForDesktop 与 profileHoldGeneration，进入 hold 时递增，读取中途 hold 再释放也能识别）。这份实例交给对端 bound-reserve 和 D4 执行源（readBoundSubscriptionBelowReserve 原样传入 executionSources），并经返回值的 pool 交给以后的调度读取，随属主关闭；pool 输入或账号事实工厂没有注入时不建，bound-reserve 回空，执行源不带这个口。',
  facts: '账号事实（D3）在这里只建一个：用和池子同一份 owner、held、holdGeneration 调注入的工厂一次，facts 原样交给池子（TTL 内回缓存、过期重读，等价于 snapshot(fresh=false)），经 pool.accountFacts 交给以后的混合池，不另建。任何一种 onAccountChange 通知都调 pool.invalidate()，让读到一半的旧结果作废，下一次读取重读。随属主关闭时先退订，再关池子和事实来源。',
  cooling: '换号或清除已存冷却时清进程内冷却（#23924 第 7、8 条）由 D3 在混合池里做：混合池订阅 pool.accountFacts.onAccountChange，只认 account-switch 与 quota-reset；进程内冷却经 pool 输入的 memoryCooling 交给池子，这里不另实现。',
  reject: '凭据失败经 pool.accountFacts.rejectCredential(provider, accountId, { owner, token }) 原样交给 D3，owner 必须是发起这次读取或这一轮时记下的属主，不能在失败时再取当前属主；这里不包装、不补默认属主，属主已变的迟到失败由 D3 丢弃。',
  deviceAuthorization: '远端发起的轮次由 #24107 的设备授权（createHostProviderGroupDeviceAuthorization）把关，这里用属主自己的 deviceLink 建，执行前置口里不再接受外面给的授权。执行核心在每个检查点把 execute 入口的 input.source 原对象交给它。授权函数始终在，不再决定有没有执行来源：每次检查现取 device link，取不到就按 TASK_ACTION_AUTHORIZATION_EXPIRED 拒绝，所以 device link 晚就绪、置空或重建都不用重新装配，本机轮次不经授权。',
  gate: '执行核心只在显式生产门打开时才建（executionGateCore）：门在 openExecution 里先于前置口判定一次，没传门或门关着就回 undefined，前置口都不读；生产 main.ts 不传门。测试要执行核心时显式交一个打开的门。',
  prerequisites: '执行来源按 bundle 打开时现读（openExecution）：acquireAccount、sessionSwitch 和设备授权在每个 bundle 打开时读一次，运行时 hostRuntimeCore 的 moves 判断和执行核心用的是同一份。acquireAccount 取不到时这个 bundle 没有执行核心，不放行；下一个 bundle 再读。',
  login: '登录命令核实成功后调 pool.loginVerified(provider, accountId)，对齐桌面 subscription-accounts/runtime.ts：按 quota-reset 作废该账号事实，混合池据此清这个账号位的冷却，同号重登也清。被动出现的 login 通知不清冷却，分配器不改。Host 的登录命令（subscriptionAccountCommandsCore）登录成功或移除账号后，经 shareSubscriptionAccountUse 登记的 clearCooling 走同一条路清冷却。',
  accounts: '分组执行的账号分配（D3 createHostProviderGroupAccountAllocation）在这里接到三个注入口：accountFacts 工厂交给它包一层，池子拿到的事实来源就是分配器读的那一个；pool 的 allocator 与 memoryCooling、执行前置口的 acquireAccount 都取它的，调用方另给的 acquireAccount 不再使用。没有 pool 输入或账号事实工厂时池子不建，分配器收不到事实来源，acquireAccount 回 null，bundle 没有执行核心，失败即拒绝。分配器随属主关闭，在池子关闭之后关，属主关闭会等它把已排队的冷却清除写完（有上界）；换属主由它自己按属主作用域关旧建新，退役不关它。',
  inbound: '对端电脑的 provider-group:remote 由 store.remote.handler 交给 Host 设备链接登记一次；属主装配时接上按 bundle 取当前入站的来源，关闭时撤下。',
} as const;

type RemoteInvoke = Parameters<typeof readDeviceProviderCatalog>[0];
type Link = NonNullable<ReturnType<ProviderGroupWiringSources['deviceLink']>> & GroupShareReadLink & GroupDeviceLink & HostProviderGroupDeviceAuthorizationLink & {
  getRemoteLinkCloseEpoch(deviceId: string): number;
  getSelfDeviceId(): string | null | undefined;
  invokeRemoteWorker(peer: string, channel: string, args: unknown[], assertRequestCurrent?: () => void, noResultCache?: boolean): Promise<unknown>;
} & Pick<HostProviderGroupContinuityDeviceLink, 'onRemoteLinkClosed' | 'remoteControlAccess'>;
type HostCodexHistorySource = { readonly codexHistory: HostNativeHistoryRelocateSources['codexHistory'] };

const refuseShareLink = (request: unknown) => refuseUntilShareCutover({ action: 'remote-manage', request });

function remoteLink(link: Link, assertRequest = refuseShareLink) {
  const invokeRemote: RemoteInvoke = async (deviceId, channel, args, options) => {
    const allowed = () => assertRequest(args[0]);
    allowed();
    return await link.invokeRemoteWorker(deviceId, channel, args, () => { allowed(); options?.preSend?.(); }) as Awaited<ReturnType<RemoteInvoke>>;
  };
  return { getRemoteLinkCloseEpoch: (deviceId: string) => link.getRemoteLinkCloseEpoch(deviceId), invokeRemote };
}

export function createHostProviderGroupRemoteLinks(assertRequest = refuseShareLink) {
  const adapters = new WeakMap<Link, ReturnType<typeof remoteLink>>();
  return (link: Link) => {
    let adapter = adapters.get(link);
    if (!adapter) adapters.set(link, adapter = remoteLink(link, assertRequest));
    return adapter;
  };
}

export interface HostProviderGroupOwnerServices extends ProviderGroupWiringServices, Pick<SharedWiringServices, 'serverApi'> {}

export interface HostProviderGroupPartyUsage {
  acceptReport(controller: string, report: Parameters<NonNullable<HostProviderGroupRemoteSources['acceptReportedUsage']>>[1], admit: () => void): Promise<boolean>;
}

export type HostProviderGroupAccountFactsFactory = (owner: SubscriptionAccountFactsOwner) => HostSubscriptionAccountFactsSource;

export interface HostProviderGroupOwnerAccountAllocation {
  accountFacts(factory: HostProviderGroupAccountFactsFactory): HostProviderGroupAccountFactsFactory;
  readonly acquireAccount: HostProviderGroupExecutionPrerequisites['acquireAccount'];
  canSwitchAccount?(providerId: string, hostSessionId: string, model: string, check: () => void, reservePercent?: number): Promise<boolean>;
  readonly allocator: NonNullable<HostPoolSchedulingDeps['allocator']>;
  readonly memoryCooling: NonNullable<HostPoolSchedulingDeps['memoryCooling']>;
  close(): void | Promise<void>;
}

export const HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS = 10_000;

export interface HostProviderGroupShareExecutionPort {
  readonly handoff: NonNullable<ProviderExecutionSources['shareHandoff']>;
  shareAccess(shareId: string): GroupDeviceAccess | null;
  dispose?(): Promise<void> | void;
}

export interface HostProviderGroupOwnerSources extends Pick<ProviderGroupWiringSources,
  'hostUsageService' | 'fastPolicies' | 'goal' | 'companionShadow' | 'withAvailabilityPolicyMutation'> {
  codexRuntime(): HostCodexHistorySource | null;
  nativeHistoryLink(): HostNativeHistoryLink | null;
  deviceLink(): Link | null;
  isProfileHeld(): boolean;
  isMakerTurnRunning(sessionId: string): boolean;
  isRemoteProviderInvocationAllowed(providerId: string): boolean;
  remoteProviderAccess?(): ReturnType<HostProviderGroupContinuitySources['remoteProviderAccess']>;
  readonly continuityHoldHooks?: HostProviderGroupContinuitySources['holdHooks'];
  providerViewsReadOnly?(): ReturnType<HostProviderGroupContinuitySources['listProviders']>;
  partyUsage?(): HostProviderGroupPartyUsage | null;
  readonly pool?: Omit<HostPoolSchedulingDeps, 'held' | 'holdGeneration' | 'facts'>;
  accountFacts?: HostProviderGroupAccountFactsFactory;
  readonly executionPrerequisites?: Omit<HostProviderGroupExecutionPrerequisites, 'deviceAuthorization'>;
  readonly accounts?: HostProviderGroupOwnerAccountAllocation;
  shareExecution?(): HostProviderGroupShareExecutionPort | null;
  readonly executionGate?: ProviderGroupExecutionGate;
  readonly recoveryLease?: ProviderExecutionSources['recoveryLease'];
  shareApprovals?(): ShareApprovalHooks | null;
}

type AccountInjected = Pick<HostProviderGroupOwnerSources, 'pool' | 'accountFacts' | 'executionPrerequisites' | 'accounts'>;
type AccountComposed<T> = Omit<T, 'pool' | 'accountFacts' | 'executionPrerequisites'> & Pick<HostProviderGroupOwnerSources, 'pool' | 'accountFacts'>
  & { readonly executionPrerequisites?: Omit<HostProviderGroupExecutionPrerequisites, 'deviceAuthorization'> & Partial<HostProviderGroupExecutionPrerequisites> };

export function hostProviderGroupOwnerAccountSources<T extends AccountInjected>(sources: T): AccountComposed<T> {
  const { accounts } = sources;
  if (!accounts) return sources;
  return {
    ...sources,
    ...(sources.pool ? { pool: { ...sources.pool, allocator: accounts.allocator, memoryCooling: accounts.memoryCooling } } : {}),
    ...(sources.accountFacts ? { accountFacts: accounts.accountFacts(sources.accountFacts) } : {}),
    executionPrerequisites: { ...HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES, ...sources.executionPrerequisites, acquireAccount: accounts.acquireAccount },
  };
}

export function hostProviderGroupOwnerExecution(store: Pick<HostProviderGroupStore, 'execution'>,
  sources: Pick<HostProviderGroupOwnerSources, 'executionPrerequisites' | 'isMakerTurnRunning' | 'deviceLink' | 'executionGate' | 'shareExecution' | 'recoveryLease'>, pool: HostPoolSchedulingSources | null,
): () => ProviderExecutionSources | undefined {
  const current = createHostProviderGroupDeviceAuthorization({ deviceLink: () => sources.deviceLink() });
  const assertDeviceAuthorized: ProviderExecutionSources['assertDeviceAuthorized'] = (peer, channel, sessionId, source) => {
    const assert = current();
    if (!assert) throw new Error(GROUP_DEVICE_AUTHORIZATION_EXPIRED);
    assert(peer, channel, sessionId, source);
  };
  const prerequisites = sources.executionPrerequisites ?? HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES;
  const shareHandoff = sources.shareExecution
    ? () => sources.shareExecution!()?.handoff ?? null
    : prerequisites.shareHandoff;
  return () => (providerGroupExecutionOpen(sources.executionGate)
    ? store.execution.executionSources({ ...prerequisites, ...(shareHandoff ? { shareHandoff } : {}),
      ...(sources.recoveryLease ? { recoveryLease: sources.recoveryLease } : {}), deviceAuthorization: () => assertDeviceAuthorized },
      sessionId => sources.isMakerTurnRunning(sessionId), pool?.readBoundSubscriptionBelowReserve)
    : undefined);
}

export interface HostProviderGroupOwnerPool extends HostPoolSchedulingSources {
  readonly accountFacts: HostSubscriptionAccountFactsSource;
  loginVerified(provider: SubscriptionProvider, accountId: string): void;
}

export function hostProviderGroupOwnerPool(
  sources: Pick<HostProviderGroupOwnerSources, 'pool' | 'accountFacts' | 'isProfileHeld'>,
  admission: Pick<HostProviderGroupOwnerServices['taskWriteAdmission'], 'profileHoldGeneration'>,
  ownerKey: () => string = activeOwnerScopeKey,
): HostProviderGroupOwnerPool | null {
  if (!sources.pool || !sources.accountFacts) return null;
  const hold = {
    held: () => sources.isProfileHeld(),
    holdGeneration: () => admission.profileHoldGeneration(),
  };
  const accountFacts = sources.accountFacts({ owner: ownerKey, ...hold });
  let pool: ReturnType<typeof hostProviderGroupPoolSources> | null = null;
  let off: (() => void) | null = null;
  try {
    pool = hostProviderGroupPoolSources({ ...sources.pool, facts: accountFacts.facts, ...hold });
    off = accountFacts.onAccountChange(() => pool!.invalidate());
  } catch (error) {
    try { off?.(); } catch { }
    try { pool?.close(); } catch { }
    try { accountFacts.close(); } catch { }
    throw error;
  }
  const activePool = pool;
  const activeOff = off;
  let closed = false;
  return {
    ...activePool,
    accountFacts,
    loginVerified: (provider, accountId) => accountFacts.invalidate(provider, accountId, 'quota-reset'),
    close() {
      if (closed) return;
      closed = true;
      try {
        activeOff();
      } finally {
        try {
          activePool.close();
        } finally {
          accountFacts.close();
        }
      }
    },
  };
}

function unreachable(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot reach shared computers yet');
}

function hasShareExecutionDispose(port: HostProviderGroupShareExecutionPort): boolean {
  for (let current: object | null = port; current; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, 'dispose');
    if (descriptor) return typeof descriptor.get === 'function' || descriptor.value !== undefined;
  }
  return false;
}

function disposeShareExecution(
  port: HostProviderGroupShareExecutionPort,
  timers: ProviderGroupBoundTimers,
  ms = HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: unknown = null;
    const clear = () => {
      if (timer !== null) {
        timers.clear(timer);
        timer = null;
      }
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      clear();
      resolve();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clear();
      reject(error);
    };
    let pending: Promise<void> | void;
    try {
      const dispose = port.dispose;
      if (!dispose) {
        succeed();
        return;
      }
      pending = dispose.call(port);
    } catch (error) {
      fail(error);
      return;
    }
    if (!pending || typeof (pending as PromiseLike<void>).then !== 'function') {
      succeed();
      return;
    }
    timer = timers.set(() => {
      fail(new Error('[PRECONDITION_FAILED] Provider group share execution dispose timed out'));
    }, ms);
    Promise.resolve(pending).then(succeed, fail);
  });
}

export function createHostProviderGroupStore(timers?: ProviderGroupBoundTimers) {
  const boundTimers = timers ?? PROVIDER_GROUP_REAL_TIMERS;
  const slot = createProviderGroupWriterSlot();
  const scopeListeners = new Set<() => void>();
  const announce = () => queueMicrotask(() => {
    for (const listener of [...scopeListeners]) {
      try { listener(); } catch { }
    }
  });
  const writer: ProviderGroupWriterSlot = {
    policy: slot.policy,
    bind(policy) { slot.bind(policy); announce(); },
    release(policy) { slot.release(policy); announce(); },
  };
  const storage = createHostGroupStorage(writer.policy);
  return {
    storage,
    writer,
    announce,
    timers: boundTimers,
    execution: createHostProviderGroupExecution(storage, boundTimers),
    remote: createHostProviderGroupRemote(),
    onScopeChanged(listener: () => void): () => void {
      scopeListeners.add(listener);
      return () => { scopeListeners.delete(listener); };
    },
  };
}

export type HostProviderGroupStore = ReturnType<typeof createHostProviderGroupStore>;

export function wireHostProviderGroupOwner(services: HostProviderGroupOwnerServices, store: HostProviderGroupStore,
  given: HostProviderGroupOwnerSources) {
  const { storage, writer, announce } = store;
  const offSession: (() => void)[] = [];
  const observedShareExecutions = new Map<HostProviderGroupShareExecutionPort['handoff'], HostProviderGroupShareExecutionPort>();
  let sources: ReturnType<typeof hostProviderGroupOwnerAccountSources<HostProviderGroupOwnerSources>> | undefined;
  let shares: ReturnType<typeof createHostGroupShareRead> | undefined;
  let relocator: ReturnType<typeof createHostNativeHistoryRelocator> | undefined;
  let reshare: ReturnType<typeof createHostGroupReshare> | undefined;
  let pool: HostProviderGroupOwnerPool | null = null;
  let wired: ReturnType<typeof wireProviderGroupServices> | null = null;
  let detach: (() => void) | undefined;
  let continuity: ReturnType<typeof createHostProviderGroupContinuity> | undefined;
  let detachContinuity: (() => void) | undefined;
  let detachRemote: (() => Promise<void>) | undefined;
  let readShareExecution: (() => HostProviderGroupShareExecutionPort | null) | undefined;
  try {
    sources = hostProviderGroupOwnerAccountSources(given);
    const activeSources = sources;
    shares = createHostGroupShareRead({
      serverApi: services.serverApi,
      account: () => services.account,
      deviceId: () => services.currentDeviceId,
      deviceLink: () => activeSources.deviceLink(),
      holdGeneration: () => services.taskWriteAdmission.profileHoldGeneration(),
      isProfileHeld: () => activeSources.isProfileHeld(),
      warn: code => services.hostLog.warn('provider group shares', { code }),
    });
    const activeShares = shares;
    relocator = createHostNativeHistoryRelocator({
      profileDir: services.profileDir,
      admission: services.taskWriteAdmission,
      link: () => activeSources.nativeHistoryLink(),
      codexHistory: {
        readCodexThreadStorageReadOnly: threadId => {
          const codex = activeSources.codexRuntime();
          if (!codex) throwIpcError('UNSUPPORTED_CAPABILITY', 'Codex history is unavailable on this computer');
          return codex.codexHistory.readCodexThreadStorageReadOnly(threadId);
        },
      },
    });
    const activeRelocator = relocator;
    offSession.push(onAppSessionCommitted(announce));
    offSession.push(onAppSessionStable(announce));
    offSession.push(services.profileHolds.subscribe(announce));
    reshare = createHostGroupReshare({
      storage,
      ownerKey: activeOwnerScopeKey,
      isBoundaryPending: isAppSessionBoundaryPending,
      received: activeShares.reshareReceived,
      onScopeChanged: store.onScopeChanged,
      shareDirectory: { captureShareGuestAccess: shareId => (activeShares.directory() ?? unreachable()).captureShareGuestAccess(shareId) },
      read: guarded => (activeSources.deviceLink() ?? unreachable()).invokeGuardedDeviceRead(guarded),
      changed: providerId => services.eventHub.publish({
        type: 'plugin_push', channel: PROVIDER_GROUP_IPC.CHANGED, payload: { providerId }, ownerStamp: getActiveDataOwnerPushStamp(),
      }),
    });
    const activeReshare = reshare;
    readShareExecution = (): HostProviderGroupShareExecutionPort | null => {
      const port = activeSources.shareExecution?.() ?? null;
      if (port) {
        const existing = observedShareExecutions.get(port.handoff);
        if (!existing || hasShareExecutionDispose(port)) {
          observedShareExecutions.set(port.handoff, port);
        }
      }
      return port;
    };
    const activeReadShareExecution = readShareExecution;
    pool = hostProviderGroupOwnerPool(activeSources, services.taskWriteAdmission);
    const activePool = pool;
    const openExecution = hostProviderGroupOwnerExecution(
      store,
      activeSources.shareExecution ? { ...activeSources, shareExecution: activeReadShareExecution } : activeSources,
      activePool,
    );
    const approvals = createShareApprovalGate(() => activeSources.shareApprovals?.() ?? null, refuseApprovalWatch);
    const remoteLinks = createHostProviderGroupRemoteLinks(approvals.assertRequest);
    detach = store.execution.attach({
      link: () => activeSources.deviceLink(),
      shareAccess: shareId => {
        if (!providerGroupExecutionOpen(activeSources.executionGate) || activeSources.isProfileHeld()
          || services.taskWriteAdmission.isOwnerBoundaryPending() || isAppSessionBoundaryPending()) return null;
        const bundle = wired?.bundle() ?? null;
        const policy = writer.policy();
        if (!bundle?.execution || !policy) return null;
        try { policy.check(); } catch { return null; }
        const ownerKey = activeOwnerScopeKey();
        const holdGen = services.taskWriteAdmission.profileHoldGeneration();
        const share = activeReadShareExecution();
        const access = share?.shareAccess(shareId) ?? null;
        if (!share || !access) return null;
        return () => {
          if (!providerGroupExecutionOpen(activeSources.executionGate) || activeSources.isProfileHeld()
            || services.taskWriteAdmission.isOwnerBoundaryPending() || isAppSessionBoundaryPending()
            || activeOwnerScopeKey() !== ownerKey || services.taskWriteAdmission.profileHoldGeneration() !== holdGen
            || writer.policy() !== policy || wired?.bundle() !== bundle
            || activeSources.shareExecution?.()?.handoff !== share.handoff) {
            throw new Error('[PERMISSION_DENIED] Provider group share access lost its owner');
          }
          policy.check();
          access();
        };
      },
      held: () => activeSources.isProfileHeld(),
      holdGeneration: () => services.taskWriteAdmission.profileHoldGeneration(),
      current: () => wired?.execution() ?? null,
      fastPolicy: () => wired?.bundle()?.command.dispatchFastPolicy ?? null,
      relocator: activeRelocator,
      routeChanged: (sessionId, route) => services.eventHub.publish({ type: 'session_changed', sessionId, patch: route }),
    });
    wired = wireProviderGroupServices(services, {
      storage,
      writer,
      deviceLink: () => activeSources.deviceLink(),
      withAvailabilityPolicyMutation: (providerId, work) => activeSources.withAvailabilityPolicyMutation(providerId, work),
      share: activeShares.ports,
      openExecution,
      cutover: () => ({
        reshare: { summary: activeReshare.summary, refreshIfStale: activeReshare.refreshIfStale, kick: activeReshare.kick },
        notifyShareCatalogChanged: () => {},
        remote: {
          deviceLink: () => {
            const link = activeSources.deviceLink();
            return link ? remoteLinks(link) : null;
          },
          revocation: () => {
            const link = activeSources.deviceLink();
            return link && linkRevocation(link);
          },
          async readDeviceCatalog(agentDeviceId) {
            const link = activeSources.deviceLink() ?? unreachable();
            return (await readDeviceProviderCatalog(remoteLink(link).invokeRemote, agentDeviceId, { groupMember: true })).views;
          },
          onApprovalWatchRegistered: approvals.onApprovalWatchRegistered,
          forgetWatchedRequest: approvals.forgetWatchedRequest,
        },
      }),
      hostUsageService: activeSources.hostUsageService,
      fastPolicies: activeSources.fastPolicies,
      ...(activeSources.goal ? { goal: activeSources.goal } : {}),
      ...(activeSources.companionShadow ? { companionShadow: activeSources.companionShadow } : {}),
    });
    const activeWired = wired;
    continuity = createHostProviderGroupContinuity({
      deviceLink: () => activeSources.deviceLink(),
      remoteProviderAccess: () => activeSources.remoteProviderAccess?.() ?? null,
      isProfileHeld: () => activeSources.isProfileHeld(),
      holdGeneration: () => services.taskWriteAdmission.profileHoldGeneration(),
      storage,
      listProviders: async () => await activeSources.providerViewsReadOnly?.() ?? [],
      readRunningTurns: () => activeWired.bundle()?.runtime.readRunningTurnsByProvider() ?? null,
      ...(activeSources.continuityHoldHooks ? { holdHooks: activeSources.continuityHoldHooks } : {}),
    });
    const activeContinuity = continuity;
    detachContinuity = activeContinuity.attach();
    detachRemote = store.remote.attach(createHostProviderGroupRemoteSource({
      bundle: () => activeWired.bundle(),
      localDeviceId: () => activeSources.deviceLink()?.getSelfDeviceId() ?? null,
      isProfileHeld: () => activeSources.isProfileHeld(),
      holdGeneration: () => services.taskWriteAdmission.profileHoldGeneration(),
      isRemoteAllowed: providerId => activeSources.isRemoteProviderInvocationAllowed(providerId),
      readGroup: providerId => storage.groups.readProviderGroup(providerId),
      acceptReportedUsage: (controller, report, admit) => (activeSources.partyUsage?.()
        ?? throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot record usage reports from linked computers yet')).acceptReport(controller, report, admit),
      ...(activePool ? { readBoundSubscriptionBelowReserve: activePool.readBoundSubscriptionBelowReserve } : {}),
      readLocalReservePercent: readHostProviderShareReserve,
      continuity: activeContinuity,
    }));
    activeReshare.start();
  } catch (error) {
    observedShareExecutions.clear();
    const safe = (step: () => void) => { try { step(); } catch { } };
    if (detach) safe(detach);
    if (detachContinuity) safe(detachContinuity);
    for (const off of offSession.splice(0)) safe(off);
    if (reshare) safe(() => reshare!.stop());
    if (detachRemote) {
      try { void detachRemote().catch(() => undefined); } catch { }
    }
    if (wired) {
      try { void wired.close().catch(() => undefined); } catch { }
    }
    if (continuity) safe(() => continuity!.close());
    if (shares) safe(() => shares!.close());
    if (pool) safe(() => pool!.close());
    try { void Promise.resolve((sources?.accounts ?? given.accounts)?.close()).catch(() => undefined); } catch { }
    if (relocator) {
      try { void relocator.close().catch(() => undefined); } catch { }
    }
    throw error;
  }
  const activeSources = sources;
  const activeShares = shares;
  const activeRelocator = relocator;
  const activeReshare = reshare;
  const activePool = pool;
  const activeWired = wired;
  const activeDetach = detach;
  const activeContinuity = continuity;
  const activeDetachContinuity = detachContinuity;
  const activeDetachRemote = detachRemote;
  const activeReadShareExecution = readShareExecution;
  let closing: Promise<void> | undefined;
  return {
    storage,
    pool: activePool,
    providerGroupCommand: activeWired.providerGroupCommand,
    providerGroup: activeWired.providerGroup,
    execution: activeWired.execution,
    shareGroup: createShareGroupReader(() => activeWired.bundle()),
    readRunningTurns: async (): Promise<ReadonlyMap<string, number> | null> =>
      await activeWired.bundle()?.runtime.readRunningTurnsByProvider() ?? null,
    shareGroupGuestRelay() {
      const bundle = activeWired.bundle();
      if (!bundle) return null;
      return {
        identity: bundle,
        ownerScope: () => bundle.runtime.ownerScope(),
        readGroup: (providerId: string) => storage.groups.readProviderGroup(providerId),
        resolveMembers: (providerId: string, group: Parameters<typeof bundle.runtime.directory.resolveMembers>[1]) =>
          bundle.runtime.directory.resolveMembers(providerId, group),
        reshareAllows: (agentDeviceId: string, reshareKey: string) => activeReshare.allows(agentDeviceId, reshareKey),
        noteReshareDenied: (agentDeviceId: string, reshareKey: string) => activeReshare.noteDenied(agentDeviceId, reshareKey),
        reshareNeedsUpdate: (agentDeviceId: string) => activeReshare.needsUpdate(agentDeviceId),
        bindFastPolicy: bundle.command.dispatchFastPolicy,
        canSwitchSubscriptionAccount: (providerId: string, hostSessionId: string, model: string, check: () => void, reservePercent: number) =>
          activeSources.accounts?.canSwitchAccount?.(providerId, hostSessionId, model, check, reservePercent) ?? Promise.resolve(false),
      };
    },
    sync(): void {
      activeShares.sync();
      activeWired.sync();
    },
    async retireOwner(): Promise<void> {
      activeShares.sync();
      activeWired.sync();
      const [execution] = await Promise.allSettled([store.execution.drained()]);
      await activeWired.drained();
      if (execution.status === 'rejected') throw execution.reason;
    },
    close(): Promise<void> {
      return closing ??= (async () => {
        activeDetach();
        activeDetachContinuity();
        for (const off of offSession.splice(0)) off();
        activeReshare.stop();
        const failures: unknown[] = [];
        try {
          if (providerGroupExecutionOpen(activeSources.executionGate)) {
            activeReadShareExecution();
          }
        } catch (error) {
          failures.push(error);
        }
        const shareToDispose = [...observedShareExecutions.values()];
        observedShareExecutions.clear();
        try {
          const drains = await Promise.allSettled([store.execution.drained(), activeDetachRemote(), activeWired.close()]);
          for (const drain of drains) {
            if (drain.status === 'rejected') failures.push(drain.reason);
          }
        } finally {
          const shareDisposals = await Promise.allSettled(
            shareToDispose.map(port => disposeShareExecution(port, store.timers)),
          );
          for (const settled of shareDisposals) {
            if (settled.status === 'rejected') failures.push(settled.reason);
          }
          const closeDownstream = (step: () => void) => {
            try { step(); } catch (error) { failures.push(error); }
          };
          const closeAsyncDownstream = (step: () => void | Promise<void> | undefined): Promise<void> => {
            try {
              return Promise.resolve(step()).then(() => undefined);
            } catch (error) {
              return Promise.reject(error);
            }
          };
          closeDownstream(() => activeContinuity.close());
          closeDownstream(() => activeShares.close());
          closeDownstream(() => activePool?.close());
          const asyncClosures = await Promise.allSettled([
            closeAsyncDownstream(() => activeSources.accounts?.close()),
            closeAsyncDownstream(() => activeRelocator.close()),
          ]);
          for (const settled of asyncClosures) {
            if (settled.status === 'rejected') failures.push(settled.reason);
          }
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'Provider group owner close did not drain');
      })();
    },
  };
}

export type HostProviderGroupOwner = ReturnType<typeof wireHostProviderGroupOwner>;
