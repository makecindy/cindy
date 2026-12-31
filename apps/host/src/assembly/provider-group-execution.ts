import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { createProviderGroupSend, type ProviderGroupExecutor } from '../agent/wave4/providerGroup/groupSendCore.js';
import type { GroupDeviceAccess, GroupDeviceLink, GroupRouteRow } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import type { Dispatch, ExecutionStorage, ProviderExecutionCore, ProviderExecutionSources } from '../agent/wave4/providerGroup/executionCore.js';
import type { ProviderGroupDispatchFastPolicy } from '../agent/wave4/providerGroup/commandCore.js';
import type { HostNativeHistoryRelocation } from '../agent/wave4/nativeHistoryRelocateCore.js';
import { createProviderGroupTaskCheck } from '../agent/send-preflight.js';
import {
  boundedProviderGroupSource, PROVIDER_GROUP_REAL_TIMERS, PROVIDER_GROUP_SOURCE_BOUNDS, type ProviderGroupBoundTimers,
} from '../agent/wave4/providerGroup/boundedSourceCore.js';
import { createProviderGroupRelocateSource, type ProviderGroupSessionSwitch } from '../agent/wave4/providerGroup/relocateSourceCore.js';
import { createHostProviderGroupDeviceDispatch } from './provider-group-device-dispatch.js';

export const HOST_PROVIDER_GROUP_EXECUTION_WIRING_NOTES = {
  role: '7a-1 执行侧休眠装配：分组存储建好时就有一份执行枢纽，发送路径、设备放行点、设备启动器和原生历史搬迁从这里取口。',
  runtime: '执行者只用属主运行时自带的那一份（D4 C 包 bundle.execution），枢纽自己不建 executionCore；current() 由属主装配在切换后接上，7a-1 生产上不接，恒为 null。',
  sources: 'executionSources 把账号分配（D3）、设备授权和 D8 的 reserveTarget 拼成 C 包的 ProviderExecutionSources，任一前置是 null 就返回 undefined，属主运行时就不建执行者。会话切换口是可选前置：有就给执行源一个 relocate，没有就不带这个键，执行核心不做换成员搬迁。',
  reserve: '本机绑定成员的精确保留额度读取（D4 C2 的 readBoundSubscriptionBelowReserve，与 D2 读口同形）由属主装配把 owner.pool 的同名方法原样传进来，枢纽不改写、不缓存、不另套上界：执行核心自己限时并在读完复核。没有 pool 时不传，执行侧按缓存的 reservePercent 判断。执行核心只在有 relocate 的续接里读它（moveAway 没有续接就返回），所以要等会话切换口注入后才会被调到。',
  bounded: '账号分配和目标预留都经 boundedSourceCore 套上界：超时、C 传来的检查在复核时失败，或枢纽被撤下时立即返回；放弃等待后才回来的账号租约和目标预留当场释放。relocate 经 relocateSourceCore 套上界并带 signal，放弃等待后这个会话在切换真正返回之前算在途，发送和再次搬迁都拒绝。',
  makerTurn: 'isMakerTurnRunning 只回答这个会话的 Maker 轮次是否在跑，由属主装配传入 Maker 会话自己的 isTurnRunning；输入队列的运行中、恢复中不算，否则入口会拒掉正在发送的这一轮，搬迁也不会发生。',
  dormant: '生产上由属主装配的显式执行门（executionGateCore，默认关）挡住：门关着时 executionSources 不被调用，bundle 没有执行核心，claim 恒为 null，发送、放行、恢复与搬迁都走原路径；账号分配、会话切换和设备授权已有生产供给，不再靠它们为 null 休眠。',
  member: 'groupDeviceMember 给输入接收门用：会话由执行者认领、行上设备是该会话所属分组里同一设备成员（绑定成员优先）、providerId 一致、分组未释放、没有 SSH 主机且未归档时放行接收，是否真正发到这台设备仍由执行核心在分派时判断。',
  relocate: '跨电脑原生历史搬迁（#23717）：没有执行者时 nativeHistoryRelocation 返回 undefined，切换处理器看到的口与没接时完全一样；有执行者时也只对属于分组的会话交给 Host 搬迁器，其余返回 null，切换流程退回交接摘要。',
  drain: 'drained 等枢纽经手的在途执行和在途搬迁收尾；属主关闭先撤下 current（同时 abort 在途搬迁）再等排空，之后才关属主运行时。在途搬迁有上界（relocateSourceCore 的 settle）：超过上界时 drained 仍等完在途执行，再把「搬迁没有返回」抛给调用方，不当成排空成功，也不提前返回。',
  fastPolicy: '派到同账号别的电脑前绑定快速策略（对应桌面 register.ts 在 assignBeforeStart 后调 bindGroupFastPolicy）：首轮、启动恢复重试、换设备或换分组时绑定；共享成员（share:<id>）和分组在别的电脑上（会话带 groupDeviceId）时绝不绑定。绑定抛错按未开始返回、不发送；没有绑定口时同样不发送，免得执行端快速模式悄悄失效。',
  share: '共享成员交接（shareHandoff）与共享授权（shareAccess）只通过外部注入接入：未注入、枢纽未附着或任一缺失时严格 fail-closed，共享成员绝不走普通设备分派（captureRemoteAgentAccess），也不绑定快速策略；枢纽撤回时联动中止在途交接并立刻关闭共享预约。',
  confirmed: '同设备续轮：本进程已确认过同一 bundle、会话、分组、设备和会话绑定的组合就跳过，没有额外往返；没确认过（首轮发送失败或 send 回 false、Host 重启后）就先补绑。允许快速时补绑失败不挡消息，下一轮再试；关闭快速时补绑失败按未开始返回。记录在 bundle 换了时整体清掉，组合不同就作废重绑，最多留 1024 条。Host 没有会话删除事件，删掉的会话不会再派发，它的记录只占上限内的一格。',
} as const;

export interface HostProviderGroupExecutionPrerequisites {
  acquireAccount(): ProviderExecutionSources['acquireAccount'] | null;
  deviceAuthorization(): ProviderExecutionSources['assertDeviceAuthorized'] | null;
  sessionSwitch?(): ProviderGroupSessionSwitch | null;
  shareHandoff?(): ProviderExecutionSources['shareHandoff'] | null;
  readonly recoveryLease?: ProviderExecutionSources['recoveryLease'];
  readonly accountSwitch?: ProviderExecutionSources['accountSwitch'];
}

export const HOST_PROVIDER_GROUP_DORMANT_PREREQUISITES: HostProviderGroupExecutionPrerequisites = {
  acquireAccount: () => null,
  deviceAuthorization: () => null,
  sessionSwitch: () => null,
  shareHandoff: () => null,
};

export interface HostProviderGroupExecutionSources {
  link(): GroupDeviceLink | null;
  shareAccess?(shareId: string): GroupDeviceAccess | null;
  held(): boolean;
  holdGeneration(): number;
  current(): Pick<ProviderExecutionCore, 'execute'> | null;
  fastPolicy?(): ProviderGroupDispatchFastPolicy | null;
  routeChanged?(sessionId: string, route: GroupRouteRow): void;
  readonly relocator?: HostNativeHistoryRelocation | null;
}

export const CONFIRMED_FAST_POLICY_BINDINGS = 1024;

export function createHostProviderGroupExecution(storage: ExecutionStorage, timers: ProviderGroupBoundTimers = PROVIDER_GROUP_REAL_TIMERS) {
  let sources: HostProviderGroupExecutionSources | null = null;
  let lifetime: AbortController | null = null;
  let attachmentGeneration = 0;
  const running = new Set<Promise<void>>();
  const relocation = createProviderGroupRelocateSource({ lifetime: () => lifetime?.signal, timers });
  const dispatch = createHostProviderGroupDeviceDispatch({
    link: () => sources?.link() ?? null,
    shareAccess: shareId => sources?.shareAccess?.(shareId) ?? null,
    held: () => !sources || sources.held(),
    holdGeneration: () => sources?.holdGeneration() ?? -1,
    storage,
    routeChanged: (sessionId, route) => sources?.routeChanged?.(sessionId, route),
  });
  const confirmedBindings = new Map<string, string>();
  let confirmedBy: ProviderGroupDispatchFastPolicy | null = null;
  function rememberConfirmed(sessionId: string, key: string): void {
    confirmedBindings.delete(sessionId);
    confirmedBindings.set(sessionId, key);
    while (confirmedBindings.size > CONFIRMED_FAST_POLICY_BINDINGS) {
      confirmedBindings.delete(confirmedBindings.keys().next().value!);
    }
  }
  function bindBeforeRemoteStart<T>(turn: Parameters<ProviderGroupExecutor['execute']>[0], run: Dispatch<T>): Dispatch<T> {
    const bind = sources?.fastPolicy?.() ?? null;
    return async (route, beforeSend) => {
      const deviceId = route.agentDeviceId;
      const binding = storage.bindings.readProviderGroupBinding(turn.sessionId);
      if (deviceId && !isProviderShareAgentDeviceId(deviceId) && !binding?.groupDeviceId) {
        const group = binding?.providerId ?? turn.row.providerId;
        if (bind !== confirmedBy) {
          confirmedBindings.clear();
          confirmedBy = bind;
        }
        const key = JSON.stringify([group, deviceId, binding?.providerId ?? null, binding?.memberKey ?? null]);
        if (turn.phase === 'continue' && turn.row.agentDeviceId === deviceId && confirmedBindings.get(turn.sessionId) === key) {
          return run(route, beforeSend);
        }
        confirmedBindings.delete(turn.sessionId);
        try {
          if (!bind) throw new Error('[UNSUPPORTED_CAPABILITY] Host cannot bind the fast policy yet');
          if (group && await bind({ group, deviceId, sessionId: turn.sessionId }, {
            signal: turn.signal,
            assertCurrent() { turn.signal.throwIfAborted(); turn.assertSessionCurrent(); turn.assertCallerCurrent(); },
          })) rememberConfirmed(turn.sessionId, key);
        } catch (error) {
          return { kind: 'not-started', error };
        }
      }
      return run(route, beforeSend);
    };
  }
  function executor(): ProviderGroupExecutor | null {
    const core = sources?.current() ?? null;
    if (!core) return null;
    return {
      execute(turn, run) {
        try { relocation.assertSettled(turn.sessionId); } catch (error) { return Promise.reject(error); }
        const pending = core.execute(turn, bindBeforeRemoteStart(turn, relocation.guardDispatch(turn.sessionId, run)));
        const settled = pending.then(() => {}, () => {});
        running.add(settled);
        void settled.finally(() => running.delete(settled));
        return pending;
      },
    };
  }
  const send = createProviderGroupSend({
    executor,
    isGroupSession: createProviderGroupTaskCheck({ hostProviderBindings: storage.bindings, hostProviderGroups: storage.groups }),
    async readRow(sessionId) {
      const db = getCurrentDbClientSnapshot();
      if (!db) throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
      return await readProviderGroupSessionRow(db.client.drizzle, sessionId)
        ?? (() => { throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable'); })();
    },
    runReserved: (sessionId, fn) => dispatch.runReserved(sessionId, fn),
  });
  function groupDeviceMember(sessionId: string, row: { providerId?: string | null; agentDeviceId?: string | null;
    remoteHostId?: string | null; status?: string | null }): boolean {
    if (!row.agentDeviceId || row.remoteHostId || row.status === 'archived' || !send.claim(sessionId, row)) return false;
    const binding = storage.bindings.readProviderGroupBinding(sessionId);
    const providerId = binding?.providerId ?? row.providerId;
    if (binding?.groupDeviceId || !providerId || storage.bindings.isProviderGroupReleased(sessionId, { providerId })) return false;
    const member = storage.groups.readProviderGroup(providerId)?.members.find(item => binding ? item.key === binding.memberKey
      : item.kind === 'device' && item.agentDeviceId === row.agentDeviceId);
    return member?.kind === 'device' && member.agentDeviceId === row.agentDeviceId && member.providerId === row.providerId;
  }
  const relocateNativeHistory: HostNativeHistoryRelocation['relocate'] = async input => {
    const relocator = sources?.relocator;
    if (!relocator || !sources?.current()) return null;
    const binding = storage.bindings.readProviderGroupBinding(input.sessionId);
    if (!send.claim(input.sessionId, { providerId: binding?.providerId ?? input.providerId })) return null;
    return relocator.relocate(input);
  };
  const nativeHistoryRelocation = () => (sources?.relocator && sources.current() ? relocateNativeHistory : undefined);
  return {
    send,
    groupDeviceMember,
    relocateNativeHistory,
    nativeHistoryRelocation,
    inputPorts: { providerGroupSend: send, admitsGroupDevice: dispatch.admitsDevice, groupDeviceMember },
    admitsDevice: dispatch.admitsDevice,
    guardStarter: dispatch.guardStarter,
    executionSources(prerequisites: HostProviderGroupExecutionPrerequisites,
      isMakerTurnRunning: ProviderExecutionSources['isMakerTurnRunning'],
      readBoundSubscriptionBelowReserve?: ProviderExecutionSources['readBoundSubscriptionBelowReserve']): ProviderExecutionSources | undefined {
      const acquire = prerequisites.acquireAccount();
      const assertDeviceAuthorized = prerequisites.deviceAuthorization();
      if (!acquire || !assertDeviceAuthorized) return undefined;
      const acquireAccount: ProviderExecutionSources['acquireAccount'] = (provider, model, keys, control, options, check) =>
        boundedProviderGroupSource({ name: 'Account allocation', ms: PROVIDER_GROUP_SOURCE_BOUNDS.acquireAccountMs, timers,
          lifetime: lifetime?.signal, check, release: account => account?.release() },
        () => acquire(provider, model, keys, control, options, check));
      const reserveTarget: ProviderExecutionSources['reserveTarget'] = (turn, route, check, confirmed) => {
        const settled = () => { relocation.assertSettled(turn.sessionId); check(); };
        return boundedProviderGroupSource({ name: 'Target reservation', ms: PROVIDER_GROUP_SOURCE_BOUNDS.reserveTargetMs, timers,
          lifetime: lifetime?.signal, check: settled, release: target => target?.release() },
        async () => {
          settled();
          const target = await dispatch.reserveTarget(turn, route, settled, confirmed);
          return target && relocation.guardTarget(turn.sessionId, target);
        });
      };
      const sessionSwitch = prerequisites.sessionSwitch?.() ?? null;
      const rawShareHandoff = prerequisites.shareHandoff?.() ?? null;
      const expectedLifetime = lifetime;
      const baseGeneration = attachmentGeneration;
      let latchedLifetime = expectedLifetime;
      const liveShareHandoff = () => {
        if (!rawShareHandoff || !sources || !lifetime || lifetime.signal.aborted) return null;
        if (expectedLifetime) {
          if (lifetime !== expectedLifetime) return null;
        } else if (latchedLifetime) {
          if (lifetime !== latchedLifetime) return null;
        } else {
          if (attachmentGeneration !== baseGeneration + 1) return null;
          latchedLifetime = lifetime;
        }
        if (typeof sources.shareAccess !== 'function' || prerequisites.shareHandoff?.() !== rawShareHandoff) return null;
        return { handoff: rawShareHandoff, own: lifetime };
      };
      const shareUnavailable = () => new Error('[PRECONDITION_FAILED] Provider group share handoff is unavailable');
      const shareHandoff: ProviderExecutionSources['shareHandoff'] | undefined = rawShareHandoff ? {
        unreachable: (config, context) => {
          const active = liveShareHandoff();
          if (!active) return new Set(config.members.filter(member => member.kind === 'share').map(member => member.key));
          return active.handoff.unreachable(config, context);
        },
        admit: (picked, context) => {
          const active = liveShareHandoff();
          if (!active) return { kind: 'refused', reason: 'unreachable' };
          return active.handoff.admit(picked, context);
        },
        handoff: (sessionId, admission, check, signal) => {
          const active = liveShareHandoff();
          if (!active) return Promise.reject(shareUnavailable());
          const combined = AbortSignal.any([signal, active.own.signal]);
          return active.handoff.handoff(sessionId, admission, () => {
            if (!liveShareHandoff()) throw shareUnavailable();
            combined.throwIfAborted();
            check();
          }, combined);
        },
        authorized: (sessionId, admission) => {
          const active = liveShareHandoff();
          if (!active) throw shareUnavailable();
          return active.handoff.authorized(sessionId, admission);
        },
        release: (sessionId, admission) => rawShareHandoff.release(sessionId, admission),
        leave: sessionId => rawShareHandoff.leave(sessionId),
      } : undefined;
      return { acquireAccount, assertDeviceAuthorized, reserveTarget, isMakerTurnRunning,
        ...(sessionSwitch ? { relocate: relocation.bind(sessionSwitch) } : {}),
        ...(shareHandoff ? { shareHandoff } : {}),
        ...(prerequisites.recoveryLease ? { recoveryLease: prerequisites.recoveryLease } : {}),
        ...(prerequisites.accountSwitch ? { accountSwitch: prerequisites.accountSwitch } : {}),
        ...(readBoundSubscriptionBelowReserve ? { readBoundSubscriptionBelowReserve } : {}) };
    },
    attach(next: HostProviderGroupExecutionSources): () => void {
      lifetime?.abort(new Error('[PRECONDITION_FAILED] Provider group execution was replaced'));
      const own = new AbortController();
      attachmentGeneration += 1;
      sources = next;
      lifetime = own;
      return () => {
        if (sources !== next) return;
        sources = null;
        lifetime = null;
        own.abort(new Error('[PRECONDITION_FAILED] Provider group execution was withdrawn'));
      };
    },
    async drained(): Promise<void> {
      let unsettled: { reason: unknown } | null = null;
      do {
        const [relocated] = await Promise.allSettled([relocation.drained(), Promise.all([...running])]);
        if (relocated.status === 'rejected') unsettled ??= { reason: relocated.reason };
      } while (running.size || relocation.waiting());
      if (unsettled) throw unsettled.reason;
    },
  };
}

export type HostProviderGroupExecution = ReturnType<typeof createHostProviderGroupExecution>;
