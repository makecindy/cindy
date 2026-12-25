import type { performSessionAgentSwitch } from '../../../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { boundedProviderGroupSource, PROVIDER_GROUP_REAL_TIMERS, type ProviderGroupBoundTimers } from './boundedSourceCore.js';
import type { Dispatch, ExecutionTarget } from './executionCore.js';
import type { ProviderGroupRelocation } from './rebalanceMoveCore.js';

export const PROVIDER_GROUP_RELOCATE_SOURCE_NOTES = {
  role: '执行核心换成员时调的 relocate：把会话改路由到目标成员（Host 的 performSessionAgentSwitch，带 providerGroupRelocation、applyNow、skipBootstrap，与桌面发送前换成员同一组参数），套上界，并在每一步复核执行核心给的 check。',
  lock: '执行核心在发送路径里调 relocate，已经持有这个会话的发送锁，所以这里直接切换，不再经 switchAgent 取锁，否则会自己等自己。',
  bounded: '超时、check 在复核时失败或枢纽撤下时，立即放弃等待并 abort 交给切换的 signal；切换在每一步之间看 signal 与 check。原子提交之后的步骤不再回滚，所以放弃等待不等于没搬。',
  settling: '放弃等待后，切换真正返回之前，这个会话算在途：同一会话的发送和再次搬迁都直接拒绝，结清后下一轮由执行核心重读会话行，按行上的成员对齐绑定。',
  sameTurn: '执行核心把 relocate 失败当成没搬（moveToMember 回 moved:false），同一轮会接着落路由和派发。所以拒绝不只在入口：guardTarget 让预留目标在复核、落路由前后都看在途，guardDispatch 在派发开头按未开始返回、在发送前一刻抛错，在途期间这一轮既不写路由也不发出。',
  drain: '在途切换计入枢纽 drained()：属主关闭、换代和 hold 先撤下枢纽来源（abort），再等这些切换真正结束。',
  settle: '等待有上界：切换里不看 signal 的步骤（关会话、读会话行、提交事务）卡住时，drained() 等满上界就报错，不当成排空成功。还没放弃等待的切换在这时一起 abort，调用方的等待随之结束。',
  stuck: '超过上界的切换仍算在途：同一会话的发送和搬迁继续拒绝，直到切换真正返回；当时在等它的 drained() 都报错，之后才开始的 drained() 不再等它，免得一个卡死的切换拖住以后每一次换代。它已被 abort，写入由 fence 拒绝。',
  fence: '切换的提交事务带上同一份复核（signal 与 check），在真正写入前一刻执行：放弃等待、属主失权、hold 或撤下之后才轮到的写入一律拒绝，不会迟到落盘；已经提交的那一刻无法撤回，交给在途守卫和下一轮重读会话行；所以提交之后的送达不再看 signal，已落盘的搬迁照常广播并返回，不在提交后抛错。',
  dormant: '没有会话切换口时不提供 relocate，执行核心不做换成员搬迁，和接线前一样。',
  notApplied: 'Provider group relocation did not apply the route',
  busy: 'Provider group relocation for this task is still settling',
  unsettled: 'Provider group relocation did not return after it was given up',
} as const;

export const PROVIDER_GROUP_RELOCATE_BOUND_MS = 120_000;
export const PROVIDER_GROUP_RELOCATE_SETTLE_MS = 30_000;

export interface ProviderGroupSessionSwitchControl {
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export type ProviderGroupSessionSwitch = (sessionId: string, route: ProviderGroupRelocation,
  control: ProviderGroupSessionSwitchControl) => Promise<void>;

export type ProviderGroupRelocate = (sessionId: string, route: ProviderGroupRelocation, check: () => void) => Promise<void>;

type SwitchParams = Parameters<typeof performSessionAgentSwitch>[1];

export function providerGroupSessionSwitch(perform: (params: SwitchParams) => Promise<{ switched: boolean }>): ProviderGroupSessionSwitch {
  return async (sessionId, route, { signal, assertCurrent }) => {
    assertCurrent();
    const result = await perform({
      sessionId,
      targetAgentKind: route.agentKind,
      model: route.model,
      providerId: route.providerId,
      agentDeviceId: route.agentDeviceId,
      applyNow: true,
      providerGroupRelocation: true,
      skipBootstrap: true,
      signal,
      routeChangeAttribution: { by: 'provider-group', reason: 'unavailable' },
      switchOfferAdmission: { assertCurrent, assertDeliveryCurrent: () => {} },
      assertSelectionCurrent: assertCurrent,
      beforeMutation: async () => { assertCurrent(); },
    });
    if (!result.switched) throw new Error(PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.notApplied);
    assertCurrent();
  };
}

export interface ProviderGroupRelocateSourceOptions {
  lifetime(): AbortSignal | null | undefined;
  readonly timers?: ProviderGroupBoundTimers;
  readonly ms?: number;
  readonly settleMs?: number;
}

interface Settling {
  readonly settled: Promise<void>;
  readonly own: AbortController;
  reported: boolean;
}

export function createProviderGroupRelocateSource(options: ProviderGroupRelocateSourceOptions) {
  const settling = new Map<string, Settling>();
  const timers = options.timers ?? PROVIDER_GROUP_REAL_TIMERS;
  const ms = options.ms ?? PROVIDER_GROUP_RELOCATE_BOUND_MS;
  const settleMs = options.settleMs ?? PROVIDER_GROUP_RELOCATE_SETTLE_MS;
  const waiting = () => [...settling.values()].filter(entry => !entry.reported);

  function assertSettled(sessionId: string): void {
    if (settling.has(sessionId)) throwIpcError('PROVIDER_ROUTE_UNAVAILABLE', PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.busy);
  }

  function bind(switchSession: ProviderGroupSessionSwitch): ProviderGroupRelocate {
    return async (sessionId, route, check) => {
      assertSettled(sessionId);
      const lifetime = options.lifetime() ?? null;
      const own = new AbortController();
      const signal = lifetime ? AbortSignal.any([own.signal, lifetime]) : own.signal;
      const assertCurrent = () => {
        signal.throwIfAborted();
        check();
      };
      let entry: Settling | null = null;
      let done = false;
      const forget = () => {
        if (entry && settling.get(sessionId) === entry) settling.delete(sessionId);
      };
      try {
        await boundedProviderGroupSource({ name: 'Task relocation', ms, timers, lifetime: signal, check }, () => {
          const work = Promise.resolve().then(() => switchSession(sessionId, route, { signal, assertCurrent }));
          entry = { settled: work.then(() => { done = true; }, () => { done = true; }).finally(forget), own, reported: false };
          settling.set(sessionId, entry);
          return work;
        });
        forget();
      } catch (error) {
        if (done) forget();
        else own.abort(error);
        throw error;
      }
    };
  }

  function guardTarget(sessionId: string, target: ExecutionTarget): ExecutionTarget {
    return {
      assertCurrent() { assertSettled(sessionId); target.assertCurrent(); },
      async persistRoute(check) {
        assertSettled(sessionId);
        await target.persistRoute(() => { assertSettled(sessionId); check(); });
        assertSettled(sessionId);
      },
      release: () => target.release(),
    };
  }

  function guardDispatch<T>(sessionId: string, run: Dispatch<T>): Dispatch<T> {
    return async (route, beforeSend) => {
      try { assertSettled(sessionId); } catch (error) { return { kind: 'not-started', error }; }
      return run(route, () => { assertSettled(sessionId); beforeSend(); });
    };
  }

  return {
    bind,
    assertSettled,
    guardTarget,
    guardDispatch,
    settling: (sessionId: string) => settling.has(sessionId),
    busy: () => settling.size > 0,
    waiting: () => waiting().length > 0,
    async drained(): Promise<void> {
      if (!waiting().length) return;
      const watched = new Set<Settling>();
      let expire = () => {};
      const expired = new Promise<true>(resolve => { expire = () => resolve(true); });
      const timer = timers.set(() => expire(), settleMs);
      try {
        for (let pending = waiting(); pending.length; pending = waiting()) {
          for (const entry of pending) watched.add(entry);
          if (await Promise.race([Promise.all(pending.map(entry => entry.settled)).then(() => false), expired])) {
            for (const entry of waiting()) watched.add(entry);
            break;
          }
        }
      } finally {
        timers.clear(timer);
      }
      const unreturned = new Set(settling.values());
      const stuck = [...watched].filter(entry => unreturned.has(entry));
      if (!stuck.length) return;
      let reason: unknown;
      try { throwIpcError('PRECONDITION_FAILED', PROVIDER_GROUP_RELOCATE_SOURCE_NOTES.unsettled); } catch (error) { reason = error; }
      for (const entry of stuck) {
        entry.reported = true;
        entry.own.abort(reason);
      }
      throw reason;
    },
  };
}

export type ProviderGroupRelocateSource = ReturnType<typeof createProviderGroupRelocateSource>;
