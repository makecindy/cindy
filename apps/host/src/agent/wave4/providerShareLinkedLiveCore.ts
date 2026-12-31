import { randomBytes } from 'node:crypto';
import {
  DeviceLinkClient, parseProviderSharePeer, providerShareHostPeer, type DeviceLinkClientOptions,
} from '@cindy/device-link';
import {
  AgentNetSharingError, AgentNetSharingTransport, isAgentNetDelegationExpired, isAgentNetGuestAuthRejection,
  type AgentNetAppSocket, type AgentNetSharingClient, type AgentNetSocketOptions,
} from '@cindy/agent-net';
import { signature, verifyCertificate, verifyDelegation, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient, type AgentNetClientTransport } from '@cindy/agent-net-relay/client';
import type { Delegation } from '@cindy/agent-net-protocol';
import { LINKED_SHARES_LIMITS, type JoinedLink, type LinkRoute } from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import {
  LINKED_JOIN_LIMITS, jitteredTransientBackoffMs, linkedTransportIdentity,
} from '../../../../desktop/src/main/device-link/agentNetLinkedSharesJoinCore.js';
import type { LinkedJoinedLive } from './providerShareLinkedJoinCore.js';

export const PROVIDER_SHARE_LINKED_LIVE_LIMITS = {
  confirmedNotFoundLimit: 2,
  authRejectLimit: 2,
  stableConnectionMs: 60_000,
  renewLeadMs: 60_000,
  renewFloorMs: 1_000,
  scopedSocketPath: '/api/agent-net/guest/ws',
  scopedToken: 'agent-net-scoped-node',
} as const;

export const PROVIDER_SHARE_LINKED_LIVE_NOTES = {
  dormant: '加入方套接字（§17 L3）：每个已加入分享一个作用域 DeviceLinkClient、一个租约和一个委托客户端，套接字由节点的 openScopedSocket 打开。休眠：没有生产模块加载，不注册通道；binding、node 端口缺省时什么都不装。',
  ports: '作用域连接参数与宿主上下线事件来自 device-link.ts 的 linkedShareBinding（PORTS §17.4.3，G1 时接）；套接字来自节点视图 openScopedSocket（§17.4.1）；委托客户端的 fetch、createWebSocket 由装配从 deps.agentNet 注入。',
  timers: '续期与退避用注入的 timers 端口，Core 不直接起全局计时器；stop/stopAll 清掉全部计时器、关客户端和租约，并让等待中的调用拿到 null。',
  business: '委托申请用的业务客户端按分享各建一个（种子取存储级种子，与桌面一致，不带成员授权），停掉时一并关闭。',
  lease: '租约 400/403 立即退回 Device Link；404 连续两次才退回（服务器偶发未同步）；其他失败按阶梯退避并记服务器给的 retryAt，重新登记被限流时加入方经 holdOff 交来的重试时间也记在这里；到点前连接不再申请租约：续期计时器到点也先看这个时间，未到就按剩余时间重排（不超过当前委托的有效期），委托在冷却期内到期就关掉套接字，不再用过期委托，重连由连接闸门挡到冷却结束；申请途中被推后的冷却时间不会因这次申请成功而清掉；宿主连续不可用时交给加入方同种子重新登记（重新登记先拿写权，没有写权就跳过）。退回 Device Link 走加入方的退出：此刻没有写权时按 L1 的墓碑先在内存退出、记未保存，套接字照停，写权回来由 reconcile 补存；存储期间被桌面改过而重读也不会把这条链接带回来。',
  guard: '每个 await 之后都核对链接仍在、种子与成员未变、属主与 Agent-Net 状态未变（current 端口），binding 与节点端口仍可用；守卫一失败（换属主、退出登录、Agent-Net 关闭、加入方不再满足条件、binding 或节点没了）就在微任务里停掉这条连接（仍是当前那条才停），会话路由、等待和连接中查询也先过守卫，旧连接不会再被拿到。租约被拒后退回 Device Link、宿主连续不可用后请求重新登记，也先过这条连接的守卫，并把它的链接交给加入方核对。套接字已打开但随后守卫失败时，先关掉这个套接字再报错，不留给旧属主。条件恢复后由加入方下一轮 install 重装。',
  idempotent: 'install 对已在跑的同一链接（种子、成员、路由都相同）什么都不做；同一分享换了种子或路由会先停旧的再装新的。',
  media: 'Agent-Net 媒体路由（桌面 linkedProviderShareMediaTarget/MediaClient）Host 暂不提供，记为第 7 单之后的已知后续。',
} as const;

export type ScopedConnectionOptions = Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'>;
export type LinkedWakeReason = 'host-online' | 'network-changed' | 'system-resume' | 'agent-net-ready';
export type LinkedSocketEvent = { kind: 'ready' | 'closed'; shareId: string; hostPeer: string };

export interface LinkedScopedBinding {
  scopedOptions(): ScopedConnectionOptions;
}

export interface LinkedScopedSocketOpener {
  openScopedSocket(api: AgentNetClient, assertCurrent: () => void,
    options?: { onRelayClosed?: AgentNetSocketOptions['onRelayClosed'] }): Promise<AgentNetAppSocket>;
}

export type ScopedLinkClient = Pick<DeviceLinkClient, 'start' | 'stop' | 'connectNow' | 'notifyNetworkChanged'
  | 'restartConnection' | 'getConnectionIssue' | 'onConnectionIssue'>;
export type ScopedLease = Pick<AgentNetSharingTransport, 'acquire' | 'close'> & Partial<Pick<AgentNetSharingTransport, 'invalidate'>>;

export interface LinkedLiveTimers {
  set(run: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export interface ProviderShareLinkedLiveSources {
  binding(): LinkedScopedBinding | null;
  node(): LinkedScopedSocketOpener | null;
  current(link: JoinedLink): void;
  device(): string | null;
  guestSubject(route: LinkRoute): string | null;
  business(route: LinkRoute, check: () => void): AgentNetSharingClient;
  transport: Pick<AgentNetClientTransport, 'fetch' | 'createWebSocket'>;
  joined(): readonly JoinedLink[];
  notedExecutor(shareId: string, deviceId: string): boolean;
  leave(shareId: string, link: JoinedLink): void;
  hostUnavailable(shareId: string, link: JoinedLink): void;
  timers: LinkedLiveTimers;
  now?(): number;
  random?(): number;
  log: { info(message: string): void; warn(message: string): void };
  createClient?(options: DeviceLinkClientOptions): ScopedLinkClient;
  createLease?(input: ConstructorParameters<typeof AgentNetSharingTransport>[0]): ScopedLease;
  createApi?(route: LinkRoute, identity: Identity, delegation: Delegation, transport: AgentNetClientTransport): AgentNetClient;
}

interface Live {
  link: JoinedLink;
  client?: ScopedLinkClient;
  lease: ScopedLease;
  business: Pick<AgentNetSharingClient, 'close'>;
  api?: AgentNetClient;
  socket?: AgentNetAppSocket;
  transientFailures: number;
  notFoundFailures: number;
  hostUnavailableStreak: number;
  serverRetryUntil: number;
  lastWakeAt: number;
  connecting: boolean;
  waiters: Set<(socket: AgentNetAppSocket | null) => void>;
  timers: Set<unknown>;
  wakeRenew?: () => void;
  offIssue?: () => void;
  guard: () => void;
  stopped: boolean;
}

const short = (id: string) => id.slice(0, 8);
const ownerChanged = (error: unknown) => (error as Error | null)?.message === 'AGENT_NET_OWNER_CHANGED';
const sameLink = (a: JoinedLink, b: JoinedLink) => a.seed === b.seed && a.memberId === b.memberId
  && a.route.server === b.route.server && a.route.networkId === b.route.networkId && a.route.rootPublicKey === b.route.rootPublicKey
  && a.route.hostDeviceId === b.route.hostDeviceId && a.route.region === b.route.region;

function signer(identity: Identity) {
  return { identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') };
}

export function createLinkedLive(sources: ProviderShareLinkedLiveSources) {
  const now = () => sources.now?.() ?? Date.now();
  const lives = new Map<string, Live>();
  const authRejectFailures = new Map<string, number>();
  const listeners = new Set<(event: LinkedSocketEvent) => void>();
  const authRejectKey = (link: Pick<JoinedLink, 'shareId' | 'memberId' | 'seed'>) =>
    JSON.stringify([link.shareId, link.memberId, link.seed]);
  const clearAuthRejectsForShare = (shareId: string) => {
    const prefix = JSON.stringify([shareId]).slice(0, -1) + ',';
    for (const key of [...authRejectFailures.keys()]) {
      if (key.startsWith(prefix)) authRejectFailures.delete(key);
    }
  };
  const recordAuthReject = (live: Live): boolean => {
    if (lives.get(live.link.shareId) !== live) return false;
    const key = authRejectKey(live.link);
    const next = (authRejectFailures.get(key) ?? 0) + 1;
    authRejectFailures.delete(key);
    while (authRejectFailures.size >= LINKED_SHARES_LIMITS.links * 2) {
      const oldest = authRejectFailures.keys().next().value;
      if (oldest === undefined) break;
      authRejectFailures.delete(oldest);
    }
    authRejectFailures.set(key, next);
    if (next >= PROVIDER_SHARE_LINKED_LIVE_LIMITS.authRejectLimit) {
      noteLeaseFailure(live, new AgentNetSharingError(403, 'GRANT_INVALID'));
      return true;
    }
    live.transientFailures += 1;
    return false;
  };
  const createClient = sources.createClient ?? ((options: DeviceLinkClientOptions) => new DeviceLinkClient(options));
  const createLease = sources.createLease ?? ((input: ConstructorParameters<typeof AgentNetSharingTransport>[0]) => new AgentNetSharingTransport(input));
  const createApi = sources.createApi ?? ((route: LinkRoute, identity: Identity, delegation: Delegation, transport: AgentNetClientTransport) =>
    new AgentNetClient(route.server, identity, delegation.issuerCertificate, route.rootPublicKey, delegation, transport));

  function emit(event: LinkedSocketEvent) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) { sources.log.warn(`linked share socket listener failed: ${String(error)}`); }
    }
  }

  function later(live: Live, run: () => void, delayMs: number) {
    const handle: unknown = sources.timers.set(() => { live.timers.delete(handle); if (!live.stopped) run(); }, delayMs);
    live.timers.add(handle);
    return handle;
  }

  function cancel(live: Live, handle: unknown) {
    if (handle === undefined || !live.timers.delete(handle)) return;
    sources.timers.clear(handle);
  }

  function settle(live: Live, socket: AgentNetAppSocket | null) {
    const waiters = [...live.waiters];
    live.waiters.clear();
    for (const resolve of waiters) resolve(socket);
  }

  function stopLive(live: Live) {
    if (live.stopped) return;
    live.stopped = true;
    const hadSocket = live.socket !== undefined;
    live.offIssue?.();
    live.offIssue = undefined;
    live.connecting = false;
    live.wakeRenew = undefined;
    for (const handle of live.timers) sources.timers.clear(handle);
    live.timers.clear();
    live.client?.stop();
    live.lease.close();
    live.business.close();
    live.client = undefined; live.socket = undefined; live.api = undefined;
    settle(live, null);
    if (hadSocket) emit({ kind: 'closed', shareId: live.link.shareId, hostPeer: providerShareHostPeer(live.link.shareId, live.link.route.hostDeviceId) });
  }

  function stop(shareId: string) {
    const live = lives.get(shareId);
    if (!live) return;
    lives.delete(shareId);
    stopLive(live);
  }

  function stillCurrent(live: Live) {
    if (lives.get(live.link.shareId) !== live) return false;
    try { live.guard(); return true; } catch { return false; }
  }

  function noteLeaseFailure(live: Live, error: unknown): 'terminal' | 'transient' {
    if (ownerChanged(error)) return 'transient';
    const status = error instanceof AgentNetSharingError ? error.status : 0;
    const leave = (reason: string) => {
      clearAuthRejectsForShare(live.link.shareId);
      sources.log.info(`share ${short(live.link.shareId)} returns to Device Link (${reason})`);
      queueMicrotask(() => { if (stillCurrent(live)) sources.leave(live.link.shareId, live.link); });
      return 'terminal' as const;
    };
    if (status === 400 || status === 403) return leave(`refused ${status}`);
    if (status === 404) {
      live.notFoundFailures += 1;
      live.transientFailures += 1;
      return live.notFoundFailures >= PROVIDER_SHARE_LINKED_LIVE_LIMITS.confirmedNotFoundLimit ? leave('confirmed 404') : 'transient';
    }
    live.notFoundFailures = 0;
    live.transientFailures += 1;
    if (error instanceof AgentNetSharingError && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt)) {
      live.serverRetryUntil = Math.max(live.serverRetryUntil, error.retryAt);
    }
    if ((error as Error | null)?.message === 'AGENT_NET_SHARING_HOST_UNAVAILABLE') {
      live.hostUnavailableStreak += 1;
      if (live.hostUnavailableStreak >= LINKED_JOIN_LIMITS.relinkOnHostUnavailableStreak && stillCurrent(live)) sources.hostUnavailable(live.link.shareId, live.link);
    } else {
      live.hostUnavailableStreak = 0;
    }
    return 'transient';
  }

  function resetFailures(live: Live, cooldownBefore: number) {
    live.transientFailures = 0; live.notFoundFailures = 0; live.hostUnavailableStreak = 0;
    if (live.serverRetryUntil <= cooldownBefore) live.serverRetryUntil = 0;
  }

  function install(link: JoinedLink) {
    const existing = lives.get(link.shareId);
    if (existing && sameLink(existing.link, link)) return;
    if (existing) {
      if (existing.link.memberId !== link.memberId || existing.link.seed !== link.seed) clearAuthRejectsForShare(link.shareId);
      stop(link.shareId);
    }
    const binding = sources.binding(), node = sources.node(), device = sources.device();
    const subject = sources.guestSubject(link.route);
    if (!binding || !node || !device || !subject) return;
    try { sources.current(link); } catch { return; }
    const route = link.route, hostPeer = providerShareHostPeer(link.shareId, route.hostDeviceId);
    let live: Live | undefined;
    const guard = () => {
      if (!live || live.stopped || lives.get(link.shareId) !== live) throw new Error('AGENT_NET_OWNER_CHANGED');
      try {
        if (!sources.binding() || !sources.node()) throw new Error('AGENT_NET_OWNER_CHANGED');
        sources.current(link);
      } catch (error) {
        const failed = live;
        queueMicrotask(() => { if (lives.get(link.shareId) === failed) stop(link.shareId); });
        throw error;
      }
    };
    const identity = linkedTransportIdentity(link.shareId, link.seed, device);
    let business: AgentNetSharingClient | undefined, lease: ScopedLease;
    try {
      business = sources.business(route, guard);
      lease = createLease({ client: business, applicant: signer(identity), assertCurrent: guard,
        verifyCertificate, verifyDelegation, scope: { kind: 'provider-share', resourceId: link.shareId, networkId: route.networkId,
          rootPublicKey: route.rootPublicKey, hostDeviceId: route.hostDeviceId, memberId: link.memberId, guestSubject: subject } });
    } catch (error) {
      business?.close();
      sources.log.warn(`share ${short(link.shareId)} socket could not be prepared: ${String(error)}`);
      return;
    }
    const created: Live = { link, lease, business, guard, transientFailures: 0, notFoundFailures: 0, hostUnavailableStreak: 0, serverRetryUntil: 0,
      lastWakeAt: 0, connecting: false, waiters: new Set(), timers: new Set(), stopped: false };
    live = created;
    const ladder = LINKED_JOIN_LIMITS.transientBackoffLadderMs;
    let client: ScopedLinkClient;
    try {
      const base = binding.scopedOptions();
      client = createClient({ ...base, scopedPeersOnly: true, frameAuth: undefined, directRuntime: undefined,
        timing: { ...base.timing, reconnectBaseMs: ladder[0], reconnectMaxMs: ladder[ladder.length - 1] },
        getWsUrl: () => route.server.replace(/^http/, 'ws') + PROVIDER_SHARE_LINKED_LIVE_LIMITS.scopedSocketPath,
        transportAllowed: () => { try { guard(); return true; } catch { return false; } },
        getToken: async () => { guard(); return PROVIDER_SHARE_LINKED_LIVE_LIMITS.scopedToken; },
        createWebSocket: async () => {
          guard();
          if (created.serverRetryUntil > now()) throw new Error('AGENT_NET_SHARING_RATE_LIMITED');
          created.connecting = true;
          const cooldownBefore = created.serverRetryUntil;
          let delegation: Delegation;
          try { delegation = await lease.acquire(); } catch (error) {
            created.connecting = false;
            settle(created, null);
            if (lives.get(link.shareId) === created) noteLeaseFailure(created, error);
            throw error;
          }
          let api: AgentNetClient, opened: AgentNetAppSocket | undefined;
          let handshakeInFlight = true, replacing = false, relayAuthRejected = false;
          let connectedAt = 0;
          try {
            guard();
            resetFailures(created, cooldownBefore);
            api = createApi(route, identity, delegation, sources.transport);
            opened = await node.openScopedSocket(api, guard, {
              onRelayClosed: (closeCode, _serverReason, _localReason, grant) => {
                if ([4401, 4403, 4408, 4410].includes(closeCode)) {
                  const grantCurrent = lease.invalidate ? lease.invalidate(grant) : true;
                  if (grantCurrent && !handshakeInFlight && !replacing && !relayAuthRejected && [4401, 4403, 4410].includes(closeCode)) {
                    if (connectedAt > 0 && now() - connectedAt >= PROVIDER_SHARE_LINKED_LIVE_LIMITS.stableConnectionMs) {
                      authRejectFailures.delete(authRejectKey(link));
                    }
                    relayAuthRejected = true;
                    recordAuthReject(created);
                  }
                }
              },
            });
            guard();
          } catch (error) {
            handshakeInFlight = false;
            opened?.close();
            created.connecting = false;
            settle(created, null);
            if (!ownerChanged(error) && (isAgentNetGuestAuthRejection(error) || isAgentNetDelegationExpired(error))) {
              lease.invalidate?.(delegation);
              if (isAgentNetGuestAuthRejection(error)) recordAuthReject(created);
              else if (lives.get(link.shareId) === created) created.transientFailures += 1;
            }
            throw error;
          }
          handshakeInFlight = false;
          connectedAt = now();
          const socket = opened;
          created.connecting = false;
          created.api = api; created.socket = socket;
          settle(created, socket);
          emit({ kind: 'ready', shareId: link.shareId, hostPeer });
          let renewal: unknown, ended = false, backingOff = false;
          const schedule = (retry: boolean) => {
            if (ended || !created.api?.delegation) return;
            cancel(created, renewal);
            backingOff = retry;
            const expiresIn = created.api.delegation.expiresAt - now();
            const backoff = retry ? jitteredTransientBackoffMs(created.transientFailures, created.serverRetryUntil, now(), sources.random) : 0;
            const delay = retry
              ? (expiresIn > 0 ? Math.min(backoff, expiresIn) : backoff)
              : Math.max(PROVIDER_SHARE_LINKED_LIVE_LIMITS.renewFloorMs, expiresIn - PROVIDER_SHARE_LINKED_LIVE_LIMITS.renewLeadMs);
            renewal = later(created, () => { renewal = undefined; backingOff = false; void renew(); }, delay);
          };
          const renew = async () => {
            let attemptedDelegation: Delegation | undefined;
            try {
              guard(); if (ended || created.socket !== socket) return;
              if (created.serverRetryUntil > now()) {
                if ((created.api?.delegation?.expiresAt ?? 0) <= now()) socket.close();
                else schedule(true);
                return;
              }
              const cooldownBefore = created.serverRetryUntil;
              const next = await lease.acquire(); guard(); if (ended || created.socket !== socket) return;
              attemptedDelegation = next;
              const nextApi = createApi(route, identity, next, api.transport);
              replacing = true;
              await socket.replaceClient(nextApi);
              replacing = false;
              guard();
              created.api = nextApi;
              authRejectFailures.delete(authRejectKey(link));
              resetFailures(created, cooldownBefore);
              schedule(false);
            } catch (error) {
              replacing = false;
              if (ownerChanged(error)) return;
              if (isAgentNetGuestAuthRejection(error) || isAgentNetDelegationExpired(error)) {
                lease.invalidate?.(attemptedDelegation ?? created.api?.delegation);
                if (lives.get(link.shareId) !== created) return;
                if (isAgentNetGuestAuthRejection(error)) {
                  if (recordAuthReject(created)) return;
                } else {
                  created.transientFailures += 1;
                }
                if (!ended && created.socket === socket) schedule(true);
                return;
              }
              if (ended || created.socket !== socket) return;
              if (noteLeaseFailure(created, error) === 'transient' && lives.get(link.shareId) === created) schedule(true);
            }
          };
          created.wakeRenew = () => {
            if (ended || created.socket !== socket || !backingOff || created.serverRetryUntil > now()) return;
            cancel(created, renewal);
            renewal = undefined;
            backingOff = false;
            void renew();
          };
          schedule(false);
          socket.once('close', () => {
            ended = true;
            cancel(created, renewal);
            if (!relayAuthRejected && connectedAt > 0 && now() - connectedAt >= PROVIDER_SHARE_LINKED_LIVE_LIMITS.stableConnectionMs) {
              authRejectFailures.delete(authRejectKey(link));
            }
            created.wakeRenew = undefined;
            if (created.socket === socket) {
              created.socket = undefined; created.api = undefined;
              emit({ kind: 'closed', shareId: link.shareId, hostPeer });
            }
          });
          return socket as never;
        },
      });
    } catch (error) {
      created.stopped = true;
      lease.close();
      business.close();
      sources.log.warn(`share ${short(link.shareId)} socket could not be prepared: ${String(error)}`);
      return;
    }
    created.client = client;
    created.offIssue = client.onConnectionIssue(issue => {
      if (issue?.kind !== 'device-removed') return;
      created.connecting = false;
      settle(created, null);
    });
    lives.set(link.shareId, created);
    client.start();
  }

  function wakeLive(live: Live, reason: LinkedWakeReason) {
    const at = now();
    if (live.serverRetryUntil > at) return;
    if (reason === 'host-online' && at - live.lastWakeAt < LINKED_JOIN_LIMITS.hostReconnectWakeFloorMs) return;
    live.lastWakeAt = at;
    if (live.socket) {
      if (reason === 'system-resume') live.client?.restartConnection(reason);
      else live.wakeRenew?.();
      return;
    }
    if (!live.client || live.client.getConnectionIssue()?.kind === 'device-removed') return;
    if (reason === 'network-changed') live.client.notifyNetworkChanged();
    live.client.connectNow(reason, { keepInFlightAttempt: true });
  }

  function linkOf(peer: string): { link: JoinedLink; deviceId: string } | null {
    const p = parseProviderSharePeer(peer);
    if (p?.role !== 'host') return null;
    const link = sources.joined().find(j => j.shareId === p.shareId);
    return link ? { link, deviceId: p.deviceId } : null;
  }

  function usable(shareId: string): Live | undefined {
    const live = lives.get(shareId);
    if (!live) return undefined;
    try { live.guard(); return live; } catch { return undefined; }
  }

  function sessionSocket(peer: string): AgentNetAppSocket | null | undefined {
    try {
      const found = linkOf(peer);
      if (!found) return undefined;
      const live = usable(found.link.shareId);
      if (found.deviceId === found.link.route.hostDeviceId) return live?.socket ?? null;
      if (!live?.socket?.scopedPeerTarget(peer) && !sources.notedExecutor(found.link.shareId, found.deviceId)) return undefined;
      return live?.socket ?? null;
    } catch {
      return undefined;
    }
  }

  function isConnecting(peer: string): boolean {
    const found = linkOf(peer);
    if (!found) return false;
    if (found.deviceId !== found.link.route.hostDeviceId && !sources.notedExecutor(found.link.shareId, found.deviceId)) return false;
    const live = usable(found.link.shareId);
    return !!live && !live.socket && live.connecting && live.serverRetryUntil <= now();
  }

  function wait(peer: string, maxWaitMs: number): Promise<AgentNetAppSocket | null> {
    const found = linkOf(peer);
    const live = found ? usable(found.link.shareId) : undefined;
    if (!live) return Promise.resolve(null);
    if (live.socket) return Promise.resolve(live.socket);
    if (!live.connecting || live.serverRetryUntil > now() || maxWaitMs <= 0) return Promise.resolve(null);
    return new Promise(resolve => {
      let done = false;
      let timer: unknown;
      const finish = (socket: AgentNetAppSocket | null) => {
        if (done) return;
        done = true;
        cancel(live, timer);
        live.waiters.delete(finish);
        resolve(socket);
      };
      timer = later(live, () => finish(null), Math.ceil(maxWaitMs));
      live.waiters.add(finish);
    });
  }

  const port: LinkedJoinedLive = {
    install,
    stop,
    wake: shareId => { const live = lives.get(shareId); if (live) wakeLive(live, 'host-online'); },
    deviceRemoved: shareId => lives.get(shareId)?.client?.getConnectionIssue()?.kind === 'device-removed',
    holdOff(shareId, link, retryAt) {
      const live = lives.get(shareId);
      if (live && sameLink(live.link, link) && stillCurrent(live)) live.serverRetryUntil = Math.max(live.serverRetryUntil, retryAt);
    },
  };

  return {
    port,
    sessionSocket,
    isConnecting,
    wait,
    wake(reason: Exclude<LinkedWakeReason, 'host-online'>) {
      for (const link of sources.joined()) install(link);
      for (const live of lives.values()) wakeLive(live, reason);
    },
    onSocketState(listener: (event: LinkedSocketEvent) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    live: (shareId: string) => {
      const live = lives.get(shareId);
      return live ? { connecting: live.connecting, socket: live.socket ?? null, serverRetryUntil: live.serverRetryUntil, transientFailures: live.transientFailures } : null;
    },
    stopAll() {
      for (const shareId of [...lives.keys()]) stop(shareId);
      authRejectFailures.clear();
    },
  };
}
