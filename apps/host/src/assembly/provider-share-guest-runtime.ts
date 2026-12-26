import { parseProviderSharePeer } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../desktop/src/main/device-link/dispatch.js';
import type { ProviderShareDirectReceiptRoute as Route } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  createShareDirectLeaseClock, type ShareDirectLeaseReply,
} from '../agent/wave4/providerShareDirectLeaseClockCore.js';
import type { DirectJournal, ShareDirectJournalScope } from '../agent/wave4/providerShareDirectJournalCore.js';
import type { ShareExecutionScope } from '../agent/wave4/providerShareExecutionCore.js';
import { createShareGuestAdmission, type ShareGuestGateView } from '../agent/wave4/providerShareGuestAdmissionCore.js';
import type { ShareMemberEffects } from '../agent/wave4/providerShareMembershipCore.js';
import { createShareRunHostEffects, type ShareRunHost } from '../agent/wave4/providerShareRunHostEffectsCore.js';
import { createHostShareDirectJournal } from './provider-share-direct-journal.js';
import { createHostProviderShareExecution } from './provider-share-execution.js';
import type { HostShareUsageLedger } from './provider-share-usage.js';

export const HOST_SHARE_GUEST_RUNTIME_NOTES = {
  dormant: '本文件只提供工厂，不注册通道、不启动生命周期或计时器、不改设备链路；第 7b 切换包按证据目录的合装步骤接入。',
  gate: 'bind 传 PR 乙分享命令组合导出的过闸 lifecycle 与 reconnect.open，只绑一次；未绑定前所有来宾准入都拒绝。执行、属主访问、直接执行日志和分配都只拿准入视图。',
  usage: '用量只走 B6 的同一个用量实例和同一把写闸：本地执行的用量记录排进一笔用量事务并落盘，事务里再核准入代次、作用域和闸门是否开着。换代后迟到的、或在掉线期间才轮到的记录被丢弃；掉线前已记下、重连后才轮到的记录是真实发生的用量，照常落盘。读取走同一实例的读视图。',
  effects: 'lifecycle 给生命周期／成员结清的 effects 与 openUsage：中止、在跑控制者、严格清理来自同一个活 runHost；转分享裁剪、直接执行清理和写闸分别来自执行 Core、当前作用域的直接执行日志和 B6。',
  fresh: '恢复只认本轮恢复开始之后才开始、并且完整成功的属主列表读取（与重连闸门同一套读取序号）：先后刷新两次，第一次可能并进恢复之前就在跑的读取，第二次一定是新的；读取序号没有超过恢复开始时的序号就按失败处理，不拿换手或换代之前的旧名单放行。',
  handover: 'handover 端口由合装接 B7 保险库的换手刷新：准入作用域键带上它的写入者代次，换手即重置准入、中止来宾并要求重新恢复，不依赖外层作用域键是否变化；pending 为真时一律拒绝准入，恢复在结清待清理项之后调用 settle，成功且 pending 转为假才继续；失败保持拒绝，下一轮恢复重试。代次为零（重启或重建）时 B7 这道闸不生效，由上面的新读取要求保证 B11 不在权威对账完成前放行。',
  journal: '每个作用域一份直接执行日志，作用域一换就中止旧日志的信号；续租的截止由属主侧双时钟决定，路由在两个时钟任一到期就不再放行。恢复时连做两次对账：第一次可能并进恢复之前别处发起、因闸门关着而空转的对账，第二次一定在恢复自己的上下文里完整跑一遍。',
} as const;

type Check = () => void;
type Guard = { check: Check; signal: AbortSignal };
type Transport = ShareDirectJournalScope['transport'];
type RenewReply = ShareDirectLeaseReply & {
  linkedShareAgentNet?: true;
  delegationSource?: string;
  settleRegistration(saved: boolean): void;
};

export interface HostShareGuestScope {
  key: string;
  ownerScope: string;
  ownerDeviceId: string;
}

export interface HostShareGuestJournalSources extends Pick<ShareDirectJournalScope,
  'captureOwner' | 'policyRevision' | 'executorAllowed' | 'targetAllowed' | 'standbyLimit'> {
  transport: Omit<Transport, 'renew'> & { renew(previous: Readonly<Route>, guard: Guard): Promise<RenewReply> };
}

export interface HostShareGuestGate {
  lifecycle: ShareGuestGateView & { refresh(reason?: string): Promise<void>; lastReadFinished(): number };
  open(): boolean;
  readSequence(): number;
}

export interface HostShareGuestHandover {
  generation(): number;
  pending(): boolean;
  settle(check: Check): Promise<void>;
}

export interface HostShareGuestRuntimeSources {
  scope(): HostShareGuestScope | null;
  usage: Pick<HostShareUsageLedger, 'preload' | 'reader' | 'transact' | 'withWriter' | 'openUsage'>;
  runHost(): ShareRunHost | null;
  captureWritable(): Check;
  access(lifecycle: ShareGuestGateView & Pick<HostShareGuestGate['lifecycle'], 'refresh'>): ProviderShareAccessPort;
  execution(): Omit<ShareExecutionScope, 'lifecycle' | 'access' | 'usage' | 'captureWritable'> | null;
  journal(): HostShareGuestJournalSources | null;
  reconcileLinked: ShareMemberEffects['reconcileLinked'];
  handover?: HostShareGuestHandover;
  clock?: { wall(): number; mono(): number };
  warn(message: string): void;
}

const isGuest = (peer: string) => parseProviderSharePeer(peer)?.role === 'guest';

function unavailable(): never {
  throw new Error('Share guest runtime is unavailable');
}

export function createHostShareGuestRuntime(sources: HostShareGuestRuntimeSources) {
  let gate: HostShareGuestGate | null = null;
  let closed = false;
  const pending = new Set<Promise<void>>();
  const leases = createShareDirectLeaseClock(sources.clock);
  const runHost = createShareRunHostEffects({ host: sources.runHost, current: () => !closed && sources.scope() !== null });
  const inner: ShareGuestGateView = {
    guestAccess: peer => gate?.lifecycle.guestAccess(peer) ?? { denied: 'host-not-running' },
    captureGuest: peer => (gate ?? unavailable()).lifecycle.captureGuest(peer),
    captureExecutionGuest: peer => (gate ?? unavailable()).lifecycle.captureExecutionGuest(peer),
    accessStamp: () => gate?.lifecycle.accessStamp() ?? null,
    loaded: () => gate?.lifecycle.loaded() ?? null,
    complete: () => gate?.lifecycle.complete() ?? null,
  };

  let journalEntry: { key: string; sources: HostShareGuestJournalSources; controller: AbortController;
    wired: ReturnType<typeof createHostShareDirectJournal> } | null = null;
  function journal() {
    const scope = sources.scope();
    const input = scope && !closed ? sources.journal() : null;
    if (journalEntry && (journalEntry.key !== scope?.key || journalEntry.sources !== input)) {
      journalEntry.controller.abort();
      journalEntry = null;
    }
    if (!scope || !input) return null;
    if (!journalEntry) {
      const controller = new AbortController();
      const transport: Transport = {
        ...input.transport,
        async renew(previous, guard) {
          const reply = await input.transport.renew(previous, guard);
          let expiresAt: number;
          try { expiresAt = leases.issue(previous as Route, reply); }
          catch (error) {
            reply.settleRegistration(false);
            throw error;
          }
          return {
            generation: reply.generation, expiresAt, settleRegistration: saved => reply.settleRegistration(saved),
            ...(reply.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
            ...(reply.delegationSource ? { delegationSource: reply.delegationSource } : {}),
          };
        },
      };
      const wired = createHostShareDirectJournal({
        ownerScope: scope.ownerScope, ownerDeviceId: scope.ownerDeviceId,
        access: outerAccess, lifecycle: admission.view, signal: controller.signal,
        captureOwner: () => input.captureOwner(), captureWritable: () => sources.captureWritable(),
        policyRevision: () => input.policyRevision(), executorAllowed: device => input.executorAllowed(device),
        targetAllowed: route => leases.alive(route as Route) && input.targetAllowed(route),
        standbyLimit: route => input.standbyLimit(route),
        withWriter: sources.usage.withWriter, openUsage: sources.usage.openUsage, transport,
      });
      journalEntry = { key: scope.key, sources: input, controller, wired };
    }
    return journalEntry.wired;
  }

  const admission = createShareGuestAdmission({
    gate: inner,
    open: () => !closed && !!gate?.open() && !sources.handover?.pending(),
    scope: () => {
      const key = closed ? null : sources.scope()?.key ?? null;
      return key === null || !sources.handover ? key : JSON.stringify([key, sources.handover.generation()]);
    },
    abortGuests: () => runHost.abortControllers(isGuest),
    warn: sources.warn,
    recover: {
      usage: () => sources.usage.preload(),
      async cleanup() {
        const scope = sources.scope() ?? unavailable();
        const bound = gate ?? unavailable();
        const mark = bound.readSequence();
        await bound.lifecycle.refresh('guest-recovery');
        if (bound.lifecycle.lastReadFinished() <= mark) await bound.lifecycle.refresh('guest-recovery');
        if (bound.lifecycle.lastReadFinished() <= mark) throw new Error('Share roster was not read again after recovery started');
        if (!inner.complete()) throw new Error('Share roster is not settled');
        if (sources.usage.reader().listPendingMemberCleanup(scope.ownerScope, scope.ownerDeviceId).length) {
          throw new Error('Share member cleanup is still pending');
        }
        const handover = sources.handover;
        if (handover?.pending()) {
          await handover.settle(() => { if (closed || sources.scope()?.key !== scope.key) unavailable(); });
          if (handover.pending()) throw new Error('Share handover roster is not settled');
        }
      },
      async journal() {
        const wired = journal() ?? unavailable();
        await wired.journal.reconcile();
        await wired.journal.reconcile();
      },
    },
  });
  const outerAccess = sources.access({ ...admission.view, refresh: reason => (gate ?? unavailable()).lifecycle.refresh(reason) });

  const usage: ShareExecutionScope['usage'] = {
    memberTokenSnapshot: (...args) => sources.usage.reader().memberTokenSnapshot(...args),
    record(shareId, memberId, sample) {
      const { epoch } = admission.state();
      const key = sources.scope()?.key;
      if (!key || !admission.admitting()) unavailable();
      const work = sources.usage.transact(async (store, tx) => {
        if (admission.state().epoch !== epoch || sources.scope()?.key !== key || !admission.admitting()) {
          throw new Error('Share guest usage arrived after its admission expired');
        }
        tx.check();
        store.record(shareId, memberId, sample);
        await store.flush();
      }).then(receipt => { receipt.reply(); }, () => sources.warn('share guest usage was not recorded'))
        .catch(() => sources.warn('share guest usage was recorded after its writer changed'))
        .finally(() => pending.delete(work));
      pending.add(work);
    },
  };

  let executionEntry: { key: string; input: object; scope: ShareExecutionScope } | null = null;
  const execution = createHostProviderShareExecution(() => {
    const key = closed ? null : sources.scope()?.key;
    const input = key ? sources.execution() : null;
    if (!key || !input) return (executionEntry = null);
    if (executionEntry?.key !== key || executionEntry.input !== input) {
      executionEntry = { key, input, scope: {
        ...input, lifecycle: admission.view, access: outerAccess, usage, captureWritable: () => sources.captureWritable(),
      } };
    }
    return executionEntry.scope;
  });

  const effects: ShareMemberEffects = {
    ...runHost,
    pruneReshares: (match, check) => execution.membership.pruneReshares(match, check),
    forgetDirect: (target, check, signal) => (journal() ?? unavailable()).membership.forgetDirect(target, check, signal),
    withWriter: sources.usage.withWriter,
    reconcileLinked: (owned, check) => sources.reconcileLinked(owned, check),
  };

  return {
    lifecycle: { effects, openUsage: sources.usage.openUsage },
    bind(next: HostShareGuestGate) {
      if (gate) throw new Error('Share guest gate is already bound');
      gate = next;
    },
    admission: { view: admission.view, access: outerAccess, recover: admission.recover, state: admission.state },
    guest: execution.guest,
    direct: {
      usage: ((controller, receipt) => (journal() ?? unavailable()).direct.usage(controller, receipt)) satisfies
        NonNullable<RemoteAgentHostDeps['directGuestExecution']>['usage'],
    },
    journal: (): DirectJournal | null => journal()?.journal ?? null,
    async settled() {
      while (pending.size) await Promise.all([...pending]);
    },
    close() {
      closed = true;
      admission.close();
      journalEntry?.controller.abort();
      journalEntry = null;
    },
  };
}

export type HostShareGuestRuntime = ReturnType<typeof createHostShareGuestRuntime>;
