import { createLogger } from '../../../desktop/src/main/logger.js';
import type { DirectGuest } from '../agent/wave4/providerShareDirectAllocationCore.js';
import type { DirectJournal } from '../agent/wave4/providerShareDirectJournalCore.js';
import { createShareDirectSources, type ShareDirectSourcePorts } from '../agent/wave4/providerShareDirectSourcesCore.js';
import type { DirectSwitchPorts } from '../agent/wave4/providerShareDirectSwitchCore.js';
import { createHostShareDirectAllocation } from './provider-share-direct-allocation.js';
import { createHostShareDirectExecution } from './provider-share-direct-execution.js';
import type { HostShareGuestRuntime } from './provider-share-guest-runtime.js';

const log = createLogger('provider-share:direct-guest');
const SWEEP_MS = 60_000;

export const HOST_SHARE_DIRECT_GUEST_NOTES = {
  dormant: '休眠装配：没有生产模块加载，不注册通道、不进 main.ts。7b 把 sources 填进来宾运行时的 journal()，把 direct 传给 createRemoteAgentHost，把委托会话和分组调度接到对应端口。',
  journal: '分配和切换只用来宾运行时当前那一份日志。属主、账号或写入者换代后日志会换新，这里跟着重建，旧的负载、待发切换和预留全部作废。',
  idle: '来宾运行时还没就绪或已经关闭时，所有操作按不可用拒绝；只问会话是否放行的两个入口回答否。委托会话单独判断：它没接上时只拒绝替别的电脑执行的操作，来宾在本机开对话不受影响。',
  sweep: '每分钟对一次账，分组、设置或模型权限变化后由调用方再调 refresh。并发的请求合并，失败只记一次日志并留到下一轮，不把失败当成已清理。',
} as const;

export interface HostShareDirectGuestDeps extends ShareDirectSourcePorts {
  guests(): Pick<HostShareGuestRuntime, 'journal' | 'direct'> | null;
  delegationSession(): DirectSwitchPorts['delegation'] | null;
  retryUsage(): void;
  readonly limits?: Parameters<typeof createHostShareDirectAllocation>[2];
  readonly timers?: { every(ms: number, run: () => void): () => void };
}

type Assembled = {
  journal: DirectJournal;
  allocation: ReturnType<typeof createHostShareDirectAllocation>;
  direct: DirectGuest;
};

function unavailable(): never {
  throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] Shared execution is not ready'), { code: 'REMOTE_AGENT_UNAVAILABLE' });
}

const everyUnref = (ms: number, run: () => void) => {
  const timer = setInterval(run, ms);
  timer.unref();
  return () => clearInterval(timer);
};

export function createHostShareDirectGuest(deps: HostShareDirectGuestDeps) {
  const sources = createShareDirectSources(deps);
  let assembled: Assembled | null = null;
  let closed = false;
  let sweeping: Promise<void> | null = null;
  let again = false;

  const session = () => (closed ? null : deps.delegationSession());
  const delegated = () => session() ?? unavailable();
  const delegation: DirectSwitchPorts['delegation'] = {
    sessionAllowed: (...args) => session()?.sessionAllowed(...args) === true,
    sessionDelegated: (...args) => session()?.sessionDelegated(...args) === true,
    prepareDelegatedOpen: async (...args) => delegated().prepareDelegatedOpen(...args),
    acceptDelegated: async (...args) => delegated().acceptDelegated(...args),
    beginDelegatedTurn: async (...args) => delegated().beginDelegatedTurn(...args),
    admitStandby: async (...args) => delegated().admitStandby(...args),
    releaseStandby: (...args) => delegated().releaseStandby(...args),
    delegate: async (...args) => delegated().delegate(...args),
    forget: (...args) => delegated().forget(...args),
  };

  function drop() {
    assembled?.allocation.state.stop();
    assembled = null;
  }

  function live(): Assembled | null {
    const guests = closed ? null : deps.guests();
    const journal = guests?.journal() ?? null;
    if (assembled && assembled.journal !== journal) drop();
    if (!guests || !journal) return null;
    if (!assembled) {
      const allocation = createHostShareDirectAllocation(journal, sources.allocation, deps.limits);
      const direct = createHostShareDirectExecution(allocation, { journal, direct: guests.direct }, { ...sources.switching, delegation });
      assembled = { journal, allocation, direct };
    }
    return assembled;
  }

  const current = () => (live() ?? unavailable()).direct;
  const allowed = (ask: (direct: DirectGuest) => boolean) => {
    try {
      const entry = live();
      return !!entry && ask(entry.direct);
    } catch {
      return false;
    }
  };

  async function sweep() {
    deps.retryUsage();
    const entry = live();
    if (!entry) return;
    try { await entry.journal.reconcile(); }
    finally {
      if (assembled === entry) {
        entry.allocation.state.prune();
        await entry.allocation.retryRetired();
      }
    }
  }

  function refresh(): Promise<void> {
    if (closed) return Promise.resolve();
    if (sweeping) {
      again = true;
      return sweeping;
    }
    const work = (async () => {
      do {
        again = false;
        try { await sweep(); }
        catch (error) { log.warn('shared execution cleanup will be retried', { error: error instanceof Error ? error.name : 'unknown' }); }
      } while (again && !closed);
    })().finally(() => { sweeping = null; });
    sweeping = work;
    return work;
  }

  const direct = {
    ownerScope: () => current().ownerScope(),
    locate: async (...args) => current().locate!(...args),
    allocate: async (...args) => current().allocate(...args),
    acceptRelay: async (...args) => current().acceptRelay!(...args),
    status: (...args) => current().status(...args),
    release: async (...args) => current().release(...args),
    switch: async (...args) => current().switch(...args),
    switched: async (...args) => current().switched!(...args),
    usage: async (...args) => current().usage(...args),
    prepareDelegatedOpen: async (...args) => current().prepareDelegatedOpen!(...args),
    acceptDelegated: async (...args) => current().acceptDelegated!(...args),
    beginDelegatedTurn: async (...args) => current().beginDelegatedTurn!(...args),
    admitStandby: async (...args) => current().admitStandby!(...args),
    releaseStandby: (...args) => current().releaseStandby!(...args),
    delegate: async (...args) => current().delegate(...args),
    forget: (...args) => current().forget(...args),
    sessionAllowed: (...args) => allowed(entry => entry.sessionAllowed(...args)),
    sessionDelegated: (...args) => allowed(entry => entry.sessionDelegated(...args)),
  } satisfies DirectGuest;

  const stopTimer = (deps.timers?.every ?? everyUnref)(SWEEP_MS, () => { void refresh(); });

  return {
    direct,
    sources: sources.journal,
    refresh,
    async close() {
      if (closed) return;
      closed = true;
      stopTimer();
      drop();
      await sweeping;
    },
  };
}

export type HostShareDirectGuest = ReturnType<typeof createHostShareDirectGuest>;
