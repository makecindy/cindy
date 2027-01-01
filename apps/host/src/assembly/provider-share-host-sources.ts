import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import type { SharingVaultCodec } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { resetStandbyPublishBackoff, resetStandbyUsageBackoff } from '../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';
import type { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import {
  createShareAvailabilityPublisher, type ShareAvailabilityPublisherPorts,
} from '../../../desktop/src/main/device-link/providerShareAvailabilityPublisherCore.js';
import { PROVIDER_SHARE_ACTIONABLE_CODES } from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { groupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { captureProviderManagementScope } from '../../../desktop/src/main/provider-group/managementScope.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../agent/session-control-admission.js';
import { createShareHostNetwork, type ShareHostNetworkPorts } from '../agent/wave4/providerShareHostNetworkCore.js';
import { createLinkedBusinessClient, createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import type { HostProviderShareActivationOwner, HostShareService, HostShareServiceRun, HostShareServiceSlots } from './provider-share-activation.js';
import { createHostProviderShareGuestCrossRegionLive, type HostCrossRegionGuestLiveDeps } from './provider-share-guest-cross-region-live.js';
import { linkedSharesFile } from './provider-share-linked-host.js';

export const HOST_PROVIDER_SHARE_HOST_SOURCES_NOTES = {
  admission: '分享只读 Host 通用的会话写租约（sessionControlAdmission.current()），不另建一份，也不看服务锁。桌面附着、独立运行和无人值守用的是同一份；没有这份租约时一律不可写，退出登录或换号后当场失效。',
  account: '通用租约在账号切换一开始就换新，切换取消、账号没变也一样。分享服务和窗口入口是长驻的，会一直认启动时那一份，直接给它们就会在一次没成的退出登录后停用。所以 admission 和 entry 给的是按账号代次固定的句柄，每次用都现读通用租约；单次请求（authority.lease、captureWrite 和窗口取许可那一刻）仍认通用租约本身，切换开始前的旧许可照样作废。',
  write: '停写期间租约报错，解除后同一份租约又变有效，所以只查租约分不出“停写前就拿到许可的旧请求”。captureWrite 取许可时连停写代次一起记下，之后每次核对都比对：停写过一次，旧许可就永久作废，要重新取。租约对象本身不随停写更换，否则停写前已提交的回执会送不出去。',
  turn: '租约每查一次都要扫资料目录。分享的核对一层套一层，每层都从头查起，发一次请求会扫上万次，主进程要停几秒。所以同一段同步代码里只扫一次；隔了异步、停写状态或代次变了、通用租约换了，都重新查。退出登录会当场换掉通用租约，所以旧许可照样立刻作废。',
  vault: '加密网络路由经 owner.vault 送进去，不是 agentNet 位置：分享服务总是用分享库自己的路由，那个位置在这里不起作用。加解密对象每个账号运行时只建一个，换了对象分享库会当成换号。',
  linked: '关联分享是否可用由 supportsLinked 回答，没有来源时按不支持处理，来宾继续走原来的设备链路。链路重建的空档里按“现在没有成员”处理而不报错，撤权照样先在本机生效，向服务器解除的部分留给下次刷新。撤权后让已放行的执行失效由属主会话提供，必须接上。',
  crossRegion: '跨区实例每个分享会话一个，列表变化走 Host 唯一的模型来源变化推送。',
  availability: '备用设备的可用性发布复用桌面同一份发布核心。文件锁和登记用 main.ts 已有的那一个可用性策略，不另建第二个，否则两把锁互不相识。每次请求发出前和回来后都核对账号、区和写许可，停写后不再登记，停写前开始的那一轮在解除后也不会接着发。',
  reshare: '池主离线时替转分享来宾出活，Host 还不支持，一律拒绝：发布的名单里不带转分享授权和别人分享来的备用设备，旧桌面发过的会在下一次发布时被清掉；备用执行收到带 reshare 的任务直接跳过并收回已有许可；Agent-Net 的 pool- 委托也不放行。要支持就得把桌面 standbyReshareGuard 的核对整套搬来，不能只放开其中一处。',
  begin: '分享服务不会自己启动可用性同步。用这里的 compose 时已经代为启动；由属主会话另外包装时，每次服务启动或换手完成后都要对新实例调一次 begin，重复调用没有副作用。',
  gate: '没有执行者证明（proof 位置）时，闸门对每个分享都按未知处理，一条也不会发布。这是故意的，证明由属主会话提供。',
  usage: '备用设备用量的上报和导入没有在这里另建：待报文件已由备用执行那一份实例独占，再建一份会互相覆盖。接好后经 usage 传进来。',
} as const;

const SHARES = '/api/device-link/provider-shares';
const SHARE_CODES = Object.keys(PROVIDER_SHARE_ACTIONABLE_CODES);
const MAX_TIMER = 2_147_483_647;
const log = createLogger('provider-share:host-sources');
const admitted = (check: () => unknown) => { try { check(); return true; } catch { return false; } };

type Domain = HostProviderShareActivationOwner['domain'];
type CaptureDocument = HostProviderShareActivationOwner['entry']['captureDocument'];
type AvailabilitySlot = NonNullable<HostShareServiceSlots['availability']>;

export interface HostShareAdmissionDeps {
  readonly profile: string;
  readonly sessionControl: SessionControlAdmission | undefined;
  held(): boolean;
  holdGeneration(): number;
}

type ControlLease = NonNullable<ReturnType<SessionControlAdmission['current']>> & { assertDeliveryCurrent?(): void };

export function createHostShareAdmission(deps: HostShareAdmissionDeps) {
  const general: SessionControlAdmission = deps.sessionControl ?? { profile: deps.profile, current: () => null };
  const { profile } = general;
  const leases = new WeakMap<object, ControlLease>();

  function oncePerTurn(current: ControlLease, check: () => void): () => void {
    let passed: number | null = null;
    return () => {
      const generation = deps.holdGeneration();
      if (passed === generation && !deps.held() && general.current() === current) return;
      passed = null;
      check();
      passed = generation;
      queueMicrotask(() => { passed = null; });
    };
  }
  function lease(): ControlLease | null {
    const current: ControlLease | null = general.current();
    if (!current) return null;
    const known = leases.get(current);
    if (known) return known;
    const shared: ControlLease = {
      ...current,
      assertCurrent: oncePerTurn(current, () => current.assertCurrent()),
      assertDeliveryCurrent: oncePerTurn(current, () => (current.assertDeliveryCurrent ?? current.assertCurrent).call(current)),
    };
    leases.set(current, shared);
    return shared;
  }
  const refused = (): never => throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
  let account: { readonly scope: string; readonly lease: ControlLease } | null = null;

  function accountLease(): ControlLease | null {
    if (!lease()) return null;
    const scope = activeOwnerScopeKey();
    if (account?.scope === scope) return account.lease;
    const now = () => activeOwnerScopeKey() === scope && lease() || refused();
    account = { scope, lease: {
      profile,
      assertCurrent() { now().assertCurrent(); },
      assertDeliveryCurrent() {
        const current = now();
        (current.assertDeliveryCurrent ?? current.assertCurrent).call(current);
      },
    } };
    return account.lease;
  }

  return {
    admission: accountLease,
    entry: (capture: CaptureDocument): HostProviderShareActivationOwner['entry'] => ({
      sessionControl: { profile, current: accountLease },
      captureDocument(ctx, owner, delivery) {
        const granted = lease() ?? refused();
        return capture(ctx, owner, { assertCurrent() {
          delivery.assertCurrent();
          if (lease() !== granted) refused();
        } });
      },
    }),
    authority: { lease, leaseProfile: () => profile },
    captureWrite(): () => void {
      const current = captureSessionControlLease(general), generation = deps.holdGeneration();
      const check = () => {
        current();
        if (deps.held() || deps.holdGeneration() !== generation) throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while the request was waiting');
      };
      check();
      return check;
    },
  };
}

export type HostShareAdmission = ReturnType<typeof createHostShareAdmission>;

export interface HostShareVaultDeps extends Pick<ShareHostNetworkPorts, 'realm' | 'app' | 'link' | 'onlyEncrypted' | 'displayName' | 'fetch' | 'createWebSocket'> {
  readonly credentials: SharingVaultCodec;
  readonly serverApi: Domain['serverApi'];
  endpoints(): { readonly deviceLinkApiBaseUrl: string; readonly authApiBaseUrl: string; readonly agentNetApiBaseUrl?: string | null };
  readonly captureWrite: HostShareAdmission['captureWrite'];
  supportsLinked?(base: string, root: string): boolean;
  invalidateExecutor(shareId: string, memberId?: string, device?: string): void;
}

export function createHostShareVaultSources(deps: HostShareVaultDeps): HostProviderShareActivationOwner['vault'] {
  const { realm, credentials } = deps;
  const codec: SharingVaultCodec = { encrypt: value => credentials.encrypt(value), decrypt: value => credentials.decrypt(value) };
  const base = (value: string) => value.replace(/\/+$/, '');
  const { member, ...routes } = createShareHostNetwork({
    realm, app: deps.app, serverRoot: base(deps.endpoints().deviceLinkApiBaseUrl),
    link: deps.link, onlyEncrypted: deps.onlyEncrypted, displayName: deps.displayName, fetch: deps.fetch, createWebSocket: deps.createWebSocket,
    request(path, { target, method, body, beforeDispatch }) {
      const { deviceLinkApiBaseUrl, authApiBaseUrl } = deps.endpoints();
      const permit = method === 'POST' ? deps.captureWrite() : undefined;
      return deps.serverApi<unknown>(path, {
        baseUrl: base(target === 'share' ? deviceLinkApiBaseUrl : authApiBaseUrl), method, ...(body === undefined ? {} : { body }),
        beforeDispatch() { beforeDispatch(); permit?.(); },
        authAdmission: () => admitted(permit ?? deps.captureWrite), timeoutMs: 15_000,
        ...(method === 'GET' || path === `${SHARES}/preview` ? { transientGatewayRetries: 1 as const } : {}),
        cache: 'no-store', logLabel: target === 'share' ? SHARES : path, redactErrorDetails: true,
        allowedRedactedErrorCodes: target === 'share' ? SHARE_CODES : ['RATE_LIMITED', 'UNAUTHORIZED'],
      });
    },
  });
  return {
    codec: () => codec, linkedSharesFile, routes,
    linked: {
      createLinked: createProviderShareLinkedHost, member: () => deps.link() ? member() : null, realm: () => realm,
      official: () => { const url = deps.endpoints().agentNetApiBaseUrl; return url ? base(url) : null; },
      supportsLinked: (url, root) => deps.supportsLinked?.(url, root) === true,
      executors: { invalidate: deps.invalidateExecutor },
      business: (route, client, seed, check) => createLinkedBusinessClient({
        route, member: client, seed, device: client.identity.deviceId, fetch: deps.fetch, identityCard: routes.network.identityCard, check,
      }),
      now: Date.now,
      schedule(at, run) {
        const timer = setTimeout(() => { void run(); }, Math.min(MAX_TIMER, Math.max(0, at - Date.now())));
        timer.unref();
        return () => clearTimeout(timer);
      },
      retryFailed: () => { log.warn('linked share cleanup will be retried with the next refresh'); },
    },
  };
}

export type HostShareCrossRegionDeps = Pick<HostCrossRegionGuestLiveDeps, 'userId' | 'device' | 'appVersion' | 'endpoints' | 'createWebSocket' | 'createClient'> & {
  readonly realm: HostProviderShareActivationOwner['realm'];
  readonly pushes: Pick<Domain['pushes'], 'providerChanged'>;
};

export function createHostShareCrossRegion({ realm, pushes, ...deps }: HostShareCrossRegionDeps): NonNullable<Domain['crossRegion']> {
  return input => createHostProviderShareGuestCrossRegionLive({ ...input, ...deps, authRealm: () => realm, changed: () => pushes.providerChanged() });
}

export interface HostShareAvailabilityDeps extends Pick<ShareAvailabilityPublisherPorts,
  'readGroup' | 'settings' | 'resolveMembers' | 'allowsDelegatedExecution'> {
  readonly domain: Pick<Domain, 'lifecycle' | 'serverApi' | 'listProviders' | 'remoteInvocationAllowed'>;
  readonly captureWrite: HostShareAdmission['captureWrite'];
  readonly policy: Pick<ReturnType<typeof createAvailabilityPolicy>, 'withAvailabilityPolicyLock' | 'rememberAvailabilityShare'>;
  readonly usage?: AvailabilitySlot['usage'];
  readonly timers?: AvailabilitySlot['timers'];
}

export function createHostShareAvailability(deps: HostShareAvailabilityDeps) {
  const { domain, policy } = deps;
  const { lists, owned } = domain.lifecycle;
  let service: Pick<HostShareService, 'current' | 'usage'> | null = null;
  const key = (shareId: string) => JSON.stringify([activeOwnerScopeKey(), lists.shareOwnerKey(), lists.endpoint(), shareId]);
  const changed = (): never => { throw new ProviderShareScopeChangedError(); };
  function capture(ended: AbortSignal): () => void {
    const sameOwner = captureProviderManagementScope();
    const pinned = key(''), permit = deps.captureWrite();
    const check = () => {
      sameOwner();
      if (ended.aborted || key('') !== pinned || !admitted(permit)) changed();
    };
    check();
    return check;
  }
  const routes = () => service?.current()?.vault.routeView ?? changed();
  const requests = (ended: AbortSignal): ShareAvailabilityPublisherPorts['request'] => async <T>(shareId: string, action: string, body: unknown, options?: { expectedErrors?: readonly { status: number }[] }) => {
    const check = capture(ended);
    const result = await domain.serverApi<unknown>(`${SHARES}/availability/${encodeURIComponent(shareId)}/${action}`, {
      baseUrl: lists.endpoint(), method: 'POST', body, signal: ended, beforeDispatch: check, authAdmission: () => !lists.isProfileHeld(), timeoutMs: 15_000,
      ...(action === 'policy' ? { transientGatewayRetries: 1 as const } : {}),
      ...(options?.expectedErrors ? { expectedErrors: options.expectedErrors } : {}),
      allowedRedactedErrorCodes: ['NOT_FOUND'], cache: 'no-store', logLabel: `${SHARES}/availability`, redactErrorDetails: true,
    });
    check();
    return result as T;
  };
  const publisher = (ended: AbortSignal, request = requests(ended)) => createShareAvailabilityPublisher({
    captureManagement: () => capture(ended), publishKey: key, request,
    disable: async shareId => { await request<unknown>(shareId, 'disable' as never, {}); },
    legacyAllowed: () => routes().allowsLegacy(),
    agentNetShare: shareId => routes().route(shareId) !== null,
    receivedLocalShare: () => null, reshares: () => [], ownerQuotaAllows: () => false,
    deviceId: () => owned.selfDeviceId() ?? null,
    readGroup: deps.readGroup, settings: deps.settings, resolveMembers: deps.resolveMembers, allowsDelegatedExecution: deps.allowsDelegatedExecution,
    remoteInvocationAllowed: domain.remoteInvocationAllowed,
    listProviders: () => domain.listProviders({ allowSideEffects: false }),
    outgoingFastPolicy: providerId => groupFastPolicyStore.outgoing()[providerId],
    memberGenerationReady: (share, memberId, joinedAt) => service?.usage.read(store => store.memberGenerationReady({
      ownerScope: lists.shareOwnerKey(), ownerDeviceId: share.hostDeviceId, shareId: share.shareId, memberId,
    }, joinedAt)) === true,
    rememberShare: (shareId, providerId) => policy.rememberAvailabilityShare(shareId, providerId, undefined, capture(ended)),
    withLock: work => policy.withAvailabilityPolicyLock(work, capture(ended)),
    log: { warn: (message, details) => log.warn(message, details), debug: (message, details) => log.debug(message, details) },
  });
  const slot = {
    deviceId: () => owned.selfDeviceId() ?? null, publish: (shares, ended) => publisher(ended)(shares),
    ...(deps.usage ? { usage: deps.usage } : {}), ...(deps.timers ? { timers: deps.timers } : {}),
    resetPublishBackoff: resetStandbyPublishBackoff, resetUsageBackoff: resetStandbyUsageBackoff,
    warn: (message, details) => { log.warn(message, details); },
    evidence: {},
  } satisfies AvailabilitySlot;
  function begin(next: Pick<HostShareService, 'current' | 'usage'>): boolean {
    service = next;
    return next.current()?.command.availability?.start() === true;
  }
  return {
    slot, begin,
    compose(wire: (slots?: HostShareServiceSlots) => HostShareService, slots: HostShareServiceSlots = {}): HostShareServiceRun {
      const wired = service = wire({ ...slots, availability: slot });
      return {
        current: wired.current, close: () => wired.close(),
        async start() {
          const ready = await wired.start();
          begin(wired);
          return ready;
        },
      };
    },
  };
}
