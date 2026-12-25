import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import {
  createProviderShareAvailabilityGate,
  type ProviderShareAvailabilityEvidence,
} from '../agent/wave4/providerShareAvailabilityGateCore.js';
import {
  createProviderShareAvailabilitySync,
  type ProviderShareAvailabilitySyncSources,
} from '../agent/wave4/providerShareAvailabilitySyncCore.js';
import { composeHostShareLocal, pinShareLocal, type ProviderShareLocalPorts } from '../agent/wave4/providerShareCommandRoutesCore.js';
import { parseProviderSharePeer } from '@cindy/device-link';
import { providerShareOwnedReadSequence } from '../agent/provider-share-owned.js';
import { createProviderShareReconnectGate } from '../agent/wave4/providerShareReconnectGateCore.js';
import {
  createProviderShareQuotaAccountLocal,
  type ProviderShareQuotaAccountLocalSources,
} from '../agent/wave4/providerShareQuotaAccountLocalCore.js';
import {
  createProviderShareReshareLocal,
  type ProviderShareReshareLocalSources,
} from '../agent/wave4/providerShareReshareLocalCore.js';
import { createShareWriteAuthority, type ShareWriteAuthoritySources } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import { createHostProviderShareGuestLocal, type HostProviderShareGuestLocalDeps } from './provider-share-guest-local.js';
import { bindHostShareGuestReceive, createGuestReceiptNetwork } from './provider-share-guest-receive.js';
import { createHostGuestShareReads, type HostGuestShareReadsDeps } from './provider-share-guest-read.js';
import { createHostShareLifecycle, type HostShareLifecycleSources } from './provider-share-lifecycle.js';
import { createHostProviderShareLocalPolicy, type HostProviderShareLocalPolicyDeps } from './provider-share-local-policy.js';
import { createHostProviderShareOwnerLocal, type HostProviderShareOwnerLocalDeps } from './provider-share-owner-local.js';
import { createHostProviderShareOwnerWrite, type HostProviderShareOwnerWriteDeps } from './provider-share-owner-write.js';

export const HOST_PROVIDER_SHARE_COMMAND_NOTES = {
  dormant: '第 7 单前置的休眠合装：不进 hostIpcEntries、不注册通道、不被生产模块加载。最后由 D7 把 local 并入 providerGuestCatalog 的 sources.local，与分组命令一起接入。',
  oneRuntime: '属主列表、已收分享和分享目录每个属主代次只有一份（生命周期 live()），访问器、来宾本地端口和分组运行时都读它；代次一换，统一写权的分享作用域（runtimeKey）随之改变，此前捕获的写全部失效。',
  oneAuthority: '所有子端口的 assertCurrent 和 captureOwner 都来自同一份 createShareWriteAuthority；captureOwner 同时核对桌面的属主管理作用域。交给目录的 local 再经 pinShareLocal 按操作钉住一份授权，运行时换代后在途操作不会被新代次重新授权。',
  g1: '可用性同步经 G1 闸门分类：路由库是合装的 agentNet（与 owner-write 的别名缺失防护读同一份），列表来源是生命周期在用代次的 listSource（4c-2 authoritySource），执行者证明归 6c/O4 由调用方注入；缺路由库或执行者证明时 availability.start 返回 false，不启动同步、不发布。',
  aliasGuard: 'owner-write 与 G1 共用一份 agentNet：对象没有别名但所在分享在本机有 Agent-Net 宿主路由时，owner-write 拒绝而不回落服务器旧路由（O1，#23294），G1 也按 route 拦下这条分享的旧路由可用性；两边也共用生命周期的 listSource，列表来源不是旧路由时 owner-write 同样不回落、G1 同样不发布，不会一边当 Agent-Net、一边当旧路由。',
  guestRead: '来宾只读端口（#23191 的 createHostGuestShareReads）读同一份 access.receivedShares，writable、assertCurrent 都取统一写权；invokeShare 由调用方注入，没有时只读动作照常，需要调用对方的 insights 由共享 Core 自己报不可用。',
  availabilityWrites: '可用性发布和用量导入也走统一写权：读分享时记下当时的代次，每个请求发出前重新捕获授权并核对仍是同一代次；代次一换就重启同步，结束旧代次的循环。已经发出的单个请求无法撤回，只保证之后的请求不再用旧代次的分享。',
  catalogGuest: '目录（providerGuestCatalog，#23128）目前仍自建一份按文档启停的已收分享；第 7 单接入时改为读这里的 access.receivedShares，需和 D8 一起改，在那之前两份并存。',
  reconnect: '导出的 lifecycle 是过了重连闸门的来宾视图（providerShareReconnectGateCore）：中继断开到重连后第一次完整读取属主列表之间，来宾准入全部拒绝。属主本地端口仍用内部 lifecycle，跨重连有效。重连时主动重启可用性同步并立即刷新已收分享，不等换代或下一次轮询。',
  groupPorts: 'group 给 D4 的分组运行时：receivedShares、shareDirectory 每次调用都钉住当时的代次（代次换了抛 PRECONDITION_FAILED「Provider share scope changed」，state() 返回 unavailable）；shareChanged 在分组配置变化后让可用性重新分类。分组侧转分享执行者（清理、移出失效成员、记录共享主机，含 kick）由 assembly/provider-group-reshare.ts 提供，第 7 单接入；notifyShareCatalogChanged 和执行授权仍归 6b/6c（D5），第 7 单原样传入。',
} as const;

type AuthorityInputs = Pick<ShareWriteAuthoritySources, 'lease' | 'leaseProfile' | 'deliveryScope'>;

export interface HostProviderShareCommandDeps {
  lifecycle: Omit<HostShareLifecycleSources, 'startReceived'>;
  authority: AuthorityInputs;
  guestNetwork?: ReturnType<typeof createGuestReceiptNetwork>;
  ownerView?: Omit<HostProviderShareOwnerLocalDeps, 'captureOwner' | 'assertCurrent'>;
  agentNet?: NonNullable<HostProviderShareOwnerWriteDeps['agentNet']>;
  ownerWrite?: Omit<HostProviderShareOwnerWriteDeps,
    'lifecycle' | 'lists' | 'profileHoldGeneration' | 'agentNet' | 'listSource' | 'captureOwner' | 'assertCurrent'>;
  policy?: Omit<HostProviderShareLocalPolicyDeps, 'captureOwner' | 'assertCurrent'>;
  guestRequest?: Omit<HostProviderShareGuestLocalDeps,
    'receivedShares' | 'serverApi' | 'endpoint' | 'encryptedSharing' | 'holdGeneration' | 'writable' | 'assertCurrent'>;
  reshare?: Omit<ProviderShareReshareLocalSources, 'assertCurrent'>;
  quota?: Omit<ProviderShareQuotaAccountLocalSources, 'assertCurrent'>;
  guestRead?: Pick<HostGuestShareReadsDeps, 'invokeShare'>;
  availability?: Omit<ProviderShareAvailabilitySyncSources, 'agentNet' | 'shares'> & {
    evidence: Pick<ProviderShareAvailabilityEvidence, 'executorProof'>;
  };
  relay: { online(): boolean; onChanged(listener: () => void): () => void };
}

export function createHostProviderShareCommand(deps: HostProviderShareCommandDeps) {
  const { lists, owned } = deps.lifecycle;
  const lifecycle = createHostShareLifecycle({ ...deps.lifecycle, startReceived: true });
  const access = createHostShareAccess({ live: lifecycle.live, onRuntimeChanged: lifecycle.onRuntimeChanged });
  const authority = createShareWriteAuthority({
    ...deps.authority,
    ownerStamp: lists.ownerPushStamp,
    shareScope: lifecycle.runtimeKey,
    holdGeneration: owned.profileHoldGeneration,
    policyGeneration: lists.sharingPolicyGeneration,
    isAuthenticated: lists.isAuthenticated,
    isBoundaryPending: lists.isBoundaryPending,
    isProfileHeld: lists.isProfileHeld,
  });
  const assertCurrent = () => authority.assertCurrent();
  const captureOwner = () => {
    const management = captureProviderManagementScope(lists.ownerScopeKey);
    const grant = authority.capture();
    return () => { management(); grant.check(); };
  };
  const writable = () => authority.assertCurrent();
  const guestNetwork = deps.guestNetwork ?? createGuestReceiptNetwork(lists.serverApi);
  const guestRequest = deps.guestRequest && createHostProviderShareGuestLocal({
    ...deps.guestRequest,
    receivedShares: access.receivedShares,
    serverApi: guestNetwork.serverApi,
    endpoint: lists.endpoint,
    encryptedSharing: lists.encryptedSharing,
    holdGeneration: owned.profileHoldGeneration,
    writable,
    assertCurrent,
  });

  const ports: ProviderShareLocalPorts = {
    ...(deps.ownerView ? { 'owner-view': createHostProviderShareOwnerLocal({ ...deps.ownerView, captureOwner, assertCurrent }) } : {}),
    ...(deps.ownerWrite ? {
      'owner-write': createHostProviderShareOwnerWrite({
        ...deps.ownerWrite, lifecycle, lists, profileHoldGeneration: owned.profileHoldGeneration, captureOwner, assertCurrent,
        ...(deps.agentNet ? { agentNet: deps.agentNet } : {}),
        listSource: shareId => lifecycle.listSource(shareId),
      }),
    } : {}),
    ...(deps.policy ? { policy: createHostProviderShareLocalPolicy({ ...deps.policy, captureOwner, assertCurrent }) } : {}),
    ...(guestRequest ? { 'guest-request': guestRequest } : {}),
    ...(deps.reshare ? { reshare: createProviderShareReshareLocal({ ...deps.reshare, assertCurrent }) } : {}),
    ...(deps.quota ? { quota: createProviderShareQuotaAccountLocal({ ...deps.quota, assertCurrent }) } : {}),
    ...(deps.guestRead ? {
      'guest-read': createHostGuestShareReads({ ...deps.guestRead, receivedShares: access.receivedShares, writable, assertCurrent }),
    } : {}),
  };
  let stopped = false;
  const pin = () => authority.capture();
  const local = pinShareLocal(composeHostShareLocal(ports), pin);
  const guestReceive = bindHostShareGuestReceive(guestRequest && {
    local: controller => pinShareLocal(guestRequest.receive(controller), pin),
    receipts: guestNetwork.receipts,
    captureReceipt() {
      const grant = pin();
      const hold = owned.profileHoldGeneration();
      return () => {
        if (stopped || !authority.receiptScoped || owned.profileHoldGeneration() === hold) return false;
        grant.receipt();
        return true;
      };
    },
    ownerStamp: lists.ownerPushStamp,
  });

  const availabilityDeps = deps.availability;
  const agentNet = deps.agentNet;
  const gate = createProviderShareAvailabilityGate({
    ...(agentNet ? { routes: () => agentNet } : {}),
    listSource: shareId => lifecycle.listSource(shareId),
    ...(availabilityDeps?.evidence.executorProof ? { executorProof: availabilityDeps.evidence.executorProof } : {}),
  });
  let classified: string | null = null;
  const fenced = <A extends unknown[]>(run: (...args: A) => Promise<void>) => async (...args: A) => {
    const grant = authority.capture(() => {
      if (!classified || lifecycle.runtimeKey() !== classified) throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
    });
    await grant.precise(() => run(...args));
  };
  const availabilityUsage = availabilityDeps?.usage;
  const sync = availabilityDeps && createProviderShareAvailabilitySync({
    ...availabilityDeps,
    shares: () => {
      classified = lifecycle.runtimeKey();
      return access.ownedShares() ?? [];
    },
    agentNet: gate,
    publish: availabilityDeps.publish && fenced(availabilityDeps.publish),
    usage: availabilityUsage && { flush: fenced(() => availabilityUsage.flush()), import: fenced((id: string) => availabilityUsage.import(id)) },
  });
  const restartSync = () => {
    if (!sync?.running()) return;
    sync.stop();
    sync.start();
    sync.sharesChanged();
  };
  const reconnect = createProviderShareReconnectGate(lifecycle, {
    online: () => deps.relay.online(),
    onOnlineChanged: listener => deps.relay.onChanged(listener),
    readSequence: providerShareOwnedReadSequence,
    abortGuests: () => deps.lifecycle.effects.abortControllers(peer => parseProviderSharePeer(peer)?.role === 'guest'),
    reconnected() {
      restartSync();
      try {
        void access.receivedShares()?.requests().refresh('reconnect').catch(() => undefined);
      } catch { }
    },
  });
  const guestLifecycle = reconnect.view(lifecycle);
  const detach = [
    access.onOwnedChanged(() => sync?.sharesChanged()),
    lifecycle.onRuntimeChanged(restartSync),
  ];

  return {
    lifecycle: guestLifecycle,
    reconnect: { open: reconnect.open },
    access,
    authority,
    ownerStamp: lists.ownerPushStamp,
    local,
    guestReceive,
    routes: Object.freeze(Object.keys(ports)),
    owner: { capture: captureOwner, assertCurrent },
    availability: {
      gate,
      running: () => sync?.running() ?? false,
      start() {
        if (stopped || !sync || !gate.complete()) return false;
        sync.start();
        sync.sharesChanged();
        return true;
      },
      stop: () => sync?.stop(),
      unsupported: () => sync?.unsupported() ?? [],
      idle: () => sync?.idle() ?? Promise.resolve(),
    },
    group: {
      receivedShares: access.receivedShares,
      shareDirectory: access.shareDirectory,
      ownedShares: access.ownedShares,
      onReceivedChanged: access.onReceivedChanged,
      onOwnedChanged: access.onOwnedChanged,
      shareChanged: (providerId?: string) => sync?.policyChanged(providerId),
    },
    start() {
      if (stopped) throw new Error('Provider share command has stopped');
      return lifecycle.start();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      authority.close();
      reconnect.stop();
      sync?.stop();
      for (const off of detach.splice(0)) off();
      await lifecycle.stop();
    },
  };
}

export type HostProviderShareCommand = ReturnType<typeof createHostProviderShareCommand>;
export type HostShareGroupPorts = HostProviderShareCommand['group'];
