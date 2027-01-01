import { REMOTE_AGENT_KINDS, parseRemoteAgentCaps, type RemoteAgentFastPolicy } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import type { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { groupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { RemoteAgentPoller, remoteAgentInvoker } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import type { RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { providerShareOwnedReadSequence } from '../agent/provider-share-owned.js';
import type { ShareGroupHandle } from '../agent/wave4/providerShareGroupSourcesCore.js';
import type { createHostDeviceLink } from '../device-link.js';
import type { HostShareService } from './provider-share-activation.js';
import type { HostProviderShareBoundary } from './provider-share-boundary.js';
import { createHostShareDelegation } from './provider-share-delegation.js';
import { createHostShareDirectGuest } from './provider-share-direct-guest.js';
import { createHostShareExecutorGuest, type HostShareExecutorGuestDeps } from './provider-share-executor-guest.js';
import { createHostShareGroupGuestRuntime, type HostShareGroupSource } from './provider-share-group-relay.js';
import type { HostShareGuestRuntime } from './provider-share-guest-runtime.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createHostShareOwnerDelegationFactory } from './provider-share-owner-delegation.js';

const log = createLogger('provider-share:cutover-execution');

export const HOST_SHARE_CUTOVER_EXECUTION_NOTES = {
  role: '切换后分享任务在哪台电脑执行：本机分组转发、分给属主的其他电脑、替属主的另一台电脑执行（含备用）。只把现有装配接到真实来源，不另造判断。',
  encrypted: '执行电脑的加密授权还没有接。开了「只用加密连接」或走加密连接的分享，分给其他电脑和备用接手都按“不支持”拒绝，不改走普通连接，也不让来宾反复重试备用；任务仍由分享所在的电脑执行。',
  group: '分组读取、成员解析、运行中计数都来自分组属主。它没有接上或正在换手时按不可用处理，不回答空名单，避免清掉线上已登记的备用电脑。分组来源认设备链路和分享目录的身份，它们一换就要立刻让属主换代，否则换完之后来的第一个来宾任务会撞上换代而失败。',
  epoch: '远程控制代次带上设备链路的序号。链路重建后代次从头计，加序号保证旧链路上的备用授权不会被当成仍然有效。',
} as const;

type Link = ReturnType<typeof createHostDeviceLink>;
type Models = Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'allows' | 'allowsDelegatedExecution'>;
type Check = () => void;
type DelegationSession = { lease: ReturnType<typeof createHostShareLease>; delegation: ReturnType<typeof createHostShareDelegation> };

export interface HostShareCutoverGroupOwner {
  sync(): void;
  shareGroup(): ShareGroupHandle | null;
  shareGroupGuestRelay(): HostShareGroupSource | null;
  readRunningTurns(): Promise<ReadonlyMap<string, number> | null>;
}

export interface HostShareCutoverExecutionDeps {
  readonly device: string;
  selfDeviceId(): string | null;
  readonly lists: HostProviderShareBoundary['lifecycle']['lists'];
  readonly models: Models;
  readonly serverApi: HostShareExecutorGuestDeps['serverApi'];
  link(): Link | null;
  groupOwner(): HostShareCutoverGroupOwner | null;
  readGroup(providerId: string): ProviderGroupConfig | null;
  fastPolicyRequired(providerId: string): boolean;
  readProviders(): Promise<ProviderView[]>;
  providerAllowed(providerId: string): boolean;
  shareAllowed(providerId: string, shareId: string): boolean;
  providerEpoch(providerId: string): string;
  policyRevision(): number;
  agentAvailable(kind: (typeof REMOTE_AGENT_KINDS)[number]): boolean;
  service(): HostShareService | null;
  guests(): HostShareGuestRuntime | null;
  session(): DelegationSession | null;
  onBoundary(listener: () => void): () => void;
  runHost(): RemoteAgentHost | null;
  refreshModelCatalog?(): Promise<unknown>;
}

function unavailable(): never {
  throw Object.assign(new Error('[SERVICE_UNAVAILABLE] Shared execution is not ready'), { code: 'SERVICE_UNAVAILABLE' });
}

export function createHostShareCutoverExecution(deps: HostShareCutoverExecutionDeps) {
  const active = () => deps.service()?.current() ?? null;
  const live = () => active() ?? unavailable();
  const session = () => deps.session() ?? unavailable();
  const link = () => deps.link() ?? unavailable();

  const linkNumbers = new WeakMap<Link, number>();
  let linkCount = 0;
  function controlEpoch(): number {
    const current = link();
    let number = linkNumbers.get(current);
    if (number === undefined) linkNumbers.set(current, number = ++linkCount);
    return number * 2 ** 32 + current.remoteControlAccessGeneration();
  }

  function settings() {
    const read = deps.link()?.settings.inspectDeviceLinkSettings();
    if (read?.status !== 'ready') return null;
    const { remoteControlEnabled, agentNetEnabled, revokedControllers } = read.value;
    return { remoteControlEnabled: remoteControlEnabled === true, agentNetEnabled: agentNetEnabled === true, revokedControllers };
  }

  function captureWritable(): Check {
    const current = live();
    const permit = (deps.service() ?? unavailable()).authority.capture();
    return () => {
      if (active() !== current) unavailable();
      current.check();
      permit.check();
    };
  }

  type Peer = { assertAccess: Check; invoke: ReturnType<typeof remoteAgentInvoker>; poller: RemoteAgentPoller };
  const peers = new WeakMap<Link, Map<string, Peer>>();
  function peerOf(device: string): Peer {
    const current = link();
    const known = peers.get(current) ?? new Map<string, Peer>();
    peers.set(current, known);
    const cached = known.get(device);
    if (cached) {
      try { cached.assertAccess(); return cached; } catch { known.delete(device); }
    }
    const admitted = current.captureRemoteAgentAccess(device);
    const assertAccess = () => { if (deps.link() !== current) unavailable(); admitted(); };
    const invoke = remoteAgentInvoker(device, (peer, channel, args, options) => current.invokeRemoteAgent(peer, channel, args, {
      beforeDispatch() { assertAccess(); options?.preSend?.(); options?.beforeDispatch?.(); },
      ...(options?.cancelBeforeWrite ? { cancelBeforeWrite: options.cancelBeforeWrite } : {}),
    }));
    const entry = { assertAccess, invoke, poller: new RemoteAgentPoller(invoke, log) };
    known.set(device, entry);
    return entry;
  }

  function connect(device: string, check?: Check) {
    const { invoke, poller } = peerOf(device);
    if (!check) return { invoke, poller };
    const checked: typeof invoke = (args, options) => {
      check();
      return invoke(args, { ...options, beforeDispatch() { check(); options?.beforeDispatch?.(); } });
    };
    return { invoke: checked, poller };
  }

  const routes = () => active()?.vault.routeView ?? null;
  const linked = (shareId: string) => live().vault.linkedView.hosts(shareId);
  const relayGroup = () => deps.groupOwner()?.shareGroupGuestRelay() ?? null;

  const group = createHostShareGroupGuestRuntime({
    group: relayGroup,
    admit() { if (deps.lists.isProfileHeld() || !active()?.writable()) unavailable(); },
    selfDeviceId: deps.selfDeviceId,
    connect,
    ...(deps.refreshModelCatalog ? { refreshModelCatalog: deps.refreshModelCatalog } : {}),
    invokeMemberAccountCheck: async (device, channel, args, check) => {
      const reply = await link().invokeRemoteAgent(device, channel, args, { beforeDispatch: check, noResultCache: true });
      return reply.ok ? { ok: true, result: reply.result } : { ok: false, error: reply.error?.message ?? 'unavailable' };
    },
  });

  const executor = createHostShareExecutorGuest({
    device: deps.device, policyRevision: deps.policyRevision, settings, providerAllowed: deps.providerAllowed, serverApi: deps.serverApi,
    endpoint: deps.lists.endpoint, ownerScope: activeOwnerScopeKey, shareOwner: deps.lists.shareOwnerKey,
    controlEpoch, providerEpoch: deps.providerEpoch,
    running: async () => await deps.groupOwner()?.readRunningTurns() ?? null,
    roster: () => active()?.command.lifecycle.rawOwned()?.complete() ?? null,
    routes, linked, runtimeKey: () => active()?.command.lifecycle.runtimeKey() ?? null,
    journal: () => deps.guests()?.journal() ?? null,
    async importUsage(work) {
      const receipt = await (deps.service() ?? unavailable()).usage.transact<void>(async (store, tx) => {
        await work(store, tx.check);
        await store.flush();
      });
      receipt.reply();
    },
    fastPolicies: groupFastPolicyStore,
    fastPolicyChanged: () => {
      const told = deps.groupOwner()?.shareGroup()?.notifyFastPolicyChanged() ?? Promise.reject(new Error('The provider group is not ready'));
      void told.catch(() => { log.warn('fast policy notice failed'); });
    },
    encrypted: null,
    readProviders: deps.readProviders, models: deps.models, connect,
    files: () => ({
      members: ownerScopedUserDataPath('provider-share-standby-members.json'), usage: ownerScopedUserDataPath('provider-share-standby-usage.json'),
    }),
    session: deps.session, captureWritable,
    revokeGuest: peer => link().revokeProviderShareGuests(id => id === peer, { purge: false }),
    async purgeGuest(peer, reapproved, guard) {
      guard.check();
      await link().revokeProviderShareGuests(id => id === peer, { purge: true, preservePendingOpen: reapproved });
      guard.check();
    },
  });

  async function fastPolicyFor(providerId: string, check: Check): Promise<RemoteAgentFastPolicy | undefined> {
    if (!deps.fastPolicyRequired(providerId)) return undefined;
    const writable = captureWritable();
    const { revision, allowFast } = await groupFastPolicyStore.prepare(providerId, deps.readGroup(providerId)?.allowFast !== false, [],
      () => { check(); writable(); });
    check();
    return { group: providerId, revision, allowFast };
  }

  const direct = createHostShareDirectGuest({
    device: deps.device, captureOwner: () => live().command.owner.capture(), policyRevision: deps.policyRevision, settings,
    readGroup: deps.readGroup, relay: () => (relayGroup() ? group.groupRelay : null),
    providerAllowed: deps.shareAllowed, delegatedExecution: deps.models.allowsDelegatedExecution,
    delegation: {
      authorize: (...args) => session().delegation.authorize(...args),
      revoke: (...args) => session().delegation.revoke(...args),
    },
    revokeUnsourced: executor.revokeUnsourced, retryUsage: executor.retryUsage,
    sharing: { route: () => false, linked: () => false },
    roster: {
      readSequence: providerShareOwnedReadSequence,
      refresh: reason => live().command.lifecycle.refresh(reason),
      lastReadFinished: () => active()?.command.lifecycle.lastReadFinished() ?? 0,
      complete: () => active()?.command.lifecycle.complete() ?? null,
    },
    fastPolicy: {
      forGrant: (providerId, guard) => fastPolicyFor(providerId, guard.check),
      async bind({ group: providerId, deviceId, sessionId, providerShareGuest }, guard) {
        const policy = await fastPolicyFor(providerId, guard.check);
        if (!policy) return;
        const { invoke } = connect(deviceId, guard.check);
        if (!parseRemoteAgentCaps(await invoke([{ op: 'caps' }])).subscriptionFastPolicy) {
          throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update this computer to enforce the subscription Fast policy');
        }
        await invoke([{ op: 'fast-policy', ...policy, binding: { sessionId, providerShareGuest } }]);
        guard.check();
      },
    },
    async invokeDevice(device, channel, args, guard) {
      const check = () => { guard.signal.throwIfAborted(); guard.check(); };
      check();
      const reply = await link().invokeRemoteAgent(device, channel, args, { beforeDispatch: check, noResultCache: true });
      check();
      return reply.ok ? reply.result : null;
    },
    availableAgents: () => REMOTE_AGENT_KINDS.filter(deps.agentAvailable),
    issueSwitch: (...args) => deps.runHost()?.issueDirectGroupSwitchToken(...args) ?? null,
    guests: deps.guests,
    delegationSession: () => deps.session()?.lease.delegation ?? null,
  });

  const offBoundary = deps.onBoundary(() => { void direct.refresh(); });

  return {
    group, executor, direct,
    createDelegationSession: createHostShareOwnerDelegationFactory({
      factories: { createDelegation: createHostShareDelegation, createLease: createHostShareLease }, sources: executor.factory,
    }),
    async close() {
      offBoundary();
      group.invalidate();
      executor.close();
      await direct.close();
    },
  };
}

export type HostShareCutoverExecution = ReturnType<typeof createHostShareCutoverExecution>;
