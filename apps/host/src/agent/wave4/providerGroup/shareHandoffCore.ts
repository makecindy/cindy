import { isScopedPeer, REMOTE_AGENT_KINDS, type RemoteAgentKind } from '@cindy/device-link';
import type { ProviderGroupPickResult } from '../../../../../desktop/src/main/provider-group/router.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import { providerShareIdOfAgentDeviceId } from '../../../../../desktop/src/shared/providerShare.js';
import { PROVIDER_SHARE_TASK_EXECUTOR_LIMITS } from '../providerShareTaskExecutorCore.js';

const CONTINUE_MIN_LEFT_MS = PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.renewIdleCheckMs * 2;

export const PROVIDER_GROUP_SHARE_HANDOFF_NOTES = {
  role: '分组自有任务（本机任务、同账号设备远控的 Host 任务）把路由器选中的共享电脑接成合法交接，对照桌面 service.ts 的 localSource.pick 加 switchAgentLocation(share:<id>)。休眠，无生产导入者。executionCore 的首轮、首轮换员和已在共享电脑上的续接经 admit 与 handoff 交接；带历史的任务换员（continuityCore）和配额再平衡（rebalanceMoveCore）仍不搬进共享电脑。',
  select: 'unreachable(config, { sessionId, agentKind, model }) 列出眼下交不出去的共享成员（引擎或模型无效、没有 executor、routable 没有证明会话路由可用、executor 连不上、分享访问取不到），调用方并进 router.pick 的 exclude：混合分组改选能跑的成员，纯共享分组得到 unavailable，不会选中后再整轮拒绝。',
  admit: '只认路由器给的共享成员。配额再平衡、已排除、目录续期过期、来宾或共享任务控制端（controller 必填，null 才是本机自己的任务，空串按来宾拒）、不是 share:<id>、没有或连不上 executor、取不到分享访问，一律拒绝；不当同账号设备，不进设备连接表。准入只发给这一个会话、只能用一次，不是 admit 发出的一律不认。',
  task: 'admit 的 agentKind、model 必须是这次 router.pick 用的同一组，准入时冻结进 admission，handoff 原样交给 executor，调用方交接时不另传。Host 会话表把 claude-code 存成 cc，先换回 claude-code 再比；引擎不是 RemoteAgentKind 或模型为空，准入按 invalid 拒绝，unreachable 也在选择前把共享成员排除，混合分组改选能跑的成员。交接前后和 executor 每次写之前都用 readTask 重读会话，引擎或模型变了旧准入就不能再用。原生会话 id 也在准入时从会话行冻结并交给 executor：有值时 executor 先问属主历史在哪台再申请；从准入到拿到授权之间它出现或变化就作废。拿到授权之后新会话会正常得到自己的 id，由 routable 按授权判断。',
  access: '授权复用 HostShareDirectory.captureShareGuestAccess（账号、hold 代次、分享 active、memberId 与主机、accessEpoch、拒绝计数、撤销证据）。交接前后和 executor 每次写之前都复核，executor 换了也拒绝。',
  proof: '拿到租约不等于交接成功：executor.handoff 返回后必须读到同一分享、同一会话、同一成员、阶段为 granted 且仍有效的 authorization，否则撤回并拒绝；执行层在分派前用 authorized 再核一次。routable(target, sessionId, executorDeviceId) 由接线方证明这条会话的真实路由与历史已就绪：选择前 executorDeviceId 为 null，拿到授权后传属主实际分到的电脑，历史不在那台上就撤回并拒绝。缺省按不可达处理。',
  reshare: '来宾经属主分组转到共享成员属于转分享，只走分组转发核心的 reshareAllows 与 reshareKey，这里一律拒绝。',
  handoff: '同一会话同一时间只交一次，executor 只调一次、不重试；上一轮的租约仍有效、剩余时间够续租接上、成员与引擎模型都没变时直接沿用（返回 false），不重新申请，免得关掉还开着的对话；换到别的电脑由 leave 释放旧租约。执行侧检查与分享访问合成一个 check 交给 executor，任何一项变了都不写。executor 开始后任何失败（executor 自己抛错，或写完后复核不过）都先调 executor.release 撤回这次授权再报错，对照桌面 authorizeSharedTaskExecutor 失败时的 releaseSharedTaskAuthorization；撤回期间会话仍算在交接中。',
  ports: 'executor 用分享出站装配暴露的同一个实例，由分组共享交接装配接入；release 须幂等、尽力而为，失败时靠属主侧租约到期兜底；调用时同步结束当时那份租约，之后的新租约不受影响，所以 leave 不用等它：晚到属主的撤回带的是旧租约的代次，属主见代次不是最新的就忽略。区域由 executor 判断，这里不分同区跨区。captureAccess 接 Host 已有的共享目录。',
} as const;

export interface ProviderGroupShareAccess {
  assertCurrent(): void;
}

export interface ProviderGroupShareTarget {
  readonly memberKey: string;
  readonly providerId: string;
  readonly agentDeviceId: string;
  readonly shareId: string;
}

export interface ProviderGroupShareTask {
  readonly agentKind: RemoteAgentKind;
  readonly model: string;
  readonly nativeSessionId?: string | null;
}

export interface ProviderGroupShareTaskRead {
  readonly agentKind: string;
  readonly model: string | null | undefined;
  readonly sdkSessionId?: string | null;
}

export interface ProviderGroupShareGrant {
  readonly shareId: string;
  readonly sessionId: string;
  readonly memberKey: string;
  readonly executorDeviceId: string;
  readonly phase: string;
  readonly expiresAt: number;
  readonly nativeSessionId?: string | null;
  assertCurrent(): void;
}

export interface ProviderGroupShareExecutor {
  reachable(target: ProviderGroupShareTarget): boolean;
  authorization(sessionId: string, memberKey: string): ProviderGroupShareGrant | null;
  handoff(sessionId: string, target: ProviderGroupShareTarget, check: () => void, signal: AbortSignal, task: ProviderGroupShareTask): Promise<void>;
  release(sessionId: string, target: ProviderGroupShareTarget): Promise<void>;
}

export interface ProviderGroupShareHandoffPorts {
  captureAccess(shareId: string): ProviderGroupShareAccess;
  executor(): ProviderGroupShareExecutor | null;
  readTask(sessionId: string): ProviderGroupShareTaskRead | null;
  routable?(target: ProviderGroupShareTarget, sessionId: string, executorDeviceId: string | null): boolean;
  now?(): number;
}

export type ProviderGroupShareRefusal = 'rebalance' | 'excluded' | 'stale' | 'guest' | 'invalid' | 'unreachable' | 'access';

export type ProviderGroupShareAdmission =
  | { readonly kind: 'own' }
  | {
    readonly kind: 'share'; readonly target: ProviderGroupShareTarget; readonly access: ProviderGroupShareAccess;
    readonly executor: ProviderGroupShareExecutor; readonly task: ProviderGroupShareTask;
  }
  | { readonly kind: 'refused'; readonly reason: ProviderGroupShareRefusal };

export interface ProviderGroupShareAdmitContext extends ProviderGroupShareTaskRead {
  readonly sessionId: string;
  readonly exclude: ReadonlySet<string>;
  readonly quotaRebalance?: boolean;
  readonly controller: string | null;
}

type Picked = Extract<ProviderGroupPickResult, { kind: 'member' }>;
type Shared = Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
type Usable = Omit<Shared, 'kind'>;

const OWN = Object.freeze({ kind: 'own' as const });
const refuse = (reason: ProviderGroupShareRefusal) => Object.freeze({ kind: 'refused' as const, reason });

export function nativeSessionIdOf(stored: string | null): string | null {
  return stored && stored !== '<pending>' && stored !== '<failed>' ? stored : null;
}

function taskOf(read: ProviderGroupShareTaskRead | null): ProviderGroupShareTask | null {
  const stored = read?.agentKind === 'cc' ? 'claude-code' : read?.agentKind;
  const agentKind = REMOTE_AGENT_KINDS.find(kind => kind === stored);
  if (!agentKind || typeof read?.model !== 'string' || !read.model.trim()) return null;
  return Object.freeze({ agentKind, model: read.model, ...(read.sdkSessionId === undefined ? {} : { nativeSessionId: nativeSessionIdOf(read.sdkSessionId) }) });
}

function targetOf(member: ProviderGroupMember): ProviderGroupShareTarget | null {
  const shareId = member.kind === 'share' ? providerShareIdOfAgentDeviceId(member.agentDeviceId) : null;
  if (!shareId || !member.agentDeviceId || !member.providerId) return null;
  return Object.freeze({ memberKey: member.key, providerId: member.providerId, agentDeviceId: member.agentDeviceId, shareId });
}

export function createProviderGroupShareHandoff(ports: ProviderGroupShareHandoffPorts) {
  const inFlight = new Set<string>();
  const issued = new WeakMap<object, string>();
  const held = new Map<string, Shared>();

  function usable(member: ProviderGroupMember, sessionId: string, task: ProviderGroupShareTask | null): Usable | ProviderGroupShareRefusal {
    const target = targetOf(member);
    if (!target || !task) return 'invalid';
    const executor = ports.executor();
    if (!executor || !ports.routable?.(target, sessionId, null) || !executor.reachable(target)) return 'unreachable';
    let access: ProviderGroupShareAccess;
    try {
      access = ports.captureAccess(target.shareId);
    } catch {
      return 'access';
    }
    return { target, access, executor, task };
  }

  function assertTask(sessionId: string, task: ProviderGroupShareTask, sameHistory = false) {
    const now = taskOf(ports.readTask(sessionId));
    if (now?.agentKind !== task.agentKind || now.model !== task.model) {
      throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff was admitted for another engine or model');
    }
    if (sameHistory && now.nativeSessionId !== task.nativeSessionId) {
      throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff was admitted for another conversation history');
    }
  }

  const sameLease = (a: Shared, b: Shared) => a.executor === b.executor && a.target.memberKey === b.target.memberKey;

  function continues(sessionId: string, admission: Shared): boolean {
    const previous = held.get(sessionId);
    if (!previous || !sameLease(previous, admission) || previous.task.agentKind !== admission.task.agentKind
      || previous.task.model !== admission.task.model) return false;
    try {
      return authorized(sessionId, admission).expiresAt - (ports.now?.() ?? Date.now()) > CONTINUE_MIN_LEFT_MS;
    } catch {
      return false;
    }
  }

  function leave(sessionId: string) {
    const previous = held.get(sessionId);
    if (!previous) return;
    held.delete(sessionId);
    void previous.executor.release(sessionId, previous.target).catch(() => undefined);
  }

  function remember(sessionId: string, admission: Shared) {
    for (const [id, entry] of held) if (entry.executor !== admission.executor) held.delete(id);
    held.set(sessionId, admission);
  }

  function authorized(sessionId: string, admission: Shared): ProviderGroupShareGrant {
    const { target, access, executor, task } = admission;
    assertTask(sessionId, task);
    const grant = ports.executor() === executor ? executor.authorization(sessionId, target.memberKey) : null;
    if (!grant || grant.shareId !== target.shareId || grant.sessionId !== sessionId || grant.memberKey !== target.memberKey
      || grant.phase !== 'granted') {
      throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff has no execution authorization');
    }
    if (!ports.routable?.(target, sessionId, grant.executorDeviceId)) {
      throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff has no proven session route or history on the granted computer');
    }
    access.assertCurrent();
    grant.assertCurrent();
    return grant;
  }

  return {
    authorized,
    leave,
    async release(sessionId: string, admission: Shared): Promise<void> {
      const previous = held.get(sessionId);
      if (previous && sameLease(previous, admission)) held.delete(sessionId);
      await admission.executor.release(sessionId, admission.target).catch(() => undefined);
    },
    unreachable(config: ProviderGroupConfig, read: ProviderGroupShareTaskRead & { readonly sessionId: string }): ReadonlySet<string> {
      const keys = new Set<string>();
      const task = taskOf(read);
      for (const member of config.members) {
        if (member.kind === 'share' && typeof usable(member, read.sessionId, task) === 'string') keys.add(member.key);
      }
      return keys;
    },

    admit(pick: Picked, context: ProviderGroupShareAdmitContext): ProviderGroupShareAdmission {
      const { member } = pick;
      if (member.kind !== 'share') return OWN;
      if (context.quotaRebalance) return refuse('rebalance');
      if (context.exclude.has(member.key)) return refuse('excluded');
      if (pick.resolved.find(r => r.member.key === member.key)?.providerContinuity?.stale) return refuse('stale');
      if (context.controller !== null && (!context.controller.trim() || isScopedPeer(context.controller))) return refuse('guest');
      const stored = ports.readTask(context.sessionId)?.sdkSessionId;
      const found = usable(member, context.sessionId, taskOf({ agentKind: context.agentKind, model: context.model, ...(stored === undefined ? {} : { sdkSessionId: stored }) }));
      if (typeof found === 'string') return refuse(found);
      const admission = Object.freeze({ kind: 'share' as const, ...found });
      issued.set(admission, context.sessionId);
      return admission;
    },

    async handoff(sessionId: string, admission: Shared, check: () => void, signal: AbortSignal): Promise<boolean> {
      const { target, access, executor, task } = admission;
      const current = () => {
        signal.throwIfAborted();
        check();
        assertTask(sessionId, task, true);
        if (ports.executor() !== executor) throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff belongs to an earlier connection');
        if (!executor.reachable(target)) throw new Error('[REMOTE_AGENT_UNAVAILABLE] the shared computer is no longer reachable');
        access.assertCurrent();
      };
      if (issued.get(admission) !== sessionId) throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff was not admitted for this task');
      issued.delete(admission);
      current();
      if (inFlight.has(sessionId)) throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff already in progress');
      if (continues(sessionId, admission)) return false;
      const previous = held.get(sessionId);
      if (previous && !sameLease(previous, admission)) leave(sessionId);
      held.delete(sessionId);
      inFlight.add(sessionId);
      try {
        await executor.handoff(sessionId, target, current, signal, task);
        current();
        authorized(sessionId, admission);
        remember(sessionId, admission);
        return true;
      } catch (error) {
        await executor.release(sessionId, target).catch(() => undefined);
        throw error;
      } finally {
        inFlight.delete(sessionId);
      }
    },
  };
}

export type ProviderGroupShareHandoff = ReturnType<typeof createProviderGroupShareHandoff>;
