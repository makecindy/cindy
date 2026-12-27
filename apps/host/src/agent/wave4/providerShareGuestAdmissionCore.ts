import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProviderShareOwned } from '@cindy/device-link';
import type {
  OwnedShareGuestAccessCheck, ProviderShareGuestAccess,
} from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';

export const PROVIDER_SHARE_GUEST_ADMISSION_NOTES = {
  role: '来宾准入的第二道闸：只接重连闸门（PR 乙 providerShareReconnectGateCore）已经过闸的来宾视图，在它之上再要求本作用域的重启恢复已经成功。下游（执行、属主访问、直接执行日志的恢复与续租）只拿本视图，拿不到未过闸的生命周期。',
  generation: '准入代次在作用域换了、恢复重置或关闭时加一，并立即中止全部来宾执行。之前捕获的授权和访问戳都绑在旧代次上，代次一变就失效；重连闸门自己的代次（掉线即换）叠加在内层，任一层换代都作废旧授权。前提约束：本核心按作用域 key 变化检测换代，调用方提供的 scope() 在作用域每次重新建立时都必须换新 key（单调不复用），包括同一账号退出后再登录、数据库或用量实例重建、以及同作用域换手。',
  recovery: '恢复按作用域和准入代次单飞，依次是用量（B6 同一实例的预载与恢复落盘）、待清理项（生命周期按完整名单结清并清空待清理成员）、直接执行日志（按日志对账：已提交的保留、未提交的撤回，不重做已提交的授权）。每一步之后都复核作用域和代次；日志一步前后都要求过闸的完整名单，中继未连上或名单未结清时对账会空转，所以按失败处理而不是记为成功。任何一步失败都保持拒绝，下次再整套重来，不沿用半套结果。',
  scope: '直接执行日志和分配共用同一个日志作用域，所以日志也只拿本视图。恢复中的日志对账要读完整名单、给断点续上的路由重新取授权，只有这一轮恢复、在日志这一步进行期间、由这一步自己发起的异步链可以穿过本闸（按每轮恢复的令牌识别，重连闸门照常生效）；外部同时发起的新准入、恢复结束后或下一轮恢复里迟到的回调都被拒绝。',
} as const;

export type ShareGuestGrant = { access: ProviderShareGuestAccess; assertCurrent(): void };

export interface ShareGuestGateView {
  guestAccess(peer: string): OwnedShareGuestAccessCheck;
  captureGuest(peer: string): ShareGuestGrant;
  captureExecutionGuest(peer: string): ShareGuestGrant;
  accessStamp(): string | null;
  loaded(): readonly ProviderShareOwned[] | null;
  complete(): readonly ProviderShareOwned[] | null;
}

export interface ShareGuestRecoverySteps {
  usage(): Promise<void>;
  cleanup(): Promise<void>;
  journal(): Promise<void>;
}

export interface ShareGuestAdmissionSources {
  gate: ShareGuestGateView;
  open(): boolean;
  scope(): string | null;
  recover: ShareGuestRecoverySteps;
  abortGuests(): Promise<void>;
  warn(message: string): void;
}

export type ShareGuestAdmissionPhase = 'idle' | 'recovering' | 'ready' | 'failed' | 'closed';

function refused(message: string): never {
  throw new Error(message);
}

export function createShareGuestAdmission(sources: ShareGuestAdmissionSources) {
  const { gate } = sources;
  let epoch = 0;
  let observed: string | null = null;
  let recovered: string | null = null;
  let failed: string | null = null;
  let closed = false;
  type Run = { key: string; epoch: number; journal: boolean; work?: Promise<void> };
  let running: Run | null = null;
  const recovering = new AsyncLocalStorage<Run>();

  function reset() {
    epoch++;
    recovered = null;
    void sources.abortGuests().catch(() => sources.warn('share guest abort after admission reset failed'));
  }

  function sync() {
    const key = sources.scope();
    if (key !== observed) {
      observed = key;
      failed = null;
      reset();
    }
    return key;
  }

  function admitting() {
    const key = sync();
    return !closed && key !== null && sources.open() &&
      (recovered === key || (!!running?.journal && running.key === key && running.epoch === epoch && recovering.getStore() === running));
  }

  function pin(grant: ShareGuestGrant, at: number, message: string): ShareGuestGrant {
    return {
      access: grant.access,
      assertCurrent() {
        if (epoch !== at || !admitting()) refused(message);
        grant.assertCurrent();
      },
    };
  }

  const view: ShareGuestGateView = {
    guestAccess: peer => (admitting() ? gate.guestAccess(peer) : { denied: 'host-not-running' }),
    captureGuest(peer) {
      const at = epoch;
      if (!admitting() || at !== epoch) refused('Share guest unavailable');
      return pin(gate.captureGuest(peer), at, 'Share guest authorization expired');
    },
    captureExecutionGuest(peer) {
      const at = epoch;
      if (!admitting() || at !== epoch) refused('Share member unavailable');
      return pin(gate.captureExecutionGuest(peer), at, 'Share execution authorization expired');
    },
    accessStamp() {
      if (!admitting()) return null;
      const inner = gate.accessStamp();
      return inner === null ? null : `${epoch}:${inner}`;
    },
    loaded: () => (admitting() ? gate.loaded() : null),
    complete: () => (admitting() ? gate.complete() : null),
  };

  async function steps(run: Run) {
    const current = () => {
      if (closed || sync() !== run.key || epoch !== run.epoch) refused('Share guest recovery scope changed');
    };
    const settled = () => {
      current();
      if (!view.complete()) refused('Share journal recovery needs an open, settled roster');
    };
    current();
    await sources.recover.usage();
    current();
    await sources.recover.cleanup();
    current();
    run.journal = true;
    try {
      await recovering.run(run, async () => {
        settled();
        await sources.recover.journal();
        settled();
      });
    } finally {
      run.journal = false;
    }
    current();
    recovered = run.key;
    failed = null;
  }

  function recover(): Promise<void> {
    const key = sync();
    if (closed) return Promise.reject(new Error('Share guest admission closed'));
    if (key === null) return Promise.reject(new Error('Share guest recovery has no scope'));
    if (recovered === key) return Promise.resolve();
    if (running?.key === key && running.epoch === epoch && running.work) return running.work;
    const run: Run = { key, epoch, journal: false };
    running = run;
    const work = steps(run).catch(error => {
      if (sync() === key) failed = key;
      throw error;
    }).finally(() => {
      if (running === run) running = null;
    });
    run.work = work;
    return work;
  }

  return {
    view,
    recover,
    admitting,
    state(): { phase: ShareGuestAdmissionPhase; epoch: number } {
      const key = sync();
      const phase: ShareGuestAdmissionPhase = closed ? 'closed'
        : key !== null && recovered === key ? 'ready'
          : running?.key === key && running.epoch === epoch ? 'recovering'
            : failed !== null && failed === key ? 'failed' : 'idle';
      return { phase, epoch };
    },
    close() {
      if (closed) return;
      closed = true;
      reset();
    },
  };
}

export type ShareGuestAdmission = ReturnType<typeof createShareGuestAdmission>;
