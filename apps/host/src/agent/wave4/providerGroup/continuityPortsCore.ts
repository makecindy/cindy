import {
  findCatalogModel, isModelSelectableForNewRoute, supportsSubscriptionFastPolicy, type ProviderView,
} from '@cindy/model-providers';
import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import type { GroupContinuityGrant } from '../../../../../desktop/src/shared/providerGroupContinuity.js';

export const PROVIDER_GROUP_CONTINUITY_PORTS_NOTES = {
  transport: '续接只走 invokeRemoteWorker(peer, channel, args, preSend, true)：第 5 个参数关掉结果缓存，旧回包不能冒充这次的确认，preSend 由链接在每次写出前一刻调用。',
  access: '访问代次、设备代次和控制端许可读的是设备链接里那一个 createRemoteControlAccess 实例；链接没给读口时控制端一律不许可、代次读成 NaN，续接全部拒绝。',
  epoch: '远端许可纪元和变更通知直接取属主的 remoteProviderAccessStore；仓库不在时纪元读成 NaN、远端许可为否，续接拒绝。',
  fast: '是否需要快速策略用 @cindy/model-providers 的 supportsSubscriptionFastPolicy 对当前目录判定，与桌面续接、Host 分组命令同一条规则。',
  inspect: '执行端核验对齐桌面 continuityRuntime：现取 provider 列表，要求已连接、未暂停、允许远端、模型仍可新开；读不到运行中计数就拒绝，属主在等待期间变了也拒绝。',
  bind: '接纳时的快速策略绑定写进 groupFastPolicyStore，写入经 Host 分组存储的 withWriter，和分组命令共用一个写者；写失败就按会话压制快速策略。',
  running: '运行中计数按 provider 给出；分组按本机成员的 provider 合计。读不到（没有来源、抛错或不是 Map）一律回 null，不回 0；读得到时不在表里的 provider 才是 0。',
  events: '订阅返回释放函数。分组变更、远端许可变更作废该分组；访问整体变更作废全部，单台设备的访问变更或链接关闭作废该设备；hold 开始前和属主键变化前作废全部。监听器从不向事件源抛错。',
  follow: '设备链接和远端许可仓库都会重建：每次读取时比对身份，换了就撤下旧订阅、挂到新的上面，再在下一个微任务里清掉捕获已失效的授权并按属主撤回；不整体作废，换代后的第一次 pick 照常可带续接。远端许可纪元带上仓库实例号，新仓库的纪元不会和旧仓库撞值。',
} as const;

export interface ProviderGroupContinuityRemoteControlAccess {
  generation(): number;
  deviceGeneration(deviceId: string): number;
  isControllerAllowed(deviceId: string): boolean;
  onChanged(listener: (scope: 'all' | { deviceId: string }) => void): () => void;
}

export interface ProviderGroupContinuityProviderAccess {
  remoteProviderAccessEpoch(providerId: string): string;
  isRemoteProviderInvocationAllowed(providerId: string): boolean;
  onRemoteProviderAccessChanged(listener: (providerId: string) => void): () => void;
}

export interface ProviderGroupContinuityWorkerLink {
  invokeRemoteWorker(peer: string, channel: string, args: unknown[], assertRequestCurrent?: () => void, noResultCache?: boolean): Promise<unknown>;
}

export interface ProviderGroupContinuityTargets {
  invalidateGroup(group: string): void;
  invalidateDevice(deviceId: string): void;
  invalidateAll(): void;
  retireStale(): void;
}

export type ProviderGroupContinuityRunning = ReadonlyMap<string, number> | null;

function quiet(run: () => void) {
  try { run(); } catch { }
}

export function continuityUncachedInvoke(link: ProviderGroupContinuityWorkerLink) {
  return (peer: string, channel: string, args: unknown[], preSend: () => void) => link.invokeRemoteWorker(peer, channel, args, preSend, true);
}

export function continuityAccess(read: () => ProviderGroupContinuityRemoteControlAccess | null | undefined) {
  return {
    generation: () => read()?.generation() ?? Number.NaN,
    deviceGeneration: (deviceId: string) => read()?.deviceGeneration(deviceId) ?? Number.NaN,
    isControllerAllowed: (deviceId: string) => read()?.isControllerAllowed(deviceId) === true,
  };
}

export function continuityProviderEpoch(read: () => ProviderGroupContinuityProviderAccess | null | undefined) {
  const instances = new WeakMap<object, number>();
  let next = 0;
  return (providerId: string): string | number => {
    const store = read();
    if (!store) return Number.NaN;
    let instance = instances.get(store);
    if (instance === undefined) instances.set(store, instance = ++next);
    return JSON.stringify([instance, store.remoteProviderAccessEpoch(providerId)]);
  };
}

export function continuityRemoteAllowed(read: () => ProviderGroupContinuityProviderAccess | null | undefined) {
  return (providerId: string) => read()?.isRemoteProviderInvocationAllowed(providerId) === true;
}

export type ProviderGroupContinuityCatalogEntry = Parameters<typeof supportsSubscriptionFastPolicy>[0] & { readonly id: string };

export function continuityFastPolicyRequired(catalog: () => { readonly providers: readonly NonNullable<ProviderGroupContinuityCatalogEntry>[] }) {
  return (providerId: string) => supportsSubscriptionFastPolicy(catalog().providers.find(provider => provider.id === providerId));
}

export function continuityRunningTurns(read: () => Promise<ProviderGroupContinuityRunning> | ProviderGroupContinuityRunning | undefined) {
  return async (): Promise<ProviderGroupContinuityRunning> => {
    try {
      const value = await read();
      return value instanceof Map ? value : null;
    } catch {
      return null;
    }
  };
}

export function continuityRunningTurnsFor(running: () => Promise<ProviderGroupContinuityRunning>, readGroup: (id: string) => ProviderGroupConfig | null) {
  return async (id: string): Promise<number | null> => {
    const counts = await running();
    if (!counts) return null;
    const group = readGroup(id);
    if (!group) return counts.get(id) ?? 0;
    const providers = new Set(group.members.filter(member => member.kind === 'local').map(member => member.providerId));
    let total = 0;
    for (const providerId of providers) total += counts.get(providerId) ?? 0;
    return total;
  };
}

export interface ProviderGroupContinuityInspectPorts {
  captureScope(): () => void;
  listProviders(): Promise<readonly ProviderView[]>;
  isRemoteAllowed(providerId: string): boolean;
  runningTurns(): Promise<ProviderGroupContinuityRunning>;
  fastPolicyRequired(providerId: string): boolean;
}

export function createProviderGroupContinuityInspect(ports: ProviderGroupContinuityInspectPorts) {
  return async (grant: GroupContinuityGrant): Promise<{ running: number; fastPolicyRequired: boolean }> => {
    const assertOwner = ports.captureScope();
    const providers = await ports.listProviders();
    assertOwner();
    const provider = providers.find(candidate => candidate.id === grant.providerId);
    const found = provider ? findCatalogModel(provider, grant.model, grant.agentKind) : null;
    if (!provider?.connected || provider.suspended || !ports.isRemoteAllowed(grant.providerId)
      || !found || !isModelSelectableForNewRoute(found, { userProvider: provider.source === 'user' })) {
      throw new Error('[ACCESS_REVOKED] The executor no longer offers this provider/model');
    }
    const running = await ports.runningTurns();
    assertOwner();
    if (!running) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Executor load is not ready');
    return { running: running.get(grant.providerId) ?? 0, fastPolicyRequired: ports.fastPolicyRequired(grant.providerId) };
  };
}

export interface ProviderGroupContinuityFastStore {
  received(origin: string, group: string): { revision: number; allowFast: boolean } | null;
  receive(origin: string, command: RemoteAgentFastPolicy, selfDeviceId: string | null, assertCurrent: () => void,
    trustedLocalTask?: string, cached?: boolean): Promise<unknown>;
  suppress(sessionId: string, origin: string, group: string): void;
}

export interface ProviderGroupContinuityBindPorts {
  store: ProviderGroupContinuityFastStore;
  selfDeviceId(): string | null;
  hostSessionIdFor(controller: string, sessionId: string): string;
}

export function createProviderGroupContinuityBindFast(ports: ProviderGroupContinuityBindPorts) {
  return async (origin: string, grant: GroupContinuityGrant, sessionId: string, current: () => boolean): Promise<void> => {
    const assertCurrent = () => { if (!current()) throw new Error('[ACCESS_REVOKED] Group routing context changed'); };
    assertCurrent();
    const policy = ports.store.received(origin, grant.group);
    try {
      await ports.store.receive(origin, {
        group: grant.group, ...(policy ?? { revision: 0, allowFast: false }),
        binding: { sessionId, controllerDeviceId: grant.controller },
      }, ports.selfDeviceId(), assertCurrent, undefined, true);
    } catch {
      assertCurrent();
      ports.store.suppress(ports.hostSessionIdFor(grant.controller, sessionId), origin, grant.group);
    }
    assertCurrent();
  };
}

export function followSource<T extends object>(read: () => T | null | undefined, subscribe: (value: T) => () => void, swapped: () => void) {
  let tracked: T | null = null;
  let off: (() => void) | null = null;
  let active = false;
  const drop = () => {
    quiet(() => off?.());
    off = null;
    tracked = null;
  };
  const sync = (): T | null => {
    const value = read() ?? null;
    if (!active || value === tracked) return value;
    const hadSource = tracked !== null;
    drop();
    tracked = value;
    if (value) {
      try { off = subscribe(value); } catch { off = null; }
    }
    if (hadSource) quiet(swapped);
    return value;
  };
  return {
    sync,
    start() {
      active = true;
      sync();
    },
    stop() {
      active = false;
      drop();
    },
  };
}

export interface ProviderGroupContinuityEventPorts {
  onGroupChanged(listener: (group: string | null) => void): () => void;
  onBeforeProfileHold(listener: () => void): () => void;
  onOwnerChanging(listener: () => void): () => void;
}

export function attachProviderGroupContinuityEvents(target: ProviderGroupContinuityTargets, ports: ProviderGroupContinuityEventPorts): () => void {
  const all = () => quiet(() => target.invalidateAll());
  const offs: Array<() => void> = [];
  const add = (subscribe: () => () => void) => {
    try { offs.push(subscribe()); } catch { }
  };
  add(() => ports.onBeforeProfileHold(all));
  add(() => ports.onOwnerChanging(all));
  add(() => ports.onGroupChanged(group => quiet(() => { if (group) target.invalidateGroup(group); else target.invalidateAll(); })));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const off of offs.splice(0)) quiet(off);
  };
}

export function accessChangeListener(target: ProviderGroupContinuityTargets) {
  return (scope: 'all' | { deviceId: string }) => quiet(() => {
    if (scope === 'all') target.invalidateAll();
    else if (scope && typeof scope.deviceId === 'string' && scope.deviceId) target.invalidateDevice(scope.deviceId);
  });
}
