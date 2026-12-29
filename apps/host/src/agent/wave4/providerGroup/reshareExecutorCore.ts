import { parseRemoteAgentCaps, type ProviderShareOwned, type ProviderShareReceived } from '@cindy/device-link';
import { createProviderGroupReshare, type ProviderGroupReshare } from '../../../../../desktop/src/main/provider-group/reshare.js';
import { pruneRemovedShareMembers, recordShareHosts } from '../../../../../desktop/src/main/provider-group/removedShares.js';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../../../../desktop/src/shared/providerShare.js';

export const HOST_GROUP_RESHARE_NOTES = {
  role: '分组侧转分享执行者：从分组里移出共享电脑后，向属主那台电脑撤销转分享并删掉清理记录；已收分享确认消失时移出对应成员；记录共享电脑所在主机。复用桌面 reshare.ts 与 removedShares.ts，不改写。D5 的 6b/6c 是协议另一端（本机收到转分享请求后的同步、撤回与中继消费），不含这三件事。',
  lock: '不把整轮同步交给 withWriter：readCaps、invoke 等远端调用期间不占订阅写锁，用户照常能保存分组。只有删清理记录、移出成员、记录主机这几步真正写文件时才取 Host 写权，且整段只做本地读写。',
  scope: '每个作用域绑定当时的账号和 Host 写者。远端返回后、写文件前重新核对账号、写者和边界；换号、交出写权或 hold 后不写，旧作用域停掉，随即按新写者重建并补跑一轮；当时没有可用写者时，由 onScopeChanged（写权交接、换号、边界结束时由装配通知）在条件恢复后补跑，start 时还没有写者也靠它接上。删清理记录由存储按 token 原子比对，新 token 的记录不会被旧答复删掉。',
  prune: '只有已收分享列表在所有区域都确认、且来宾策略已确认时才移出成员；启动中、断线、部分区域不可用、换号期间确认集为 null，一个成员都不删。Host 的已收分享目前不确认跨区域列表（provider-share-received.ts 的 unconfirmedCrossRegion），所以确认集在 Host 上一直是 null，暂不自动移出成员，与桌面客户端模式现状一致；Host 支持跨区域确认后自动生效。',
  resume: '清理记录落在分组文件里：远端失败按核心的退避重试；远端成功但删记录失败时下一轮重发空名单再删，属主侧重复撤销无副作用；Host 重启后 start 会以 startup 再跑一轮。',
  removedPaused: '分享为 removed 或 paused 时核心不发清理，记录留着；Host 上确认集为 null，已消失的分享判为 unknown，核心照常按退避重试，但分享目录捕获不到来宾访问，本地就拒绝，不会发出请求。removed：属主移除成员或删分享时会断开该来宾控制端并按 (shareId, memberId) 修剪转分享记录，转分享请求也必须来自仍在名单里的来宾，所以授权已随分享失效，记录只是待删的残留。paused：成员仍在、授权仍在，恢复后已收分享变更会再次触发清理并续做。',
  replay: '写权恢复后补跑（不取锁先看有没有要改的成员，没有就不碰订阅写锁，免得和用户保存撞锁）：onScopeChanged 除了 kick 转分享同步，还按新作用域当时的已收分享补跑一轮移出成员和记录主机；没有写者时 pruneSoon 不留状态，靠下一次作用域通知接上。上一轮还在跑时记下当前账号的待办，跑完且仍是同一账号才再跑一轮；换号后旧账号的待办作废，补跑只读新作用域的快照。确认集为 null 时补跑也不删成员。',
  owned: '正向同步（按我分出去的成员补转分享条目）要属主侧快照。7a 期间 ownedShares 传 null：核心不发名单；allows 恒为 false，needsUpdate 恒为 false，summary 为 null，与桌面客户端模式现状一致，不会因此放行。7b 启动属主侧时再接。',
} as const;

type Availability = 'unknown' | 'online' | 'offline' | 'paused' | 'removed';

export interface HostGroupReshareWriter {
  assertCurrent(): void;
}

export interface HostGroupReshareGroups {
  listProviderGroups(): Record<string, ProviderGroupConfig>;
  listProviderGroupReshareCleanups(): Readonly<Record<string, string>>;
  completeProviderGroupReshareCleanup(agentDeviceId: string, token: string): Promise<void>;
  writeProviderGroup(providerId: string, config: unknown): Promise<unknown>;
  updateProviderGroup(providerId: string,
    updater: (current: ProviderGroupConfig | null) => ProviderGroupConfig | null | undefined): Promise<ProviderGroupConfig | null>;
}

export interface HostGroupReshareReceived {
  list(): readonly ProviderShareReceived[];
  confirmedIds(): ReadonlySet<string> | null;
  onChanged(listener: () => void): () => void;
}

export interface HostGroupResharePorts {
  ownerKey(): string;
  isBoundaryPending(): boolean;
  writer(): HostGroupReshareWriter | null;
  withWriter(task: () => Promise<void>): Promise<void>;
  groups: HostGroupReshareGroups;
  pruneBindings(providerId: string, keep: ReadonlySet<string> | null): Promise<void>;
  received: HostGroupReshareReceived;
  onScopeChanged(listener: () => void): () => void;
  ownedShares?(): readonly ProviderShareOwned[] | null;
  invoke(agentDeviceId: string, request: unknown, assertCurrent: () => void): Promise<unknown>;
  changed?(providerId: string): void;
  now(): number;
  log: { info?(message: string, meta?: Record<string, unknown>): void; debug?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

interface Scope {
  readonly owner: string;
  readonly writer: HostGroupReshareWriter;
  alive: boolean;
  reshare: ProviderGroupReshare;
}

const scopeChanged = () => new Error('[PRECONDITION_FAILED] Provider group reshare scope changed');

export function createHostGroupReshareCore(ports: HostGroupResharePorts) {
  let started = false;
  let scope: Scope | null = null;
  let unsubscribe: (() => void) | null = null;
  let offScope: (() => void) | null = null;
  let pruning: Promise<void> | null = null;
  let pendingOwner: string | null = null;

  function retire(target: Scope): void {
    target.alive = false;
    if (scope === target) scope = null;
    queueMicrotask(() => {
      target.reshare.stop();
      rearm();
    });
  }

  function rearm(): void {
    if (!started) return;
    const target = current();
    if (!target) return;
    target.reshare.kick('scope-changed');
    pruneSoon();
  }

  function live(target: Scope): boolean {
    if (!target.alive) return false;
    if (scope === target && started && !ports.isBoundaryPending()
      && ports.ownerKey() === target.owner && ports.writer() === target.writer) return true;
    retire(target);
    return false;
  }

  function assertLive(target: Scope): void {
    if (!live(target)) throw scopeChanged();
    target.writer.assertCurrent();
  }

  async function write(target: Scope, task: () => Promise<void>): Promise<void> {
    assertLive(target);
    await ports.withWriter(async () => {
      assertLive(target);
      await task();
      assertLive(target);
    });
  }

  async function invoke(target: Scope, agentDeviceId: string, request: unknown): Promise<unknown> {
    assertLive(target);
    const result = await ports.invoke(agentDeviceId, request, () => assertLive(target));
    assertLive(target);
    return result;
  }

  function availability(agentDeviceId: string): Availability {
    if (!agentDeviceId.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX)) return 'unknown';
    const shareId = agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length);
    const share = ports.received.list().find(item => item.shareId === shareId);
    if (share) return share.status === 'paused' ? 'paused' : share.hostOnline ? 'online' : 'offline';
    const confirmed = ports.received.confirmedIds();
    return confirmed && !confirmed.has(shareId) ? 'removed' : 'unknown';
  }

  function sharedGroupsChanged(target: Scope): void {
    if (!live(target)) return;
    for (const [providerId, config] of Object.entries(ports.groups.listProviderGroups())) {
      if (config.members.some(member => member.kind === 'share')) ports.changed?.(providerId);
    }
  }

  function create(owner: string, writer: HostGroupReshareWriter): Scope {
    const target = { owner, writer, alive: true } as Scope;
    target.reshare = createProviderGroupReshare({
      listGroups: () => (live(target) ? ports.groups.listProviderGroups() : {}),
      ownedShares: () => (live(target) ? ports.ownedShares?.() ?? null : null),
      pendingCleanups: () => (live(target) ? ports.groups.listProviderGroupReshareCleanups() : {}),
      shareAvailability: agentDeviceId => (live(target) ? availability(agentDeviceId) : 'unknown'),
      completeCleanup: (agentDeviceId, token) => write(target, () => ports.groups.completeProviderGroupReshareCleanup(agentDeviceId, token)),
      readCaps: async agentDeviceId => parseRemoteAgentCaps(await invoke(target, agentDeviceId, { op: 'caps' })),
      invoke: (agentDeviceId, request) => invoke(target, agentDeviceId, request),
      changed: () => sharedGroupsChanged(target),
      now: ports.now,
      log: ports.log,
    });
    return target;
  }

  function current(): Scope | null {
    if (scope && live(scope)) return scope;
    if (!started || ports.isBoundaryPending()) return null;
    const writer = ports.writer();
    const owner = ports.ownerKey();
    if (!writer || !owner) return null;
    scope = create(owner, writer);
    return scope;
  }

  function groupChanged(target: Scope, providerId: string): void {
    if (live(target)) ports.changed?.(providerId);
  }

  function pruneNeeded(): boolean {
    const confirmed = ports.received.confirmedIds();
    const hosts = new Map(ports.received.list().map(share => [share.shareId, share.hostDeviceId]));
    return Object.values(ports.groups.listProviderGroups()).some(config => config.members.some(member => {
      if (member.kind !== 'share' || !member.agentDeviceId?.startsWith(PROVIDER_SHARE_AGENT_DEVICE_PREFIX)) return false;
      const shareId = member.agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length);
      const host = hosts.get(shareId);
      return (confirmed !== null && !confirmed.has(shareId)) || (host !== undefined && host !== member.hostDeviceId);
    }));
  }

  function pruneSoon(): void {
    const target = current();
    if (!target) return;
    if (pruning) {
      pendingOwner = target.owner;
      return;
    }
    pendingOwner = null;
    if (!pruneNeeded()) return;
    const ownerKey = () => { assertLive(target); return target.owner; };
    let removedAny = false;
    pruning = write(target, async () => {
      const removed = await pruneRemovedShareMembers({
        confirmedShareIds: () => (live(target) ? ports.received.confirmedIds() : null),
        listGroups: () => ports.groups.listProviderGroups(),
        updateGroup: async (providerId, updater) => { assertLive(target); return ports.groups.updateProviderGroup(providerId, updater); },
        pruneBindings: async (providerId, keep) => { assertLive(target); await ports.pruneBindings(providerId, keep); },
        ownerKey,
        changed: providerId => groupChanged(target, providerId),
      });
      if (removed.length > 0) {
        ports.log.info?.('provider group: removed computers whose share is gone', { count: removed.length });
        removedAny = true;
      }
    }).then(() => {
      if (removedAny && live(target)) target.reshare.kick('share-removed');
    }).catch((error: unknown) => {
      ports.log.warn('provider group: removing gone shares failed', { error: error instanceof Error ? error.message : String(error) });
    }).then(() => write(target, async () => {
      const updated = await recordShareHosts({
        shareHosts: () => new Map(ports.received.list().map(share => [share.shareId, share.hostDeviceId])),
        listGroups: () => ports.groups.listProviderGroups(),
        updateGroup: async (providerId, updater) => { assertLive(target); return ports.groups.updateProviderGroup(providerId, updater); },
        ownerKey,
        changed: providerId => groupChanged(target, providerId),
      });
      if (updated.length > 0) ports.log.info?.('provider group: recorded the computers of shared-in members', { count: updated.length });
    })).catch((error: unknown) => {
      ports.log.warn('provider group: recording shared-in computers failed', { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      pruning = null;
      const again = pendingOwner;
      pendingOwner = null;
      if (again !== null && started && current()?.owner === again) pruneSoon();
    });
  }

  function received(): void {
    pruneSoon();
    current()?.reshare.kick('received');
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      unsubscribe = ports.received.onChanged(received);
      offScope = ports.onScopeChanged(rearm);
      current()?.reshare.kick('startup');
    },
    stop(): void {
      started = false;
      pendingOwner = null;
      unsubscribe?.();
      unsubscribe = null;
      offScope?.();
      offScope = null;
      if (scope) retire(scope);
    },
    allows: (agentDeviceId: string, reshareKey: string | undefined) => current()?.reshare.allows(agentDeviceId, reshareKey) ?? false,
    needsUpdate(agentDeviceId: string): boolean {
      const target = current();
      if (!target || !ports.ownedShares?.()) return false;
      return target.reshare.needsUpdate(agentDeviceId);
    },
    summary: (providerId: string, agentDeviceId: string) => current()?.reshare.summary(providerId, agentDeviceId) ?? null,
    kick(reason: string): void { current()?.reshare.kick(reason); },
    refreshIfStale(): void { current()?.reshare.refreshIfStale(); },
    noteDenied(agentDeviceId: string, reshareKey: string): void { current()?.reshare.noteDenied(agentDeviceId, reshareKey); },
    async sync(reason: string): Promise<void> { await current()?.reshare.sync(reason); },
    async settled(): Promise<void> { while (pruning) await pruning; },
    pruneSoon,
  };
}

export type HostGroupReshareCore = ReturnType<typeof createHostGroupReshareCore>;
