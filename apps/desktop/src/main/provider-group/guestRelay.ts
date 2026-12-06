/**
 * 供应商组替受邀者选电脑(docs/product-rules/provider-groups.md §4、§9)：本机是组所在电脑，受邀者用的是
 * 本机分享出去的供应商，而这个供应商建了组。受邀者连不到组内其他电脑，由本机选一台并中转
 * (中转本身在 remote-agent/host/runHost.ts)。
 *
 * 只选能接受受邀者的电脑：本机；分享来的电脑(那台本来就把本机当受邀者隔离)；同账号电脑要它声明
 * `guestRelay`(能按受邀者隔离)，否则受邀者在那台会拿到用户级权限。不支持的同账号电脑暂时不再给它分
 * 受邀者的任务，但不冷却它，本机自己的任务照常分过去。
 */
import type { AgentKind } from '@cindy/maker-core';
import type { ProviderShareGroupState } from '@cindy/device-link';

import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { reshareKeyForGuest, type RelayRunFailure } from '../remote-agent/host/groupRelay.js';
import type { GroupRelayLoad, GroupRelayMember, RemoteAgentGroupRelayDeps } from '../remote-agent/host/runHost.js';
import type { RemoteAgentInvoke, RemoteAgentPoller } from '../remote-agent/controller/runClient.js';
import { RemoteAgentRunClient } from '../remote-agent/controller/runClient.js';
import { isRemoteRunLimitError } from '../remote-agent/controller/connectionPool.js';
import { readSharedGroupStatus } from './sharedStatus.js';
import { PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS } from './remoteHandler.js';
import { providerGroupImageModelId, PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from './router.js';
import { decideProviderGroupFailure, describeProviderGroupFailure, providerGroupFailureSignals } from './failurePolicy.js';
import type { ProviderGroupOwnerScope } from './runtime.js';

/** 同账号电脑不支持接受受邀者任务时，多久内不再试它。 */
export const PROVIDER_GROUP_GUEST_INCAPABLE_MS = 10 * 60_000;

export interface ProviderGroupGuestRelayDeps {
  bindFastPolicy?: RemoteAgentGroupRelayDeps['bindFastPolicy'];
  /** 当前账号的分配器与负载(每次选电脑开头取一次)。 */
  scope(): ProviderGroupOwnerScope;
  readGroup(providerId: string): ProviderGroupConfig | null;
  connect(agentDeviceId: string): { invoke: RemoteAgentInvoke; poller: RemoteAgentPoller };
  /** 组内电脑报错里的用量重置时刻(unix ms)；不提供时用量上限一律按默认时长冷却。 */
  readResetAt?(failure: RelayRunFailure): number | null;
  /**
   * 转分享(provider-sharing.md §4.3)：分享来的那台电脑的拥有者是否同意过这个受邀者(按转分享键)。提供时，没同意过
   * (或不知道是谁)的一律不选、匿名状态里写暂不可用；不提供时不按同意过滤(测试)。
   */
  reshareAllows?(agentDeviceId: string, reshareKey: string | undefined): boolean;
  /** 分享来的那台拒绝了这个人：重新核对同意情况。 */
  noteReshareDenied?(agentDeviceId: string, reshareKey: string): void;
  /** 分享来的那台给不出同意(版本太旧)：匿名状态里写需要更新。 */
  reshareNeedsUpdate?(agentDeviceId: string): boolean;
  now(): number;
  log: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createProviderGroupGuestRelay(deps: ProviderGroupGuestRelayDeps): RemoteAgentGroupRelayDeps & {
  /** 给某个受邀者看的匿名状态；guestController 是读目录的那个受邀者(分享来的电脑按它是否被同意)。 */
  sharedStatus(providerId: string, guestController?: string): Promise<ProviderShareGroupState[] | null>;
} {
  /** 不支持接受受邀者任务的同账号电脑 → 到何时前不再试。 */
  const incapable = new Map<string, number>();
  // Capacity is about retained instances, not runningTurns or model quota.
  // Remember only actual executor refusals; new executors can explicitly confirm
  // recovery on the next plan. Legacy/unreachable executors get a bounded hold.
  const full = new Map<string, { providerId: string; until: number; isCurrent(): boolean; read?: Promise<boolean | undefined> }>();

  async function capacityBlocked(agentDeviceId: string): Promise<boolean> {
    const entry = full.get(agentDeviceId);
    if (!entry) return false;
    if (!entry.isCurrent()) { full.delete(agentDeviceId); return false; }
    const read = entry.read ??= RemoteAgentRunClient.caps(deps.connect(agentDeviceId).invoke)
      .then(caps => caps.runCapacityAvailable).catch(() => undefined)
      .finally(() => { if (entry.read === read) entry.read = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let available: boolean | undefined;
    try {
      available = await Promise.race([read, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 1_500);
      })]);
    } finally { clearTimeout(timer); }
    // Removal means another waiter confirmed recovery. Only a replacement
    // entry is newer refusal evidence and must override this response.
    if (full.get(agentDeviceId) !== entry) return full.has(agentDeviceId);
    if (available === true || !entry.isCurrent() || (available === undefined && deps.now() >= entry.until)) {
      full.delete(agentDeviceId);
      return false;
    }
    if (available === false) entry.until = deps.now() + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
    return true;
  }

  function isIncapable(agentDeviceId: string): boolean {
    const until = incapable.get(agentDeviceId);
    if (until === undefined) return false;
    if (until <= deps.now()) {
      incapable.delete(agentDeviceId);
      return false;
    }
    return true;
  }

  /** 分享来的电脑：其拥有者没同意过这个受邀者时不能给他用(没接同意核对时不过滤)。 */
  function reshareBlocked(member: ProviderGroupConfig['members'][number], reshareKey: string | undefined): boolean {
    if (member.kind !== 'share' || !member.agentDeviceId || !deps.reshareAllows) return false;
    return !deps.reshareAllows(member.agentDeviceId, reshareKey);
  }

  return {
    ...(deps.bindFastPolicy ? { bindFastPolicy: deps.bindFastPolicy } : {}),
    sharedStatus: (providerId, guestController) => {
      const reshareKey = guestController ? reshareKeyForGuest(guestController) : undefined;
      return readSharedGroupStatus({
        scope: deps.scope,
        readGroup: deps.readGroup,
        isIncapable,
        readCaps: (member) => RemoteAgentRunClient.caps(deps.connect(member.agentDeviceId!).invoke),
        reshareState: (member) => {
          if (!reshareBlocked(member, reshareKey)) return null;
          return member.agentDeviceId && deps.reshareNeedsUpdate?.(member.agentDeviceId) ? 'needs-update' : 'unavailable';
        },
      }, providerId);
    },

    noteReshareDenied: (agentDeviceId, reshareKey) => deps.noteReshareDenied?.(agentDeviceId, reshareKey),

    async plan({ kind, model, providerId, capability, exclude, reserve, reshareKey, direct }) {
      const config = deps.readGroup(providerId);
      if (!config) return null;
      const scope = deps.scope();
      // No background polling; forgotten/removed devices cannot accumulate
      // indefinitely as groups and accounts change.
      for (const [deviceId, entry] of full) {
        if (!entry.isCurrent() || !deps.readGroup(entry.providerId)?.members.some(member => member.agentDeviceId === deviceId)) {
          full.delete(deviceId);
        }
      }
      const skip = new Set(exclude);
      let capacitySkipped = false;
      for (const member of config.members) {
        if (member.kind === 'device' && member.agentDeviceId && isIncapable(member.agentDeviceId)) skip.add(member.key);
        // 转分享：分享来的电脑只给其拥有者同意过的人(provider-sharing.md §4.3)。
        if (reshareBlocked(member, reshareKey)) skip.add(member.key);
      }
      if (!direct && capability !== 'image.generate') await Promise.all(config.members
        .filter(member => member.agentDeviceId && !member.paused && !skip.has(member.key))
        .map(async member => {
          if (await capacityBlocked(member.agentDeviceId!)) { skip.add(member.key); capacitySkipped = true; }
        }));
      if (!scope.isCurrent()) return { kind: 'unavailable' };
      let load: GroupRelayLoad | undefined;
      const pick = await scope.router.pick({
        providerId,
        agentKind: kind as AgentKind,
        model,
        ...(capability ? { capability } : {}),
        exclude: skip,
        // 这一轮试过不行的再来选：现读最新状态(状态以本机为准，2026-10-11)。
        ...(exclude.size > 0 ? { fresh: true } : {}),
        // 选中的同一步就计入那台的负载：同时来的几个受邀者任务不会读到同一份负载、全落到同一台。
        ...(reserve ? { onPicked: (memberKey: string) => { load = scope.externalLoad.trackRelay(providerId, memberKey); } } : {}),
      });
      // 选电脑期间换了账号：这是上一个账号的组，不再交给它的电脑。
      if (!scope.isCurrent()) {
        load?.release();
        return { kind: 'unavailable' };
      }
      if (pick.kind === 'none') return null;
      if (pick.kind === 'unavailable') {
        const { full, usageLimit } = pick;
        return { kind: 'unavailable', ...(full || capacitySkipped ? { full: true as const } : {}), usageLimit };
      }
      const { member } = pick;
      if (member.kind === 'local' || !member.agentDeviceId) return { kind: 'local', ...(load ? { load } : {}) };
      const view = capability ? pick.resolved.find(row => row.member.key === member.key)?.view : undefined;
      const imageModelId = view ? providerGroupImageModelId(view, providerId, model) : undefined;
      return {
        kind: 'member',
        memberKey: member.key,
        agentDeviceId: member.agentDeviceId,
        providerId: member.providerId,
        sameAccount: member.kind === 'device',
        ...(imageModelId ? { imageModelId } : {}),
        ...(load ? { load } : {}),
      };
    },

    connect: (agentDeviceId) => deps.connect(agentDeviceId),

    isMemberAllowed(providerId, memberKey) {
      const config = deps.readGroup(providerId);
      // 组已被删除时，分享回到本机普通分享语义：只有本机自身可继续，曾被中转出去的旧成员一律拦截。
      if (!config) return memberKey === 'local';
      return config.members.some((m) => m.key === memberKey && !m.paused);
    },

    noteStartFailure(providerId, member: GroupRelayMember, error, model) {
      const config = deps.readGroup(providerId);
      if (!config) return false;
      // 历史中转会话的原成员可能已移出组：续接先回到原电脑保留原生历史，若该电脑在启动阶段因自身不可用
      // (如关闭远程调用、离线、鉴权失效)失败，只要组仍在且开启自动换电脑，仍允许签发换电脑凭证迁移到
      // 组内其他可用电脑(与直连历史恢复 provider-sharing-direct-execution.md 同口径)，但不向组状态写入已移出成员。
      const inGroup = config.members.some((m) => m.key === member.memberKey);
      const message = errorText(error);
      if (inGroup && isRemoteRunLimitError(error)) {
        full.set(member.agentDeviceId, { providerId, until: deps.now() + PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
          isCurrent: deps.scope().isCurrent });
      }
      // 同账号那台太旧、还不能按受邀者隔离：不冷却它(本机自己的任务照常分过去)，只是一阵子不再给它受邀者的任务。
      // 分享来的电脑本来就把本机当受邀者隔离，不会因为这个原因接不下(真接不下时按下面的判定换下一台)。
      if (member.sameAccount && /REMOTE_AGENT_PEER_TOO_OLD|REMOTE_AGENT_UNSUPPORTED/.test(message)) {
        if (inGroup) incapable.set(member.agentDeviceId, deps.now() + PROVIDER_GROUP_GUEST_INCAPABLE_MS);
        return config.autoSwitch;
      }
      // 与本机自己的任务同一个判定(failurePolicy)：换到哪台都一样的不换，那台账号的问题记进组的状态；
      // 连不上、起不来不记进组的状态，下次选电脑时现读那台(状态以本机读到的为准，2026-10-11)。
      const signals = providerGroupFailureSignals(error);
      // 尚未启动的任务按 start 判：参数和任务状态错误换到哪台都一样；成员能力差异仍按兼容错误码处理。
      const decision = decideProviderGroupFailure(signals, 'start');
      deps.log.info?.('provider group: failure decision', {
        phase: 'start',
        relay: true,
        member: member.memberKey,
        ...(inGroup ? {} : { inGroup: false }),
        ...describeProviderGroupFailure(signals, decision),
      });
      if (decision.action !== 'switch') return false;
      if (inGroup && decision.cool) {
        const now = deps.now();
        const scopedModel = decision.cause === 'usage-limit' || decision.cause === 'overload' ? model : undefined;
        deps.scope().router.markCooling(
          providerId,
          member.memberKey,
          now + (decision.cause === 'usage-limit' && model ? PROVIDER_GROUP_DEFAULT_COOLDOWN_MS : PROVIDER_GROUP_FAILURE_COOLDOWN_MS),
          scopedModel,
        );
      }
      // 账号问题仍冷却(仅当前组成员)，关闭自动换电脑时把原错误交给受邀者，与运行中的口径一致。
      return config.autoSwitch;
    },

    noteRunFailure(providerId, member: GroupRelayMember, failure, model) {
      // 没有组则不触发组内换机。若成员刚被暂停或移出组，只要组仍在且开启自动换电脑，
      // 仍允许签发换机凭证将已有受邀者任务无缝迁往组内其他可用成员（不污染已移除/暂停成员的冷却表）。
      const config = deps.readGroup(providerId);
      if (!config) return false;
      const current = config.members.find((m) => m.key === member.memberKey);
      const inGroupActive = !!current && !current.paused;
      const decision = decideProviderGroupFailure(failure, 'run');
      deps.log.info?.('provider group: failure decision', {
        phase: 'run',
        relay: true,
        member: member.memberKey,
        ...(inGroupActive ? {} : { memberActive: false }),
        ...describeProviderGroupFailure(failure, decision),
      });
      if (decision.action !== 'switch') return false;
      // 只记仍在组内且未暂停的成员账号问题(用量上限、登录失效、服务繁忙)；连不上、起不来不记，照常换一台。
      if (inGroupActive && decision.cool) {
        const now = deps.now();
        // 组内电脑报来的重置时刻按那台的口径取(readResetAt 不采用不带时区的钟点)，最多信 8 天。
        const resetAt = decision.cause === 'usage-limit' ? deps.readResetAt?.(failure) ?? null : null;
        const until = decision.cause === 'usage-limit'
          ? (resetAt !== null && resetAt > now
              ? Math.min(resetAt, now + PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS)
              : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS)
          : now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
        const scopedModel = decision.cause === 'usage-limit' || decision.cause === 'overload' ? model : undefined;
        deps.scope().router.markCooling(providerId, member.memberKey,
          scopedModel ? until : Math.min(until, now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS), scopedModel);
      }
      // 冷却照常(之后的新任务避开它)；组设置里关掉了自动换电脑时不发凭证，受邀者照现有方式看到错误(§6.1)。
      return config.autoSwitch;
    },

    trackRun: (providerId, memberKey) => deps.scope().externalLoad.trackRelay(providerId, memberKey),

    async forget(agentDeviceId, relay) {
      await deps.connect(agentDeviceId).invoke([{ op: 'forget', relay }]);
    },
  };
}
