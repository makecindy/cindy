import { REMOTE_AGENT_KINDS, parseProviderSharePeer, type RemoteAgentRequest } from '@cindy/device-link';
import type { ProviderShareOwned } from '@cindy/device-link';
import { effectiveConcurrencyLimit, type ProviderGroupConfig } from '../../../../desktop/src/shared/providerGroup.js';
import { sharedTaskRecoveryError } from '../../../../desktop/src/shared/sharedTaskRecovery.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../../desktop/src/shared/subscriptionAccounts.js';
import { isTemporaryProviderMetadataFailure } from '../../../../desktop/src/main/device-link/providerMetadataFailureCore.js';
import type { ProviderShareDirectReceiptRoute as Route } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { RemoteAgentRunClient } from '../../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { RemoteAgentGroupRelayDeps } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { hostSessionIdFor } from '../../../../desktop/src/main/remote-agent/host/sessionIdentity.js';
import type { HostShareGuestJournalSources } from '../../assembly/provider-share-guest-runtime.js';
import type { DirectAllocationPorts } from './providerShareDirectAllocationCore.js';
import type { DirectSwitchPorts } from './providerShareDirectSwitchCore.js';
import type { createShareDelegationCore } from './providerShareDelegationCore.js';

export const PROVIDER_SHARE_DIRECT_SOURCES_NOTES = {
  unreadable: '分组或设备设置读不到时抛“不可用”，不回答“没有成员”或“已撤销”。日志对账遇到它会整轮失败并按退避重试，旧授权保持原样；分配和切换当场拒绝。',
  unsourced: '桌面版写下的直接执行记录没有授权来源。撤销这种记录时按普通授权请服务端撤，加密分享的留到到期，不猜它走的是哪条路。',
  target: '目标电脑必须是分组里同一账号、没有暂停的电脑，成员编号、设备和模型来源三者都要对上；属主撤掉的电脑和关闭远程控制后一律不可用。',
  verify: '授权之后重新读一次属主名单，只认授权之后才开始并完整成功的读取。成员不在、停用或重新加入过都拒绝；名单读不全按不可用处理。',
  policy: '快速模式按每一次授权的路由对象绑定。恢复旧授权时没有经过分配步骤，发送前在这里补读能力并绑定；执行设备不再支持备用时，普通授权照常恢复但不带备用，只作备用的授权拒绝恢复。',
  link: '去执行设备的请求可以现建连接，所以不传“写出前取消”信号：设备链路把它当成“只许用已就绪的连接”，第一次分配就会失败。取消改在发出前后各查一次。',
} as const;

type Guard = { check(): void; signal: AbortSignal };
type Delegate = Extract<RemoteAgentRequest, { op: 'delegate' }>;
type FastPolicy = NonNullable<Delegate['fastPolicy']>;
type Relay = Pick<RemoteAgentGroupRelayDeps, 'plan' | 'connect' | 'trackRun'>;
type Member = ProviderGroupConfig['members'][number];
type Target = Pick<Route, 'providerId' | 'memberKey' | 'executorDeviceId' | 'executorProviderId'>;
type DeviceMember = Member & { agentDeviceId: string };

export interface ShareDirectSourcePorts {
  readonly device: string;
  captureOwner: HostShareGuestJournalSources['captureOwner'];
  policyRevision(): number;
  settings(): { remoteControlEnabled: boolean; agentNetEnabled: boolean; revokedControllers: readonly string[] } | null;
  readGroup(providerId: string): ProviderGroupConfig | null;
  relay(): Relay | null;
  providerAllowed(providerId: string, shareId: string): boolean;
  delegatedExecution(providerId: string, model: string, memberId: string): boolean;
  delegation: Pick<ReturnType<typeof createShareDelegationCore>, 'authorize' | 'revoke'>;
  revokeUnsourced(route: Readonly<Route>, guard: Guard): Promise<void>;
  sharing: { route(shareId: string): boolean; linked(shareId: string): boolean };
  roster: {
    readSequence(): number;
    refresh(reason: string): Promise<void>;
    lastReadFinished(): number;
    complete(): readonly ProviderShareOwned[] | null;
  };
  fastPolicy: {
    forGrant(groupProviderId: string, guard: Guard): Promise<FastPolicy | undefined>;
    bind(input: {
      group: string; deviceId: string; sessionId: string;
      providerShareGuest: { shareId: string; memberId: string; guestDeviceId: string };
    }, guard: Guard): Promise<void>;
  };
  invokeDevice(device: string, channel: string, args: unknown[], guard: Guard): Promise<unknown>;
  availableAgents(): readonly string[];
  issueSwitch: DirectSwitchPorts['issue'];
}

function unavailable(): never {
  throw Object.assign(new Error('[SERVICE_UNAVAILABLE] Shared execution source is unavailable'), { code: 'SERVICE_UNAVAILABLE' });
}

const kindOf = (value: string) => REMOTE_AGENT_KINDS.find(kind => kind === value) ?? unavailable();
const guestOf = ({ shareId, memberId, guestDeviceId }: Route) => ({ shareId, memberId, guestDeviceId });

export function createShareDirectSources(ports: ShareDirectSourcePorts) {
  const policies = new WeakMap<object, { value: FastPolicy | undefined; standby: boolean }>();
  const settings = () => ports.settings() ?? unavailable();
  const relay = () => ports.relay() ?? unavailable();

  function members(providerId: string): DeviceMember[] | null {
    const config = ports.readGroup(providerId);
    return config && config.members.filter((row): row is DeviceMember =>
      row.kind === 'device' && !row.paused && !!row.agentDeviceId && row.agentDeviceId !== ports.device);
  }

  function memberOf(target: Target) {
    return members(target.providerId)?.find(row => row.key === target.memberKey &&
      row.agentDeviceId === target.executorDeviceId && row.providerId === target.executorProviderId);
  }

  function connect(device: string, guard: Guard) {
    const check = () => { guard.signal.throwIfAborted(); guard.check(); };
    check();
    const { invoke } = relay().connect(device);
    return async (args: unknown[]) => {
      check();
      const result = await invoke(args, { preSend: check, beforeDispatch: check });
      check();
      return result;
    };
  }

  const caps = (device: string, guard: Guard) => RemoteAgentRunClient.caps(connect(device, guard));

  async function verify(route: Pick<Route, 'shareId' | 'memberId' | 'memberJoinedAt'>, guard: Guard) {
    const { roster } = ports;
    const mark = roster.readSequence();
    await roster.refresh('membership-generation');
    guard.check();
    if (roster.lastReadFinished() <= mark) {
      await roster.refresh('membership-generation');
      guard.check();
    }
    const shares = roster.lastReadFinished() > mark ? roster.complete() : null;
    if (!shares) unavailable();
    const member = shares.find(row => row.shareId === route.shareId && row.hostDeviceId === ports.device)
      ?.members.find(row => row.memberId === route.memberId);
    if (member?.status !== 'active' || member.joinedAt !== route.memberJoinedAt) {
      throw sharedTaskRecoveryError('authorization', 'denied');
    }
  }

  async function bindPolicy(route: Readonly<Route>, cached: boolean, guard: Guard, standby = true) {
    const value = cached ? await ports.fastPolicy.forGrant(route.providerId, guard) : undefined;
    guard.check();
    if (!cached) {
      await ports.fastPolicy.bind({
        group: route.providerId, deviceId: route.executorDeviceId, sessionId: route.sessionId, providerShareGuest: guestOf(route),
      }, guard);
      guard.check();
    }
    policies.set(route, { value, standby });
  }

  async function delegate(route: Readonly<Route>, action: Delegate['action'], guard: Guard, extra: Partial<Delegate> = {}) {
    await connect(route.executorDeviceId, guard)([{
      op: 'delegate', action, ...guestOf(route), providerId: route.executorProviderId, model: route.model,
      sessionId: route.sessionId, generation: route.generation, ...extra,
    } satisfies Delegate]);
  }

  const journal: HostShareGuestJournalSources = {
    captureOwner: () => ports.captureOwner(),
    policyRevision: () => ports.policyRevision(),
    executorAllowed(device) {
      const { remoteControlEnabled, revokedControllers } = settings();
      return !!device && device !== ports.device && remoteControlEnabled && !revokedControllers.includes(device);
    },
    targetAllowed: route => ports.providerAllowed(route.providerId, route.shareId)
      && ports.delegatedExecution(route.providerId, route.model, route.memberId) && !!memberOf(route),
    standbyLimit(route) {
      const member = memberOf(route);
      if (!member) return undefined;
      const limit = effectiveConcurrencyLimit(member);
      return Number.isFinite(limit) ? limit : null;
    },
    transport: {
      async forget(device, request, guard) {
        await connect(device, guard)([request]);
        return true;
      },
      async renew(previous, guard) {
        const lease = await ports.delegation.authorize(previous, previous.linkedShareAgentNet === true, guard);
        try {
          await verify(previous, guard);
        } catch (error) {
          lease.settleRegistration(false);
          throw error;
        }
        const { expiresAt, ...rest } = lease;
        return { ...rest, leaseDurationMs: Math.min(30 * 60_000, Math.max(0, Math.floor(expiresAt - Date.now()))) };
      },
      async grant(route, cleanupEpoch, guard) {
        if (!policies.has(route)) {
          const peer = await caps(route.executorDeviceId, guard);
          if (!peer.directGuestExecution || (route.standbyOnly && !peer.directGuestStandby)) {
            throw sharedTaskRecoveryError('capability', 'unsupported');
          }
          await bindPolicy(route, peer.subscriptionFastPolicyCache === true, guard, peer.directGuestStandby === true);
        }
        const { value: fastPolicy, standby } = policies.get(route) ?? unavailable();
        await delegate(route, 'grant', guard, {
          cleanupEpoch,
          ...(route.linkedShareAgentNet ? { linkedShareAgentNet: true } : {}),
          ...(fastPolicy ? { fastPolicy } : {}),
          ...(route.standbyLimit === undefined || !standby ? {} : { standby: {
            agentKind: kindOf(route.agentKind), limit: route.standbyLimit, ...(route.standbyOnly ? { only: true } : {}),
          } }),
        });
      },
      disarm: (route, guard) => delegate(route, 'disarm-standby', guard),
      revoke: (route, guard) => delegate(route, 'revoke', guard),
      revokePair: (route, guard) => (route.delegationSource
        ? ports.delegation.revoke(route, guard) : ports.revokeUnsourced(route, guard)),
    },
  };

  const allocation: DirectAllocationPorts = {
    delegated(controller, providerId, model) {
      const peer = parseProviderSharePeer(controller);
      return peer?.role === 'guest' && ports.providerAllowed(providerId, peer.shareId)
        && ports.delegatedExecution(providerId, model, peer.memberId);
    },
    group(providerId) {
      const active = members(providerId);
      return active && {
        autoSwitch: ports.readGroup(providerId)?.autoSwitch !== false,
        active: active.map(row => ({ memberKey: row.key, executorDeviceId: row.agentDeviceId, executorProviderId: row.providerId })),
      };
    },
    sharing: (shareId, linked) => settings().agentNetEnabled
      && (ports.sharing.route(shareId) || (linked && ports.sharing.linked(shareId))),
    async plan(providerId, request, exclude, reserve, guard) {
      const picked = await relay().plan({ kind: kindOf(request.agentKind), model: request.model, direct: true, providerId, exclude, reserve });
      if (picked?.kind !== 'member') {
        if (picked && picked.kind !== 'unavailable') picked.load?.release();
        guard.check();
        return null;
      }
      return { executorDeviceId: picked.agentDeviceId, executorProviderId: picked.providerId,
        memberKey: picked.memberKey, sameAccount: picked.sameAccount, load: picked.load };
    },
    track: (providerId, memberKey) => relay().trackRun(providerId, memberKey),
    caps,
    authorize: (task, linked, guard) => ports.delegation.authorize(task, linked, guard),
    verify,
    bindPolicy: (route, cached, guard) => bindPolicy(route, cached, guard),
    temporary: error => isTemporaryProviderMetadataFailure(error) || error instanceof TypeError
      || (error instanceof Error && error.message === 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE'),
  };

  const switching: Omit<DirectSwitchPorts, 'delegation'> = {
    async account(controller, route, guard) {
      const { executorProviderId: providerId } = route;
      return ports.invokeDevice(route.executorDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [{
        action: 'session', providerId, routeProviderId: providerId,
        sessionId: hostSessionIdFor(controller, route.sessionId), model: route.model,
      }], guard);
    },
    async plan(_controller, route, exclude, guard) {
      const picked = await relay().plan({ kind: kindOf(route.agentKind), model: route.model, providerId: route.providerId, exclude });
      if (picked && picked.kind !== 'unavailable') picked.load?.release();
      guard.check();
      if (picked?.kind === 'local') return { kind: 'local' };
      return picked?.kind === 'member' && picked.sameAccount
        ? { kind: 'member', deviceId: picked.agentDeviceId, providerId: picked.providerId, memberKey: picked.memberKey }
        : null;
    },
    available: kind => ports.availableAgents().includes(kind),
    issue: (...args) => ports.issueSwitch(...args),
  };

  return { journal, allocation, switching };
}

export type ShareDirectSources = ReturnType<typeof createShareDirectSources>;
