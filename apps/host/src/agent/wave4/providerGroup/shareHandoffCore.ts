import { isScopedPeer, REMOTE_AGENT_KINDS, type RemoteAgentKind } from '@cindy/device-link';
import type { ProviderGroupPickResult } from '../../../../../desktop/src/main/provider-group/router.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import { providerShareIdOfAgentDeviceId } from '../../../../../desktop/src/shared/providerShare.js';

export const PROVIDER_GROUP_SHARE_HANDOFF_NOTES = {
  role: '分组自有任务（本机任务、同账号设备远控的 Host 任务）把路由器选中的共享电脑接成合法交接，对照桌面 service.ts 的 localSource.pick 加 switchAgentLocation(share:<id>)。休眠：Host 还没有出站共享执行，executor 为空；executionCore、continuityCore、rebalanceMoveCore 现有的拒绝条件原样保留。',
  select: 'unreachable(config, task) 列出眼下交不出去的共享成员（引擎或模型无效、没有 executor、executor 连不上、分享访问取不到），调用方并进 router.pick 的 exclude：混合分组改选能跑的成员，纯共享分组得到 unavailable，不会选中后再整轮拒绝。',
  admit: '只认路由器给的共享成员。配额再平衡、已排除、目录续期过期、来宾或共享任务控制端（controller 必填，null 才是本机自己的任务，空串按来宾拒）、不是 share:<id>、没有或连不上 executor、取不到分享访问，一律拒绝；不当同账号设备，不进设备连接表。准入只发给这一个会话、只能用一次，不是 admit 发出的一律不认。',
  task: 'admit 的 agentKind、model 必须是这次 router.pick 用的同一组，准入时冻结进 admission，handoff 原样交给 executor，调用方交接时不另传。Host 会话表把 claude-code 存成 cc，先换回 claude-code 再比；引擎不是 RemoteAgentKind 或模型为空，准入按 invalid 拒绝，unreachable 也在选择前把共享成员排除，混合分组改选能跑的成员。交接前后和 executor 每次写之前都用 readTask 重读会话，引擎或模型变了旧准入就不能再用。',
  access: '授权复用 HostShareDirectory.captureShareGuestAccess（账号、hold 代次、分享 active、memberId 与主机、accessEpoch、拒绝计数、撤销证据）。交接前后和 executor 每次写之前都复核，executor 换了也拒绝。',
  reshare: '来宾经属主分组转到共享成员属于转分享，只走 providerShareGroupRelayCore 的 reshareAllows 与 reshareKey，这里一律拒绝。',
  handoff: '同一会话同一时间只交一次，executor 只调一次、不重试；执行侧检查与分享访问合成一个 check 交给 executor，任何一项变了都不写。executor 开始后任何失败（executor 自己抛错，或写完后复核不过）都先调 executor.release 撤回这次授权再报错，对照桌面 authorizeSharedTaskExecutor 失败时的 releaseSharedTaskAuthorization；撤回期间会话仍算在交接中。',
  ports: '待注入 executor：出站共享执行（D5 的同区来宾长连与跨区 crossRegionInvoke），加远端会话路由的共享任务授权与历史交接；release 须幂等、尽力而为，失败时靠属主侧租约到期兜底。区域由 executor 判断，这里不分同区跨区。captureAccess 接 Host 已有的共享目录。',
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
}

export interface ProviderGroupShareTaskRead {
  readonly agentKind: string;
  readonly model: string | null | undefined;
}

export interface ProviderGroupShareExecutor {
  reachable(target: ProviderGroupShareTarget): boolean;
  handoff(sessionId: string, target: ProviderGroupShareTarget, check: () => void, signal: AbortSignal, task: ProviderGroupShareTask): Promise<void>;
  release(sessionId: string, target: ProviderGroupShareTarget): Promise<void>;
}

export interface ProviderGroupShareHandoffPorts {
  captureAccess(shareId: string): ProviderGroupShareAccess;
  executor(): ProviderGroupShareExecutor | null;
  readTask(sessionId: string): ProviderGroupShareTaskRead | null;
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
type Usable = Omit<Extract<ProviderGroupShareAdmission, { kind: 'share' }>, 'kind'>;

const OWN = Object.freeze({ kind: 'own' as const });
const refuse = (reason: ProviderGroupShareRefusal) => Object.freeze({ kind: 'refused' as const, reason });

function taskOf(read: ProviderGroupShareTaskRead | null): ProviderGroupShareTask | null {
  const stored = read?.agentKind === 'cc' ? 'claude-code' : read?.agentKind;
  const agentKind = REMOTE_AGENT_KINDS.find(kind => kind === stored);
  if (!agentKind || typeof read?.model !== 'string' || !read.model.trim()) return null;
  return Object.freeze({ agentKind, model: read.model });
}

function targetOf(member: ProviderGroupMember): ProviderGroupShareTarget | null {
  const shareId = member.kind === 'share' ? providerShareIdOfAgentDeviceId(member.agentDeviceId) : null;
  if (!shareId || !member.agentDeviceId || !member.providerId) return null;
  return Object.freeze({ memberKey: member.key, providerId: member.providerId, agentDeviceId: member.agentDeviceId, shareId });
}

export function createProviderGroupShareHandoff(ports: ProviderGroupShareHandoffPorts) {
  const inFlight = new Set<string>();
  const issued = new WeakMap<object, string>();

  function usable(member: ProviderGroupMember, task: ProviderGroupShareTask | null): Usable | ProviderGroupShareRefusal {
    const target = targetOf(member);
    if (!target || !task) return 'invalid';
    const executor = ports.executor();
    if (!executor || !executor.reachable(target)) return 'unreachable';
    let access: ProviderGroupShareAccess;
    try {
      access = ports.captureAccess(target.shareId);
    } catch {
      return 'access';
    }
    return { target, access, executor, task };
  }

  return {
    unreachable(config: ProviderGroupConfig, read: ProviderGroupShareTaskRead): ReadonlySet<string> {
      const keys = new Set<string>();
      const task = taskOf(read);
      for (const member of config.members) {
        if (member.kind === 'share' && typeof usable(member, task) === 'string') keys.add(member.key);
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
      const found = usable(member, taskOf(context));
      if (typeof found === 'string') return refuse(found);
      const admission = Object.freeze({ kind: 'share' as const, ...found });
      issued.set(admission, context.sessionId);
      return admission;
    },

    async handoff(sessionId: string, admission: Extract<ProviderGroupShareAdmission, { kind: 'share' }>,
      check: () => void, signal: AbortSignal): Promise<void> {
      const { target, access, executor, task } = admission;
      const current = () => {
        signal.throwIfAborted();
        check();
        const now = taskOf(ports.readTask(sessionId));
        if (now?.agentKind !== task.agentKind || now.model !== task.model) {
          throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff was admitted for another engine or model');
        }
        if (ports.executor() !== executor || !executor.reachable(target)) {
          throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff belongs to an earlier connection');
        }
        access.assertCurrent();
      };
      if (issued.get(admission) !== sessionId) throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff was not admitted for this task');
      issued.delete(admission);
      current();
      if (inFlight.has(sessionId)) throwIpcError('PRECONDITION_FAILED', 'Shared computer handoff already in progress');
      inFlight.add(sessionId);
      try {
        await executor.handoff(sessionId, target, current, signal, task);
        current();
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
