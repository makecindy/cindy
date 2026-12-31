import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupSessionSwitch } from './relocateSourceCore.js';

export const PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES = {
  role: '执行前置口 sessionSwitch 的供给：把 runtime-selection 的 providerGroupSessionSwitch 交给分组执行枢纽，钉在当时的 Maker 运行时上。切换本身、switchOfferAdmission、signal、提交 fence 和在途守卫都沿用 relocateSourceCore，这里只多一道运行时复核。',
  ready: 'Maker 运行时没就绪时不给切换口：bundle 不带 relocate，moves 为 false，和没接时一样，不会在切换中途才因为运行时不在而失败、白白用掉一次换成员。运行时与分组 inputs 的 owner().agentGraph 是同一个来源，它本身就在 bundle 身份里：就绪或换成新的运行时后，下一次 owner.current() 才按新身份惰性重开 bundle（旧 bundle 还在关闭时那一次返回 null，是 hostOwnerCore 的既有行为），重开时 openExecution 再读这里，不另加刷新。',
  pinned: '给出的切换口钉在当时的运行时上：每一步复核（执行核心的 check、switchOfferAdmission、beforeMutation 和提交事务里的 fence）都先查运行时还是不是同一个、供给有没有关闭（换了就在这一步 abort 在途切换的 signal），再过执行侧的 check，任一不过就拒绝，旧口不会对新运行时关会话、写会话行。两边都不过时报执行侧自己的原因（超时、枢纽撤回、换属主），只有执行侧仍然有效时才报运行时换代或供给关闭。运行时先变成 null 再回来也算换代，之前给出的口一律作废。',
  signal: '交给切换的 signal 是执行侧给的 signal 再并上这份运行时的 signal：供给关闭或发现运行时换了时 abort，在途切换的下一步就停；已经提交的不回滚，交给在途守卫和下一轮重读会话行。',
  once: '每次调用只把请求交给切换一次，被拒或失败都不重试；同一会话的在途与重入由 relocateSourceCore 的 settling 拒绝，这里不另记。',
  stale: 'Task relocation belongs to an earlier agent runtime',
  closed: 'Task relocation supply closed',
} as const;

export interface ProviderGroupSessionSwitchSupplyPorts {
  runtime(): object | null;
  sessionSwitch(): ProviderGroupSessionSwitch | null;
}

interface Epoch {
  readonly runtime: object;
  readonly controller: AbortController;
}

function refusal(message: string): unknown {
  try {
    throwIpcError('PRECONDITION_FAILED', message);
  } catch (error) {
    return error;
  }
}

export function createProviderGroupSessionSwitchSupply(ports: ProviderGroupSessionSwitchSupplyPorts) {
  let epoch: Epoch | null = null;
  let closed = false;

  function retire(reason: unknown): void {
    const previous = epoch;
    epoch = null;
    previous?.controller.abort(reason);
  }

  function current(): Epoch | null {
    if (closed) return null;
    const runtime = ports.runtime();
    if (epoch && epoch.runtime !== runtime) retire(refusal(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.stale));
    if (!runtime) return null;
    return epoch ??= { runtime, controller: new AbortController() };
  }

  function assertPinned(pinned: Epoch): void {
    if (closed) throwIpcError('PRECONDITION_FAILED', PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.closed);
    if (current() !== pinned) throwIpcError('PRECONDITION_FAILED', PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.stale);
  }

  return {
    sessionSwitch(): ProviderGroupSessionSwitch | null {
      const pinned = current();
      const inner = pinned ? ports.sessionSwitch() : null;
      if (!inner || !pinned) return null;
      return async (sessionId, route, control) => {
        const assertCurrent = () => {
          let refused: { error: unknown } | null = null;
          try { assertPinned(pinned); } catch (error) { refused = { error }; }
          control.assertCurrent();
          if (refused) throw refused.error;
        };
        assertCurrent();
        await inner(sessionId, route, { signal: AbortSignal.any([control.signal, pinned.controller.signal]), assertCurrent });
      };
    },
    close(): void {
      if (closed) return;
      closed = true;
      retire(refusal(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.closed));
    },
  };
}

export type ProviderGroupSessionSwitchSupply = ReturnType<typeof createProviderGroupSessionSwitchSupply>;
