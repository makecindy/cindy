import {
  providerShareLinkRegion,
  providerShareParsers,
  type ProviderShareInvitationIntent,
  type ProviderShareLinkPreview,
  type ProviderShareReceived,
  type ProviderShareRequestState,
} from '@cindy/device-link';
import {
  isAuthoritativeCrossRegionListDenial,
  type CrossRegion,
} from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import type { ProviderShareGuestCrossRegion } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import type { ProviderShareGuestRequestSources } from '../../../../desktop/src/main/device-link/providerShareGuestRequestCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  createHostCrossRegionReceived,
  type HostCrossRegionPeerRead,
  type HostCrossRegionPorts,
  type HostCrossRegionReadScope,
  type HostCrossRegionReceived,
} from './providerShareCrossRegionHostCore.js';

export const HOST_CROSS_REGION_GUEST_NOTES = {
  dormant: '只提供工厂，没有生产导入者，不注册通道、不启动轮询、不开计时器；目录刷新只在调用时发生，调用方的申请轮询沿用 GR 的既有计时。',
  scope: '每次请求开始时记下账号和代次，每个等待点和每次发出前都核对，变了就按 Account changed 拒绝，结果不写回、不写标记。',
  credential: '对端区的来宾凭据只在本次运行、当前账号和代次下由 /session 取得，换号、代次变化、停止或对端明确拒绝时丢弃；读失败不丢弃，也不清列表。',
  absence: '跨区缺席只认 B3 的权威确认：退出、申请、撤回开始前先撤回该区的缺席证明，退出后的刷新失败时分享保留并标为不可用，不当已删除。',
  recovery: '目录恢复（收藏、重试单个分享、分组找回、等待就绪）按区最多每 recoveryIntervalMs 一次对端读取，同一作用域内先复用相同区的在途或排队读取，节流只限制新读取。退出后重新确认名单，明确的用户命令不受此限。',
} as const;

type Region = CrossRegion;
type Crossing = ProviderShareGuestRequestSources['crossRegion'];
type Dispatch = () => void;

export interface HostCrossRegionDevice {
  id: string;
  name: string;
  platform: string;
}

export interface HostCrossRegionPeerRequest {
  credential?: string;
  beforeDispatch: Dispatch;
  signal?: AbortSignal;
}

export interface HostCrossRegionGuestPorts extends Omit<HostCrossRegionPorts, 'readPeerList'> {
  peerBase(region: Region): Promise<string>;
  peerRequest(base: string, path: string, body: unknown, init: HostCrossRegionPeerRequest): Promise<Record<string, unknown>>;
  identityCard(purpose: 'share-request' | 'share-session', nonce: string, beforeDispatch: Dispatch): Promise<unknown>;
  device(): HostCrossRegionDevice | null;
  sha256Hex(value: string): string;
  recoveryIntervalMs?: number;
}

interface Recovery {
  signal: AbortSignal;
  region: Region;
  next: number;
  group?: { revision: number; promise: Promise<void> };
  wait?: Promise<void>;
  departures: Set<Promise<void>>;
}

interface PeerSession {
  signal: AbortSignal;
  account: string;
  epoch: string;
  base: string;
  credential: string;
  expiresAt: number;
}

interface Scope {
  account: string;
  epoch: string;
  live(): void;
  current(): boolean;
}

const RECOVERY_INTERVAL_MS = 30_000;

function accountChanged(): never {
  throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Account changed');
}

function notConnected(message: string): never {
  throwIpcError('DEVICE_LINK_NOT_CONNECTED', message);
}

function card(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 8192) throwIpcError('PROVIDER_SHARE_IDENTITY_INVALID', 'Identity card unavailable');
  return value;
}

function alreadyMember(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'PROVIDER_SHARE_ALREADY_MEMBER';
}

export function createHostCrossRegionGuest(ports: HostCrossRegionGuestPorts) {
  const clock = ports.clock ?? { wall: () => Date.now(), mono: () => performance.now() };
  const interval = ports.recoveryIntervalMs ?? RECOVERY_INTERVAL_MS;
  const sessions = new Map<Region, PeerSession>();
  let recovery: Recovery | undefined;

  function recoveryFor(region: Region): Recovery {
    const signal = received.recovery(region)?.signal ?? accountChanged();
    if (recovery?.signal !== signal || recovery.region !== region) {
      recovery = { signal, region, next: -Infinity, departures: new Set() };
    }
    return recovery;
  }

  function begin(): Scope {
    const account = ports.account();
    const epoch = ports.epoch();
    if (!account || epoch === null) accountChanged();
    const region = ports.peerRegion();
    const signal = recoveryFor(region).signal;
    const current = () => !signal.aborted && ports.account() === account && ports.epoch() === epoch
      && ports.peerRegion() === region && received.recovery(region)?.signal === signal;
    return { account, epoch, current, live: () => { if (!current()) accountChanged(); } };
  }

  function session(region: Region): PeerSession | null {
    const entry = sessions.get(region);
    if (!entry) return null;
    if (entry.signal === received.recovery(region)?.signal && entry.account === ports.account() && entry.epoch === ports.epoch()) return entry;
    sessions.delete(region);
    return null;
  }

  async function readPeerList(region: Region, scope: HostCrossRegionReadScope): Promise<HostCrossRegionPeerRead> {
    const owner = begin();
    const check = () => { scope.signal.throwIfAborted(); if (!scope.isCurrent()) accountChanged(); owner.live(); };
    try {
      const device = ports.device() ?? notConnected('This computer has no device identity for provider sharing');
      const base = await ports.peerBase(region);
      check();
      const identityCard = card(await ports.identityCard('share-session', ports.sha256Hex(device.id), check));
      check();
      const value = await ports.peerRequest(base, '/session', {
        identityCard, deviceId: device.id, deviceName: device.name, platform: device.platform,
      }, { beforeDispatch: check, signal: scope.signal });
      check();
      sessions.delete(region);
      const shares = providerShareParsers.receivedList(value);
      if (shares.some(share => share.owner.region !== region)) {
        throwIpcError('INTERNAL', 'Cross-region share list contained mismatched owner region');
      }
      const credential = value.credential === null || value.credential === undefined ? null : providerShareParsers.secret(value.credential);
      const expiresAt = credential ? Date.parse(providerShareParsers.timestamp(value.expiresAt)) : 0;
      if (shares.length > 0 && credential) sessions.set(region, { signal: scope.signal, account: owner.account, epoch: owner.epoch, base, credential, expiresAt });
      else sessions.delete(region);
      return { shares, credentialPresent: credential !== null };
    } catch (error) {
      if (scope.isCurrent() && owner.current() && isAuthoritativeCrossRegionListDenial(error)) sessions.delete(region);
      throw error;
    }
  }

  const received: HostCrossRegionReceived = createHostCrossRegionReceived({
    ...ports, readPeerList,
    epoch() {
      const epoch = ports.epoch();
      return epoch === null ? null : JSON.stringify([epoch, ports.peerRegion()]);
    },
  });
  ports.onScopeChange?.(() => sessions.clear());

  function warn(message: string, error: unknown) {
    ports.log?.warn(message, { error: error instanceof Error ? error.message : String(error) });
  }

  async function markPresent(scope: Scope, region: Region): Promise<void> {
    if (!scope.current()) return;
    await received.markPresent(region).catch(error => warn('cross-region marker write failed', error));
  }

  async function recoverMembership(scope: Scope, region: Region, error: unknown): Promise<void> {
    if (!alreadyMember(error) || !scope.current()) return;
    received.invalidate(region);
    await markPresent(scope, region);
    if (scope.current()) await received.refresh(region);
  }

  function join(region: Region, current: Recovery, initial: Promise<void>, initialSeen: Iterable<Promise<void>> = []): Promise<void> {
    if (current.wait) return current.wait;
    const signal = current.signal;
    const seen = new Set<Promise<void>>(initialSeen);
    let run!: Promise<void>;
    run = (async () => {
      try {
        let active: Promise<void> | null = initial;
        while (active) {
          seen.add(active);
          await active;
          if (signal.aborted) return;
          const latest = received.recovery(region);
          if (!latest || latest.signal !== signal) return;
          const departures = [...current.departures].filter(entry => !seen.has(entry));
          if (departures.length) {
            for (const entry of departures) seen.add(entry);
            active = Promise.all(departures).then(() => {});
            continue;
          }
          if (current.group?.revision === latest.revision && !seen.has(current.group.promise)) {
            active = current.group.promise;
            continue;
          }
          if (latest.pending && !seen.has(latest.pending)) {
            active = latest.pending;
            continue;
          }
          active = null;
        }
      } finally {
        if (current.wait === run) current.wait = undefined;
      }
    })();
    current.wait = run;
    return run;
  }

  function throttled(region: Region, group = false): Promise<void> | undefined {
    const state = received.recovery(region);
    if (!state) return undefined;
    const current = recoveryFor(region);
    if (current.departures.size) {
      const departures = [...current.departures];
      return join(region, current, Promise.all(departures).then(() => {}), departures);
    }
    if (current.group?.revision === state.revision) return join(region, current, current.group.promise);
    if (state.pending) return join(region, current, state.pending);
    const now = clock.mono();
    if (now < current.next) return undefined;
    current.next = now + interval;
    if (!group) return join(region, current, received.refresh(region));
    const scope = begin();
    received.invalidate(region);
    const promise = markPresent(scope, region).then(() => scope.current() ? received.refresh(region) : undefined);
    current.group = { revision: received.recovery(region)?.revision ?? state.revision, promise };
    const clear = () => { if (current.group?.promise === promise) current.group = undefined; };
    void promise.then(clear, clear);
    return join(region, current, promise);
  }

  async function requestCard(scope: Scope, invitation: string, dispatch: Dispatch): Promise<string> {
    const value = card(await ports.identityCard('share-request', ports.sha256Hex(invitation), dispatch));
    scope.live();
    return value;
  }

  function requests(guard: Dispatch, background: Dispatch = () => {}): Crossing {
    return {
      async preview(region, invitation): Promise<ProviderShareLinkPreview> {
        const scope = begin();
        const dispatch = () => { scope.live(); guard(); };
        const base = await ports.peerBase(region);
        scope.live();
        const identityCard = await requestCard(scope, invitation, dispatch);
        const value = await ports.peerRequest(base, '/preview', { invitation, identityCard }, { beforeDispatch: dispatch })
          .catch(async (error: unknown) => { await recoverMembership(scope, region, error); throw error; });
        scope.live();
        return providerShareParsers.preview(value);
      },
      async sendRequest(region, invitation) {
        const scope = begin();
        const dispatch = () => { scope.live(); guard(); };
        const base = await ports.peerBase(region);
        scope.live();
        const identityCard = await requestCard(scope, invitation, dispatch);
        received.invalidate(region);
        const value = await ports.peerRequest(base, '/requests', { invitation, identityCard }, { beforeDispatch: dispatch })
          .catch(async (error: unknown) => { await recoverMembership(scope, region, error); throw error; });
        const result = { state: providerShareParsers.requestState(value), requestToken: providerShareParsers.secret(value.requestToken) };
        await markPresent(scope, region);
        scope.live();
        return result;
      },
      async getRequest(region, requestId, requestToken): Promise<ProviderShareRequestState> {
        const scope = begin();
        const base = await ports.peerBase(region);
        scope.live();
        const value = await ports.peerRequest(base, `/requests/${encodeURIComponent(requestId)}`, { requestToken },
          { beforeDispatch: () => { scope.live(); background(); } });
        scope.live();
        return providerShareParsers.requestState(value);
      },
      async withdraw(region, requestId, requestToken) {
        const scope = begin();
        const base = await ports.peerBase(region);
        scope.live();
        received.invalidate(region);
        await ports.peerRequest(base, `/requests/${encodeURIComponent(requestId)}/withdraw`, { requestToken },
          { beforeDispatch: () => { scope.live(); guard(); } });
      },
      async leave(memberId, onLeft) {
        const region = ports.peerRegion();
        if (!received.received().some(share => share.memberId === memberId)) return false;
        const scope = begin();
        const current = recoveryFor(region);
        const finished = Promise.withResolvers<void>();
        current.departures.add(finished.promise);
        try {
          let peer = session(region);
          if (!peer || !(peer.expiresAt > clock.wall())) {
            await received.refresh(region);
            scope.live();
            peer = session(region);
          }
          if (!peer || !(peer.expiresAt > clock.wall())) notConnected('Cross-region share is not connected');
          received.invalidate(region);
          await ports.peerRequest(peer.base, `/received/${encodeURIComponent(memberId)}/leave`, {},
            { credential: peer.credential, beforeDispatch: () => { scope.live(); guard(); } });
          if (!scope.current()) return true;
          received.invalidate(region);
          onLeft();
          if (scope.current()) await received.refresh(region);
          return true;
        } finally {
          current.departures.delete(finished.promise);
          finished.resolve();
        }
      },
      refresh: region => received.refresh(region),
      waitForReceived: () => waitForReceived(),
    };
  }

  async function waitForReceived(): Promise<boolean> {
    if (!ports.account() || ports.epoch() === null) return false;
    const region = ports.peerRegion();
    const state = received.recovery(region);
    if (!state) return false;
    const current = recoveryFor(region);
    if (!state.confirmed || state.pending || current.departures.size) await throttled(region);
    if (state.signal.aborted) return false;
    const latest = received.recovery(region);
    return latest?.signal === state.signal && latest.confirmed && !current.departures.size;
  }

  async function resolve(intent: ProviderShareInvitationIntent): Promise<Region> {
    const region = ports.peerRegion();
    let base: string;
    try {
      base = await ports.peerBase(region);
    } catch {
      throwIpcError('REGION_MISMATCH', 'This link belongs to another Cindy service');
    }
    if (providerShareLinkRegion(intent, { peer: base }) !== 'peer') throwIpcError('INVALID_PARAMS', 'Unknown provider share service');
    return region;
  }

  const guestCrossRegion: ProviderShareGuestCrossRegion = {
    received: () => received.received(),
    isShareListUnavailable: shareId => received.isShareListUnavailable(shareId),
    hasUnconfirmedReceivedList: () => received.hasUnconfirmedReceivedList(),
    membershipConfirmedRegions: () => received.membershipConfirmedRegions(),
    unavailableShareIds: () => received.unavailableShareIds(),
    confirmedRegionBudgets: () => received.confirmedRegionBudgets(),
    confirmedRegions: () => received.confirmedRegions(),
    isReceivedComplete: () => received.isReceivedComplete(),
    isReceivedReady: () => received.isReceivedReady(),
    ensureReceivedForFavorites(regions) {
      const region = ports.peerRegion();
      if (!ports.account() || ports.epoch() === null || !regions.includes(region) || received.isReceivedComplete()) return;
      void throttled(region);
    },
    retryReceivedForShare(shareId) {
      if (!received.isShareListUnavailable(shareId)) return undefined;
      if (!received.received().some((share: ProviderShareReceived) => share.shareId === shareId && share.status === 'active')) return undefined;
      return throttled(ports.peerRegion());
    },
    restoreReceivedForRemoteGroup(shareIds) {
      if (shareIds.length === 0 || !ports.account() || ports.epoch() === null) return Promise.resolve();
      const present = new Set(received.received().map(share => share.shareId));
      if (shareIds.every(id => present.has(id))) return Promise.resolve();
      return throttled(ports.peerRegion(), true) ?? Promise.resolve();
    },
    waitForReceived,
    start: () => {},
    stop() {
      received.stop();
      sessions.clear();
      recovery = undefined;
    },
  };

  return { received, requests, resolve, guestCrossRegion };
}

export type HostCrossRegionGuest = ReturnType<typeof createHostCrossRegionGuest>;
