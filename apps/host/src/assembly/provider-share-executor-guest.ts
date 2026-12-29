import { parseProviderSharePeer } from '@cindy/device-link';
import { startProviderShareDelegationRechecks } from '../../../desktop/src/main/device-link/providerShareDelegationChecks.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { createShareDelegationCore } from '../agent/wave4/providerShareDelegationCore.js';
import { createShareExecutorGuest, type ShareExecutorGuestPorts } from '../agent/wave4/providerShareExecutorGuestCore.js';
import { createShareExecutorSources, type ShareExecutorSourcePorts } from '../agent/wave4/providerShareExecutorSourcesCore.js';
import type { StandbyGuestsScope } from '../agent/wave4/providerShareStandbyGuestsCore.js';
import type { StandbyUsageSample } from '../agent/wave4/providerShareStandbyUsageCore.js';
import { bindExecutorStandby } from './provider-share-actions.js';
import type { createHostShareLease } from './provider-share-lease.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostStandbyGuests } from './provider-share-standby-guests.js';
import { createHostStandbyMembers } from './provider-share-standby-members.js';
import { createHostStandbyReconnect } from './provider-share-standby-reconnect.js';
import { createHostStandbyUsage, type HostStandbyUsageScope } from './provider-share-standby-usage.js';

const log = createLogger('provider-share:executor-guest');

export const HOST_SHARE_EXECUTOR_GUEST_NOTES = {
  dormant: '休眠装配：没有生产模块加载，不注册通道、不进 main.ts。7b 把 factory 传给委托会话工厂，把 bindStandby 传给分享服务的 standby，把 usage 接到可用性同步，把 executors 接到执行者核对，用 guest 包住来宾运行时的执行端口，把 retryUsage 传给属主侧的定时清理，把 revokeGuest 接到按来宾断开连接，退出时调 close。',
  recheck: '直连授权每分钟向服务端复查一次，属主撤掉来宾时即使通知不到本机，也会在下次复查时停下。问不到就保留到原定期限，不当成已撤销。备用授权由重连刷新复查。',
  members: '备用名单整个进程只有一份读写对象。重连刷新和来宾开对话共用它，写入都排在同一条队列里，不会互相覆盖。',
  record: '来宾用量只在开对话时本机确实持有备用授权才记；委托会话换代后旧的记录句柄作废，已经落盘的行重连后照常上报。',
  cleanup: '成员离开或重新加入时，先作废本机这位来宾的授权，再严格清理他在本机的对话；清理没有完成就保留待清理标记，期间不放行。',
} as const;

type Lease = ReturnType<typeof createHostShareLease>;
type Check = () => void;
type Guard = { current: Check; check: Check; signal: AbortSignal };
type StandbyContext = { signal: AbortSignal; ownerScope: string; ownerDeviceId: string; lease: Lease; isCurrent(): boolean };

export interface HostShareExecutorGuestDeps extends ShareExecutorSourcePorts, Pick<ShareExecutorGuestPorts, 'readProviders' | 'models' | 'connect'> {
  files(): { members: string; usage: string };
  session(): { lease: Lease; delegation: Pick<ReturnType<typeof createShareDelegationCore>, 'check' | 'retryAt'> } | null;
  captureWritable(): Check;
  purgeGuest(peer: string, reapproved: boolean, guard: Guard): Promise<void>;
  revokeGuest(peer: string): Promise<void>;
  availabilityChanged?(): void;
}

function unavailable(): never {
  throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] Shared executor is not ready'), { code: 'REMOTE_AGENT_UNAVAILABLE' });
}

export function createHostShareExecutorGuest(deps: HostShareExecutorGuestDeps) {
  const sources = createShareExecutorSources(deps);
  const members = createHostStandbyMembers(createNodeStandbyFileIo(() => deps.files().members));
  const lease = () => deps.session()?.lease ?? unavailable();
  let connection: ReturnType<typeof bindExecutorStandby<StandbyUsageSample[]>> | null = null;

  const execution = createShareExecutorGuest({
    readProviders: () => deps.readProviders(), models: deps.models, connect: device => deps.connect(device),
    providerAllowed: id => deps.providerAllowed(id), captureWritable: () => deps.captureWritable(), ownerScope: () => deps.ownerScope(),
    lease: () => deps.session()?.lease ?? null,
    captureStandby: (peer, sessionId) => connection?.capture(peer, sessionId) ?? null,
    warn: message => log.warn(message),
  });

  const stopRechecks = startProviderShareDelegationRechecks({
    leases() {
      try {
        const rows = lease().leases().filter(row => !row.availability);
        for (const row of rows) execution.remember(row.peer, row.sessionId);
        return rows.map(({ peer, sessionId, ...row }) => ({ peer, sessionId, lease: row }));
      } catch { return []; }
    },
    minRetryAt: () => deps.session()?.delegation.retryAt() ?? 0,
    async check({ peer, lease: row }) {
      const guest = parseProviderSharePeer(peer);
      const session = deps.session();
      if (guest?.role !== 'guest' || !session) unavailable();
      const { shareId, memberId, deviceId: guestDeviceId } = guest;
      return session.delegation.check({ shareId, memberId, guestDeviceId, executorDeviceId: deps.device }, row.generation,
        { background: true, ...(row.linkedShareAgentNet ? { linkedShareAgentNet: true } : {}) });
    },
    invalidate({ peer, sessionId, lease: row }) {
      const check = deps.captureWritable();
      lease().invalidate(peer, sessionId, row.nonce, { current: check, check, signal: new AbortController().signal });
      if (!lease().guestAccess(peer)) void deps.revokeGuest(peer).catch(() => log.warn('withdrawn share guest was not disconnected'));
    },
  });

  function guests(input: Pick<StandbyGuestsScope, 'owner' | 'device' | 'signal' | 'guard'>, live: () => boolean, leases: () => Lease) {
    const scope: StandbyGuestsScope = {
      ...input, ...members.ports, ...sources.standby, endpoint: deps.endpoint(),
      async cleanup(peer, reapproved, guard) {
        for (const row of leases().leases()) {
          if (row.peer === peer) leases().invalidate(peer, row.sessionId, row.nonce, guard);
        }
        guard.check();
        await deps.purgeGuest(peer, reapproved, guard);
        guard.check();
      },
    };
    return createHostStandbyGuests(scope, () => live() && deps.endpoint() === scope.endpoint ? scope : null, leases);
  }

  const factory = {
    policyRevision: () => deps.policyRevision(),
    fence(peer: string): 'none' | 'clean' | 'pending_cleanup' | 'unreadable' {
      try {
        const { member } = members.ports.read(peer);
        if (!member) return 'none';
        return member.pendingCleanup ? 'pending_cleanup' : 'clean';
      } catch {
        return 'unreadable';
      }
    },
    authorization: { control: sources.lease.control, provider: sources.lease.provider },
    delegation: () => sources.delegation,
    lease: () => sources.lease,
    standby(context: StandbyContext) {
      const current = () => { if (!context.isCurrent()) unavailable(); };
      return guests({
        owner: context.ownerScope, device: context.ownerDeviceId, signal: context.signal,
        guard() {
          const writable = deps.captureWritable();
          const check = () => { current(); writable(); };
          check();
          return { current, check, signal: context.signal };
        },
      }, () => context.isCurrent(), () => context.lease);
    },
  };

  function bindStandby(context: Parameters<typeof bindExecutorStandby>[0]) {
    const bound = bindExecutorStandby<StandbyUsageSample[]>(context, {
      endpoint: () => deps.endpoint(),
      files: () => deps.files(),
      leases: { captureReceipt: (peer, session) => deps.session()?.lease.captureReceipt(peer, session) ?? null },
      queue(input) {
        const scope: HostStandbyUsageScope = { ...input, ...sources.usage, io: createNodeStandbyFileIo(() => input.file) };
        return createHostStandbyUsage(scope, () => input.current() ? scope : null);
      },
      guests: input => guests(input, input.current, lease),
      reconnect: ports => createHostStandbyReconnect({
        ...ports, warn: (message, details) => log.warn(message, details),
        ...(deps.availabilityChanged ? { availability: () => deps.availabilityChanged!() } : {}),
      }),
    });
    connection = bound;
    context.signal.addEventListener('abort', () => { if (connection === bound) connection = null; }, { once: true });
    return bound;
  }

  return {
    factory, bindStandby,
    executors: sources.executors,
    withdraw: sources.withdraw,
    revokeUnsourced: sources.revokeUnsourced,
    guest: execution.guest,
    retryUsage: execution.retry,
    close: stopRechecks,
    usage: {
      async flush() { await connection?.refresh(); },
      async import(shareId: string) {
        const writable = deps.captureWritable();
        await sources.importUsage(shareId, { beforeSend: writable, signal: AbortSignal.timeout(120_000) });
      },
    },
  };
}

export type HostShareExecutorGuest = ReturnType<typeof createHostShareExecutorGuest>;
