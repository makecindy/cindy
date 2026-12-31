import { ownedLegacyList, providerShareListVaultAgentNet } from '../agent/wave4/providerShareListMergeCore.js';
import { withOwnerPost } from './provider-share-actions.js';
import { createHostProviderShareOwnerWriteApi, hostProviderShareOwnerRuntime } from '../agent/wave4/providerShareOwnerWriteHostCore.js';
import type { HostShareUsageLedger } from './provider-share-usage.js';
import { assembleShareService, type ShareAssemblyInputs, type ServiceWriter, type AccountGrant, type BoundGuests, type ConnectedGuests } from './provider-share-wiring.js';
import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.js';
import { onPluginHarnessActivity } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import {
  createProviderShareCustodyService,
  PROVIDER_SHARE_CUSTODY_ERROR_CODES,
  resolveLocalCustodyGroupMemberProviderIds,
  type ProviderShareCustodyPorts,
} from '../../../desktop/src/main/device-link/providerShareCustodyCore.js';
import type { ProviderShareHostReadinessPorts } from '../../../desktop/src/main/device-link/providerShareOwnerWriteCore.js';
import { onProviderShareUsageRecorded } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { onProviderPartyUsageRecorded } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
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
import { createProviderShareCustodyLocal } from '../agent/wave4/providerShareCustodyLocalCore.js';
import type { createHostServerApi } from '../server-api.js';
import { parseProviderSharePeer } from '@cindy/device-link';
import { providerShareOwnedReadSequence } from '../agent/provider-share-owned.js';
import { createProviderShareReconnectGate, type ReconnectGateTimers } from '../agent/wave4/providerShareReconnectGateCore.js';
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

type OwnerLocal = NonNullable<ProviderShareLocalPorts['owner-write']>;
type OwnerInput = HostProviderShareOwnerWriteDeps;
type Post = Parameters<typeof withOwnerPost>[0];
type Handle = NonNullable<ReturnType<Post['owner']>>;
type ShareLocal = ReturnType<typeof composeHostShareLocal>;
const WITHDRAWALS = new Set(['revoke-link', 'reject', 'set-member']);
type OwnerGate = {
  local(port: OwnerLocal): OwnerLocal;
  lifecycle(source: OwnerInput['lifecycle']): OwnerInput['lifecycle'];
  requestView: Post['view'];
  memberNotes: NonNullable<OwnerInput['memberNotes']>;
  approvalWindows: NonNullable<OwnerInput['approvalWindows']>;
  reshares: NonNullable<ProviderShareReshareLocalSources['reshares']>;
  abortRuns?: ProviderShareReshareLocalSources['abortRuns'];
};
interface Management {
  gate: OwnerGate;
  onPending: Post['onPending'];
  create(input: {
    owner(): ReturnType<typeof hostProviderShareOwnerRuntime> | null;
    api: ReturnType<typeof createHostProviderShareOwnerWriteApi>;
    agentNet?: OwnerInput['agentNet'];
    ownerLinks?: Parameters<Parameters<typeof withOwnerPost>[1]>[1]['link'];
    link?: OwnerInput['link'];
    forceV1ForProvider?: OwnerInput['forceV1ForProvider'];
    forceLegacyProvider?: OwnerInput['forceLegacyProvider'];
    memberNotes: OwnerGate['memberNotes']; approvalWindows: OwnerGate['approvalWindows'];
    captureOwner(): () => void; assertCurrent(): void; listSource: NonNullable<OwnerInput['listSource']>;
  }): OwnerLocal;
}

export interface HostProviderShareCustodyDeps {
  isOrgMember(): boolean;
  authEndpoint(): string;
  serverApi: ReturnType<typeof createHostServerApi>;
  readiness: Omit<ProviderShareHostReadinessPorts, 'requireRunning'>;
  deviceName(): string;
  readProviderGroup?(providerId: string): ProviderGroupConfig | null;
  readLocalGroupMemberProviderIds?: ProviderShareCustodyPorts['readLocalGroupMemberProviderIds'];
  resolveConsoleUrl(consoleUrlPath: string): Promise<string | null>;
  ownedChanged(): void;
  timers?: Pick<ProviderShareCustodyPorts, 'scheduleTimer' | 'cancelTimer' | 'random'>;
  warn?(message: string, detail?: Record<string, unknown>): void;
}

export interface HostProviderShareCommandDeps {
  lifecycle: Omit<HostShareLifecycleSources, 'startReceived'>;
  authority: AuthorityInputs;
  guestNetwork?: ReturnType<typeof createGuestReceiptNetwork>;
  services?: { guestNetwork?: ReturnType<typeof createGuestReceiptNetwork>; guests?: BoundGuests; connect?(view: ConnectedGuests): void; recoverAfterAbort?(): Promise<boolean>; management?: Management & Pick<Post, 'vault' | 'refresh'>; routes?: Post['vault']['routeView']; instance: number; authority: ReturnType<typeof createShareWriteAuthority>; usage: HostShareUsageLedger };
  ownerView?: Omit<HostProviderShareOwnerLocalDeps, 'captureOwner' | 'assertCurrent'>;
  agentNet?: NonNullable<HostProviderShareOwnerWriteDeps['agentNet']>;
  ownerWrite?: Omit<HostProviderShareOwnerWriteDeps,
    'lifecycle' | 'lists' | 'profileHoldGeneration' | 'agentNet' | 'listSource' | 'captureOwner' | 'assertCurrent'>
    & { beforeCreate?(providerId: string, loadRoute: () => Promise<void>): Promise<void> };
  policy?: Omit<HostProviderShareLocalPolicyDeps, 'captureOwner' | 'assertCurrent'>;
  guestRequest?: Omit<HostProviderShareGuestLocalDeps,
    'receivedShares' | 'serverApi' | 'endpoint' | 'encryptedSharing' | 'holdGeneration' | 'writable' | 'assertCurrent'>;
  reshare?: Omit<ProviderShareReshareLocalSources, 'assertCurrent'>;
  custody?: HostProviderShareCustodyDeps;
  quota?: Omit<ProviderShareQuotaAccountLocalSources, 'assertCurrent'>;
  guestRead?: Pick<HostGuestShareReadsDeps, 'invokeShare'>;
  availability?: Omit<ProviderShareAvailabilitySyncSources, 'agentNet' | 'shares' | 'publish'> & {
    publish?(shares: Parameters<NonNullable<ProviderShareAvailabilitySyncSources['publish']>>[0], ended: AbortSignal): Promise<void>;
    evidence: Pick<ProviderShareAvailabilityEvidence, 'executorProof'>;
  };
  relay: {
    online(): boolean;
    onChanged(listener: () => void): () => void;
    timers?: ReconnectGateTimers;
    warn?(message: string, details?: Record<string, unknown>): void;
  };
}

const boundLedgers = new WeakMap<SharedAuthority, HostShareUsageLedger>();

export function createHostProviderShareCommand(deps: HostProviderShareCommandDeps) {
  let stopped = false;
  const { lists, owned } = deps.lifecycle;
  const services = deps.services;
  if (services !== undefined && (!services?.authority?.receiptScoped || !services.usage || boundLedgers.get(services.authority) !== services.usage)) {
    throwIpcError('PRECONDITION_FAILED', 'Share authority and usage must be supplied together');
  }
  if (services) boundLedgers.delete(services.authority);
  const lifecycle = createHostShareLifecycle({ ...deps.lifecycle, startReceived: true }, services);
  const access = createHostShareAccess({ live: lifecycle.live, onRuntimeChanged: lifecycle.onRuntimeChanged });
  const authority = services?.authority ?? createShareWriteAuthority({
    ...deps.authority,
    ownerStamp: lists.ownerPushStamp,
    shareScope: lifecycle.runtimeKey,
    holdGeneration: owned.profileHoldGeneration,
    policyGeneration: lists.sharingPolicyGeneration,
    isAuthenticated: lists.isAuthenticated,
    isBoundaryPending: lists.isBoundaryPending,
    isProfileHeld: lists.isProfileHeld,
  });
  function assertCurrent() {
    if (services && stopped) throwIpcError('PRECONDITION_FAILED', 'Share command stopped');
    authority.assertCurrent();
  }
  const captureOwner = () => {
    if (services) assertCurrent();
    const management = captureProviderManagementScope(lists.ownerScopeKey);
    const grant = authority.capture();
    return () => { management(); grant.check(); };
  };
  const staleOwned = (): never => throwIpcError('PRECONDITION_FAILED', 'Fresh owner list unavailable');
  async function freshRead<T extends { readonly sequence: number }>(check: () => void, read: () => T | null): Promise<T | null> {
    const mark = providerShareOwnedReadSequence();
    await lifecycle.refresh('management');
    check();
    let raw = read();
    if (raw && raw.sequence <= mark) {
      await lifecycle.refresh('management');
      check();
      raw = read();
    }
    return raw && raw.sequence > mark ? raw : null;
  }
  async function freshOwned(check: () => void) {
    const raw = await freshRead(check, lifecycle.rawOwned);
    return () => { if (!raw?.complete() || !lifecycle.complete()) staleOwned(); };
  }
  const freshReachable = async (check: () => void) => await freshRead(check, lifecycle.reachableOwned) ?? staleOwned();
  const writable = () => authority.assertCurrent();
  const guestNetwork = services?.guestNetwork ?? deps.guestNetwork ?? createGuestReceiptNetwork(lists.serverApi);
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

  const custodyDeps = deps.custody;
  const custodyControllers = new Set<AbortController>();
  const custodyScopeKey = () => JSON.stringify([
    lists.ownerScopeKey(),
    lists.ownerLifetime(),
    lists.authRealm(),
    custodyDeps!.authEndpoint(),
    owned.selfDeviceId() ?? '',
    owned.profileHoldGeneration(),
  ]);
  const custodyRequest = async (
    path: string,
    init: { method: 'GET' | 'PUT'; body?: unknown; timeoutMs: number; logLabel: string },
  ): Promise<unknown> => {
    assertCurrent();
    const grant = authority.capture();
    const scope = custodyScopeKey();
    const baseUrl = custodyDeps!.authEndpoint();
    const scopeChanged = () => throwIpcError('PRECONDITION_FAILED', 'Provider share custody scope changed');
    const checkHop = () => {
      if (stopped) scopeChanged();
      assertCurrent();
      grant.check();
      if (!custodyDeps!.isOrgMember() || custodyScopeKey() !== scope || custodyDeps!.authEndpoint() !== baseUrl) {
        scopeChanged();
      }
    };
    checkHop();
    const controller = new AbortController();
    const abortIfStale = () => {
      if (controller.signal.aborted) return;
      try {
        checkHop();
      } catch (error) {
        controller.abort(error);
      }
    };
    custodyControllers.add(controller);
    const offBoundary = deps.lifecycle.onBoundary(abortIfStale);
    try {
      const result = await custodyDeps!.serverApi(path, {
        method: init.method,
        ...(init.body !== undefined ? { body: init.body } : {}),
        baseUrl: () => {
          checkHop();
          return baseUrl;
        },
        beforeHop: (hopBaseUrl) => {
          if (hopBaseUrl !== baseUrl) scopeChanged();
          checkHop();
        },
        beforeDispatch: checkHop,
        signal: controller.signal,
        timeoutMs: init.timeoutMs,
        cache: 'no-store',
        logLabel: init.logLabel,
        redactErrorDetails: true,
        allowedRedactedErrorCodes: [...PROVIDER_SHARE_CUSTODY_ERROR_CODES],
      });
      checkHop();
      return result;
    } finally {
      offBoundary();
      custodyControllers.delete(controller);
    }
  };
  const custodyService = custodyDeps && createProviderShareCustodyService({
    isOrgMember: custodyDeps.isOrgMember,
    isBoundaryPending: lists.isBoundaryPending,
    legacyAllowed: () => {
      try {
        if (services?.routes) return services.routes.allowsLegacy();
        if (deps.agentNet) return deps.agentNet.allowsLegacy();
        return true;
      } catch {
        return false;
      }
    },
    scopeKey: custodyScopeKey,
    readiness: { ...custodyDeps.readiness, requireRunning: assertCurrent },
    deviceName: custodyDeps.deviceName,
    fetchCustodyList: () => custodyRequest('/api/me/provider-shares/custody', {
      method: 'GET',
      timeoutMs: 15_000,
      logLabel: '/api/me/provider-shares/custody',
    }),
    putCustody: body => custodyRequest('/api/me/provider-shares/custody', {
      method: 'PUT',
      body,
      timeoutMs: 15_000,
      logLabel: '/api/me/provider-shares/custody',
    }),
    putQuota: (custodyId, snapshot) => custodyRequest(`/api/me/provider-shares/custody/${encodeURIComponent(custodyId)}/quota`, {
      method: 'PUT',
      body: snapshot,
      timeoutMs: 20_000,
      logLabel: '/api/me/provider-shares/custody/:custodyId/quota',
    }),
    readLocalQuotaAccounts: (providerId, options) => (
      deps.quota?.quota ? deps.quota.quota.accounts(providerId, options) : Promise.resolve([])
    ),
    ...(custodyDeps.readLocalGroupMemberProviderIds
      ? { readLocalGroupMemberProviderIds: custodyDeps.readLocalGroupMemberProviderIds }
      : custodyDeps.readProviderGroup
        ? {
            readLocalGroupMemberProviderIds: (providerId: string) =>
              resolveLocalCustodyGroupMemberProviderIds(providerId, custodyDeps.readProviderGroup!),
          }
        : {}),
    resolveConsoleUrl: custodyDeps.resolveConsoleUrl,
    markShareHostActive: () => { lifecycle.owner()?.markActive(); },
    refreshShareHost: reason => lifecycle.refresh(reason).catch(() => undefined),
    ownedChanged: custodyDeps.ownedChanged,
    ...(custodyDeps.timers?.scheduleTimer ? { scheduleTimer: custodyDeps.timers.scheduleTimer } : {}),
    ...(custodyDeps.timers?.cancelTimer ? { cancelTimer: custodyDeps.timers.cancelTimer } : {}),
    ...(custodyDeps.timers?.random ? { random: custodyDeps.timers.random } : {}),
    ...(custodyDeps.warn ? { logWarn: custodyDeps.warn } : {}),
  });
  const custodyLinkRouting = custodyService ? {
    forceV1ForProvider: (providerId: string, check: () => void) => custodyService.shouldForceV1(providerId, check),
    forceLegacyProvider: (providerId: string) => custodyService.isEverHosted(providerId),
  } : {};

  const ports: ProviderShareLocalPorts = {
    ...(deps.ownerView ? { 'owner-view': createHostProviderShareOwnerLocal({ ...deps.ownerView, captureOwner, assertCurrent }) } : {}),
    ...(deps.ownerWrite && !services?.management ? {
      'owner-write': createHostProviderShareOwnerWrite({
        ...deps.ownerWrite, lifecycle, lists, profileHoldGeneration: owned.profileHoldGeneration, captureOwner, assertCurrent,
        ...(deps.agentNet ? { agentNet: deps.agentNet } : {}),
        ...custodyLinkRouting,
        listSource: shareId => lifecycle.listSource(shareId),
      }),
    } : {}),
    ...(deps.policy ? { policy: createHostProviderShareLocalPolicy({ ...deps.policy, captureOwner, assertCurrent }) } : {}),
    ...(guestRequest ? { 'guest-request': guestRequest } : {}),
    ...(deps.reshare && !services?.management ? { reshare: createProviderShareReshareLocal({ ...deps.reshare, assertCurrent }) } : {}),
    ...(custodyService ? { custody: createProviderShareCustodyLocal({ custody: custodyService, assertCurrent }) } : {}),
    ...(deps.quota ? { quota: createProviderShareQuotaAccountLocal({ ...deps.quota, assertCurrent }) } : {}),
    ...(deps.guestRead ? {
      'guest-read': createHostGuestShareReads({ ...deps.guestRead, receivedShares: access.receivedShares, writable, assertCurrent }),
    } : {}),
  };
  let withdrawal: ShareLocal | undefined;
  const management = services?.management;
  if (management) {
    const { gate, vault, refresh, onPending } = management;
    if (deps.ownerWrite) {
      const guarded = gate.lifecycle(lifecycle);
      const config = deps.ownerWrite;
      const ownerWrites = (withdrawing: boolean) => gate.local((registration, action) => ({
        registration, assertCurrent,
        async prepare(raw, scope) {
          if (raw.action !== action || scope.registration !== registration
            || (withdrawing && action === 'set-member' && raw.status !== 'remove')) throwIpcError('INVALID_PARAMS', 'Invalid share action');
          scope.assertCurrent();
          const request = structuredClone(raw);
          let consumed = false;
          return { async commit(check) {
            if (consumed) throwIpcError('PRECONDITION_FAILED', 'Share request already used');
            consumed = true;
            check();
            let reached: Awaited<ReturnType<typeof freshReachable>> | undefined, partial: { live: Handle; owner: Handle } | undefined;
            const owner = () => {
              const live = guarded.owner();
              if (!live || !withdrawing) return live;
              if (partial?.live !== live) partial = { live, owner: { ...live, complete: () => reached?.shares() ?? null } };
              return partial.owner;
            };
            const run = async (owner: Post['owner'], routes?: Parameters<Parameters<typeof withOwnerPost>[1]>[1]) => {
              const api = createHostProviderShareOwnerWriteApi({
                ...lists, authEndpoint: config.authEndpoint, deviceId: owned.selfDeviceId, profileHoldGeneration: owned.profileHoldGeneration,
                owner, allowsLegacy: () => routes?.agentNet.allowsLegacy() === true,
              });
              const port = management.create({
                owner() { const current = owner(); return current && hostProviderShareOwnerRuntime(current); },
                api, agentNet: routes?.agentNet, ownerLinks: routes?.link, link: config.link,
                ...custodyLinkRouting,
                memberNotes: gate.memberNotes, approvalWindows: gate.approvalWindows,
                captureOwner, assertCurrent,
                listSource: withdrawing ? shareId => reached?.sourceOf(shareId) === ownedLegacyList(lists.endpoint()) ? 'legacy' : 'unknown'
                  : lifecycle.listSource,
              })(registration, action) ?? throwIpcError('INVALID_PARAMS', 'Unsupported owner command');
              const prepared = await port.prepare(request, scope);
              return 'commit' in prepared ? prepared.commit(check) : prepared.result;
            };
            if (action === 'set-member-note') return run(guarded.owner);
            if (action === 'create-link') {
              const providerId = String(request.providerId);
              await config.beforeCreate?.(providerId, async () => { await custodyService?.shouldForceV1(providerId, check); });
              check();
            }
            return withOwnerPost({
              action, check, owner, view: () => gate.requestView(), vault, onPending, refresh,
              async fresh() {
                if (!withdrawing) return freshOwned(check);
                const read = reached = await freshReachable(check);
                return () => { if (!read.shares()) staleOwned(); };
              },
            }, run);
          } };
        },
      }));
      ports['owner-write'] = ownerWrites(false);
      const withdrawals = ownerWrites(true);
      withdrawal = (registration, action) => WITHDRAWALS.has(action) ? withdrawals(registration, action) : undefined;
    }
    ports.reshare = gate.local(createProviderShareReshareLocal({
      ...deps.reshare, reshares: gate.reshares, abortRuns: gate.abortRuns, assertCurrent,
    }));
  }
  const pin = () => {
    if (services) assertCurrent();
    return authority.capture();
  };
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
  const agentNet = services?.routes ?? deps.agentNet;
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
  const availabilityUsage = availabilityDeps?.usage, availabilityPublish = availabilityDeps?.publish;
  const ended = new AbortController();
  const sync = availabilityDeps && createProviderShareAvailabilitySync({
    ...availabilityDeps,
    shares: () => {
      classified = lifecycle.runtimeKey();
      return access.ownedShares() ?? [];
    },
    agentNet: gate,
    publish: availabilityPublish && fenced(shares => availabilityPublish(shares, ended.signal)),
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
    ...(deps.relay.timers ? { timers: deps.relay.timers } : {}),
    ...(deps.relay.warn ? { warn: deps.relay.warn } : {}),
    reconnected() {
      restartSync();
      try {
        void access.receivedShares()?.requests().refresh('reconnect').catch(() => undefined);
      } catch { }
    },
    onAbortSettled() {
      if (stopped) return;
      void services?.recoverAfterAbort?.().catch(() => undefined);
    },
  });
  const connected = reconnect.view(lifecycle);
  services?.connect?.(connected);
  const view = () => stopped ? undefined : services?.guests?.admission.view;
  const missingRuntime = (): never => throwIpcError('PRECONDITION_FAILED', 'Share guest runtime unavailable');
  const guestLifecycle = services ? {
    ...connected,
    guestAccess: peer => view()?.guestAccess(peer) ?? { denied: 'host-not-running' as const },
    captureGuest: peer => (view() ?? missingRuntime()).captureGuest(peer),
    captureExecutionGuest: peer => (view() ?? missingRuntime()).captureExecutionGuest(peer),
    accessStamp: () => view()?.accessStamp() ?? null,
  } satisfies typeof connected : connected;
  let custodyStarted = false;
  let lastCustodyRuntimeKey: string | null = null;
  let custodyActivitySubs: Array<() => void> = [];
  const stopCustodyActivity = () => {
    for (const unsubscribe of custodyActivitySubs.splice(0)) {
      try { unsubscribe(); } catch { }
    }
  };
  const startCustodyActivity = () => {
    stopCustodyActivity();
    if (!custodyService) return;
    const subs: Array<() => void> = [];
    for (const register of [
      () => onProviderPartyUsageRecorded(providerId => custodyService.recordActivity(providerId)),
      () => onProviderShareUsageRecorded(providerId => custodyService.recordActivity(providerId)),
      () => onPluginHarnessActivity(engineKey => custodyService.recordActivity(engineKey)),
    ]) {
      try {
        const off = register();
        if (typeof off === 'function') subs.push(off);
      } catch { }
    }
    custodyActivitySubs = subs;
  };
  const syncCustodyLifecycle = () => {
    if (!custodyService || stopped || !custodyStarted) return;
    const runtimeKey = lifecycle.runtimeKey();
    if (!runtimeKey) {
      lastCustodyRuntimeKey = null;
      stopCustodyActivity();
      custodyService.stop();
      return;
    }
    if (runtimeKey === lastCustodyRuntimeKey) return;
    lastCustodyRuntimeKey = runtimeKey;
    startCustodyActivity();
    custodyService.start();
  };
  const detach = [
    access.onOwnedChanged(() => sync?.sharesChanged()),
    lifecycle.onRuntimeChanged(() => {
      restartSync();
      syncCustodyLifecycle();
    }),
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
    withdrawal: withdrawal && pinShareLocal(withdrawal, pin),
    owner: { capture: captureOwner, assertCurrent,
      async list() {
        const { shares, sourceOf, confirmed } = await freshReachable(assertCurrent);
        return { shares: shares() ?? staleOwned(), sourceOf, confirmed };
      },
      forcesLegacy: (providerId: string) => custodyService?.isEverHosted(providerId) === true },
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
      custodyStarted = true;
      return lifecycle.start().then(() => {
        syncCustodyLifecycle();
      });
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      custodyStarted = false;
      lastCustodyRuntimeKey = null;
      stopCustodyActivity();
      for (const controller of custodyControllers) {
        if (!controller.signal.aborted) {
          controller.abort(new Error('Share command stopped'));
        }
      }
      custodyControllers.clear();
      custodyService?.stop();
      if (!services) authority.close();
      reconnect.stop();
      sync?.stop();
      ended.abort();
      for (const off of detach.splice(0)) off();
      try { await lifecycle.stop(); } finally { await sync?.idle(); }
    },
  };
}

export type HostProviderShareCommand = ReturnType<typeof createHostProviderShareCommand>;
export type HostShareGroupPorts = HostProviderShareCommand['group'];

type SharedAuthority = ReturnType<typeof createShareWriteAuthority>;
type ShareLists = HostProviderShareCommandDeps['lifecycle']['lists'];
type ShareDevice = HostProviderShareCommandDeps['lifecycle']['owned'];

type Policy = Pick<HostProviderShareCommandDeps, 'policy' | 'quota'>;
type Dispatch = typeof import('../agent/wave4/providerShareProofDispatchCore.js').createShareProofDispatch;
type Proof = ReturnType<Dispatch> & { evidence: Required<Pick<ProviderShareAvailabilityEvidence, 'executorProof'>> };
interface CrossInput {
  epoch(): string | null;
  userDataDir: string;
  writable(): void;
  serverApi: ShareLists['serverApi'];
  holdGeneration(): number;
  onScopeChange(listener: () => void): () => void;
}

export function wireHostShares<W extends ServiceWriter, G extends AccountGrant, P extends { party: unknown; policy?: Policy }>(
  deps: Omit<HostProviderShareCommandDeps, 'services' | 'lifecycle' | 'guestNetwork'> & {
    lifecycle: Omit<HostShareLifecycleSources, 'startReceived' | 'effects'> & Partial<Pick<HostShareLifecycleSources, 'effects'>>;
  },
  inputs: Omit<ShareAssemblyInputs<W, G, P>, 'attribution'> & {
    attribution(
      input: Parameters<ShareAssemblyInputs<W, G, P>['attribution']>[0] & {
        holdGeneration(): number;
        isProfileHeld(): boolean;
      },
      authority: PolicyPorts,
    ): P;
    management?(writer: NoInfer<W>): Management;
    cross?(input: CrossInput): {
      guestCrossRegion: NonNullable<ShareLists['crossRegion']>;
      local: NonNullable<ReturnType<NonNullable<HostProviderShareGuestLocalDeps['crossRegion']>>>;
    };
    proof?(input: {
      authority: SharedAuthority; lifecycle: ShareSession; routes(): Post['vault']['routeView'];
      complete: ShareSession['complete']; deviceId: ShareDevice['selfDeviceId'];
    }): Proof;
    events?: { attach(command: HostProviderShareCommand): () => void; guestEventsFor: NonNullable<HostShareLifecycleSources['guestEventsFor']> };
    deliveryScope(lists: ShareLists, owned: ShareDevice): () => string | null;
    partyGrant(input: {
      share: SharedAuthority;
      sources: ShareWriteAuthoritySources;
      authority: typeof createShareWriteAuthority;
    }): G;
  },
) {
  const { lists, owned } = deps.lifecycle;
  let shared: SharedAuthority;
  let management: Management | undefined;
  let current: ShareSession | null = null;
  const delivery = inputs.deliveryScope(lists, owned);
  return assembleShareService({
    ...inputs,
    ownerScope: lists.shareOwnerKey,
    captureRead() {
      const scope = delivery(), lease = deps.authority.lease();
      return () => {
        if (!scope || !lease || deps.authority.lease() !== lease || lease.profile !== deps.authority.leaseProfile() || delivery() !== scope) {
          throwIpcError('PRECONDITION_FAILED', 'Share read scope changed');
        }
        (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
      };
    },
    writer: inputs.writer,
    attribution: (input: Parameters<ShareAssemblyInputs<W, G, P>['attribution']>[0]): P => inputs.attribution(
      { ...input, holdGeneration: owned.profileHoldGeneration, isProfileHeld: lists.isProfileHeld },
      { lifecycle: () => current?.runtimeKey() ? current : null, capture: () => shared.capture() },
    ),
    profile: deps.lifecycle.userDataDir, stamp: lists.ownerPushStamp, device: owned.selfDeviceId,
    held: lists.isProfileHeld, sequence: providerShareOwnedReadSequence,
    online: () => deps.relay.online(), subscribe: listener => deps.relay.onChanged(listener),
    boundary: listener => deps.lifecycle.onBoundary(listener),
    grant(shareScope): G {
      const sources = {
        ...deps.authority, ownerStamp: lists.ownerPushStamp, shareScope,
        holdGeneration: owned.profileHoldGeneration, policyGeneration: lists.sharingPolicyGeneration,
        isAuthenticated: lists.isAuthenticated, isBoundaryPending: lists.isBoundaryPending, isProfileHeld: lists.isProfileHeld,
        deliveryScope: delivery,
      };
      const share = createShareWriteAuthority(sources);
      const grant = inputs.partyGrant({ share, sources, authority: createShareWriteAuthority });
      const capture = grant.authority.capture.bind(grant.authority);
      shared = Object.assign(grant.authority, {
        current: share.current, readable: share.readable, assertCurrent: share.assertCurrent,
        capture(caller?: () => void) {
          const value = capture(caller);
          if (!('precise' in value && 'deliver' in value && 'beforeDispatch' in value && 'scope' in value)) {
            throwIpcError('PRECONDITION_FAILED', 'Incomplete share grant');
          }
          return value as ReturnType<SharedAuthority['capture']>;
        },
      });
      return grant;
    },
    command({ instance, authority, usage, reconcile, vault, writer, refresh, recoverAfterAbort, attribution, check, guests, connect }) {
      if (shared !== authority) throwIpcError('PRECONDITION_FAILED', 'Share writer mismatch');
      if ((deps.ownerWrite || deps.reshare) && !inputs.management) {
        throwIpcError('PRECONDITION_FAILED', 'Owner management gate required');
      }
      management ??= inputs.management?.(writer);
      let proof: Proof | undefined;
      let session: ShareSession | null = null;
      boundLedgers.set(shared, usage);
      let command!: HostProviderShareCommand;
      try {
        const guestNetwork = createGuestReceiptNetwork(lists.serverApi);
        const cross = inputs.cross?.({
          serverApi: guestNetwork.serverApi, userDataDir: deps.lifecycle.userDataDir,
          onScopeChange: deps.lifecycle.onBoundary, holdGeneration: owned.profileHoldGeneration,
          writable: check,
          epoch() {
            try { check(); return session?.runtimeKey() ?? null; } catch { return null; }
          },
        });
        const effects = guests?.lifecycle.effects ?? (deps.lifecycle.effects && { ...deps.lifecycle.effects, reconcileLinked: reconcile });
        if (!effects) throwIpcError('PRECONDITION_FAILED', 'Share membership effects required');
        command = createHostProviderShareCommand({
          ...deps, ...attribution.policy,
          guestRequest: deps.guestRequest && {
            ...deps.guestRequest, vault: () => vault.access, ...(cross ? { crossRegion: () => cross.local } : {}),
          },
          availability: deps.availability && { ...deps.availability, evidence: {
            executorProof: shareId => proof?.evidence.executorProof(shareId) ?? 'unknown',
          } },
          services: { instance, authority: shared, guestNetwork, guests, connect, recoverAfterAbort, usage, routes: vault.routeView,
            management: management && { ...management, vault, refresh } },
          lifecycle: { ...deps.lifecycle, lists: {
            ...lists, ...(cross ? { crossRegion: cross.guestCrossRegion } : {}),
            agentNet: providerShareListVaultAgentNet({
              vault: vault.access, assertWritable: check,
              writable: () => !lists.isProfileHeld() && shared.current(),
            }),
          },
            guestEventsFor: inputs.events?.guestEventsFor, effects },
        });
      } finally {
        boundLedgers.delete(shared);
      }
      current = session = command.lifecycle;
      let detach: (() => void) | undefined;
      try {
        proof = inputs.proof?.({
          authority: shared, lifecycle: session, routes: () => vault.routeView,
          complete: session.complete, deviceId: owned.selfDeviceId,
        });
        detach = inputs.events?.attach(command);
      } catch (error) {
        current = session = null;
        void command.stop().catch(() => undefined);
        throw error;
      }
      return {
        ...command, writer, proof, consumers: shareConsumers(command, usage),
        async stop() {
          if (current === session) current = null;
          session = null;
          try { await command.stop(); } finally { detach?.(); }
        },
      };
    },
  });
}

type GuestAccessPort = import('../../../desktop/src/main/device-link/dispatch.js').ProviderShareAccessPort;
type ShareSession = HostProviderShareCommand['lifecycle'];
type OwnerPorts = { lifecycle: ShareSession; captureOwner: () => () => void };
type GuestPorts<A> = OwnerPorts & { access: A; captureWritable: () => () => void };
type ReadOwner = { lifecycle(): ShareSession | null };
type PolicyPorts = ReadOwner & { capture: SharedAuthority['capture'] };

function shareConsumers(command: HostProviderShareCommand, usage: HostShareUsageLedger) {
  const { lifecycle, owner, authority } = command;
  const read = () => lifecycle.runtimeKey() ? lifecycle : null;
  const capture = () => {
    owner.assertCurrent();
    return authority.capture();
  };
  return function bind<A extends GuestAccessPort, E, J, D, P, O>(factories: {
    ownerAccess(ports: OwnerPorts): A;
    execution(ports: GuestPorts<A>): E;
    directJournal(ports: GuestPorts<A> & HostShareUsageLedger['journal']): J;
    directSwitch(receipts: J): D;
    policyInputs(ports: PolicyPorts): P;
    ownerState(ports: ReadOwner): O;
  }) {
    const source = { lifecycle, captureOwner: owner.capture };
    const access = factories.ownerAccess(source);
    const guest = { ...source, access, captureWritable: () => capture().check };
    const receipts = factories.directJournal({ ...guest, ...usage.journal });
    return {
      access, receipts,
      execution: factories.execution(guest),
      direct: factories.directSwitch(receipts),
      policy: factories.policyInputs({ lifecycle: read, capture }),
      state: factories.ownerState({ lifecycle: read }),
    };
  };
}
