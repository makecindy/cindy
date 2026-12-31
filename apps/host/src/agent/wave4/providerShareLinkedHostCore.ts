import { createHash, randomBytes } from 'node:crypto';
import { AgentNetSharingClient, AgentNetSharingError, type SharingRequestOptions } from '@cindy/agent-net';
import { agentNetSharingSubject, type DelegationRequest } from '@cindy/agent-net-protocol';
import { identityFromSeed, signature } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { parseProviderSharePeer, providerShareGuestPeer } from '@cindy/device-link';
import {
  LINKED_SHARES_LIMITS, findHostedGuest, fitHostedVaultBudget, hostedGuestKey, linkedVaultValid, nextHostedGuestAt,
  sameLinkedRoute, withHostedGuest, withPendingUnlink, withoutHostedGuests,
  type HostedGuest, type HostedLink, type JoinedLink, type LinkRoute, type LinkedGuestRef, type LinkedSharesVault,
} from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import {
  parseProviderShareAgentNetLinkRequest, type ProviderShareAgentNetLinkResponse,
} from '../../../../desktop/src/shared/providerShareAgentNetLink.js';
import { createLinkedJoiner, type ProviderShareLinkedJoinSources } from './providerShareLinkedJoinCore.js';
import {
  createLinkedLive, type LinkedLiveTimers, type LinkedScopedBinding, type LinkedScopedSocketOpener, type ProviderShareLinkedLiveSources,
} from './providerShareLinkedLiveCore.js';

export const PROVIDER_SHARE_LINKED_HOST_NOTES = {
  scope: '状态按 scope()（属主作用域键加登录代次）建立；代次一换整份退场，旧状态的所有调用报 AGENT_NET_OWNER_CHANGED，业务客户端一并关闭。',
  authority: '每次落盘前捕获统一写权，写前和替换文件前都复核；拿不到写权时撤回和待解绑仍然生效（准入立即拒绝），只是不落盘，也不向服务器发撤回请求。',
  tombstones: '撤回和待解绑按存储文件记下墓碑，重新打开存储（代次切换、桌面改过文件后重读）时重新套用，直到一次成功落盘把它们写进文件才清掉；同一来宾或同一分享重新登记成功落盘时，墓碑随这次落盘一起清掉。这样落盘失败也不会让被撤回的来宾回来。',
  withdraw: '拿到写权就向服务器撤回授权，不看本地是否保存成功；撤回途中核对属主作用域和写权，不要求还是同一份内存状态。',
  concurrent: '落盘前重读密文，与上次读到或写出的不一致（桌面同时写过）就丢弃整份状态并报 AGENT_NET_LINKED_SHARES_CHANGED，不覆盖。',
  invalidate: '来宾重新登记（换钥）、被淘汰、被撤回，以及分享进入待解绑时，都调用执行委托（6c-3）的 invalidate，让之前捕获的授权失效。',
  superseded: '登记请求发出前记下撤回序号；服务器答复时这个来宾已被撤回、或这个分享已进入待解绑，就丢弃这次答复、不写回来宾，返回 link-failed，来宾需要重新发起登记。',
  grantless: '调用方拿不到写权时传 null，apply 只改内存、不落盘，也不在这里重新捕获写权；只有落盘本身失败才算没保存。',
  retry: 'reconcile 只要还有待解绑没推进（落盘失败、没有写权、没有成员客户端或服务器失败），就返回下一次可推进的时间（至多 unlinkRetryMs 后），不返回 null；属主换了才返回 null。',
  unsaved: '内存里有没落盘的改动（无写权的撤权、服务器 remove 成功后清理待解绑时写权丢了、换网络直接丢弃的待解绑）时记 unsaved；reconcile 拿到写权就先把当前内存整份补存（文件被桌面改过则照常退场重读，墓碑保证撤权与解绑不回来），补存成功前一直返回重试时间。补存的是当前内存，期间新登记的来宾和分享会一并保存，不会被误删。重开存储时只要还有墓碑（上次撤权、解绑或退出加入没存上，三种都算）就记 unsaved，写权回来无需别的写入即可补存。补存失败不挡本轮：属主不再拥有的分享照常在内存拒绝、记墓碑并让执行委托失效，再返回重试时间；但只要内存还有没存上的改动就不向服务器发解绑（写入时才发现文件被改等情况下内存可能已过时），等存储落盘后再解绑；补存时存储被改过而退场，就按新读出的存储重来一次（重新捕获写权、核对代次）。',
  route: '来宾换到新路由登记时，同一分享在旧路由下的其他来宾随之移除，也调用 invalidate 让它们之前捕获的授权失效。',
  admission: '准入记活跃时落盘若发现存储已被改过而退场旧状态，这次准入改用重新读出的存储再判一次（不再记活跃），不凭旧状态放行。',
  stale: '向服务器发解绑前重读存储密文：桌面在上次失败后改过存储（例如重新登记了这个分享并存回来宾双钥）就退场旧状态，按新读出的存储重来一次，只解绑新存储里仍是待解绑的分享，不凭内存里过时的待解绑删掉桌面刚恢复的服务器链接；没有待解绑时不重读，读不出就等下次重试。',
  provisional: '重开存储时由解绑墓碑套成待解绑的分享先算暂定：拒绝来访，但 reconcile 用属主列表确认前，其他写入（登记、活动、撤权、加入方提交与退出）都按存储里原来的样子（去掉已撤权来宾）写回，墓碑留着；属主仍不拥有才由 reconcile 确认写成待解绑。这样桌面重新登记后的任何先到写入都不会把待解绑写进文件、再引出 remove。内存里已待解绑、存储里还没记下的分享（暂定的，或本次 reconcile 刚标记还没存上的），其来宾被撤权时也按存储那份记墓碑、撤回授权，属主重新拥有后重读存储也不会让它回来。',
  reowned: 'reconcile 先清掉属主重新拥有的分享的解绑墓碑：开关关再开或换代次期间桌面重新登记了同一分享时，重开存储不再把它改回待解绑、也不向服务器发 remove；当前内存里它已因墓碑或本次未存上的解绑成了待解绑，就退场按存储重读。撤权与退出加入的墓碑不受影响；只清当前代次所在存储的墓碑，其他存储不受这次属主列表影响。',
  joiner: '加入方（L2）与属主侧共用同一份存储、写权和墓碑：退出加入按 [shareId, seed] 记墓碑，落盘失败或重开存储后仍保持退出。',
  live: '加入方套接字（L3）在提供 liveNet 时由这里装好交给加入方；套接字守卫要求同一份状态仍是当前、加入方仍满足条件、该链接种子与成员未变。状态退场（换属主、存储被改）时停掉全部套接字，由下一轮加入方调用按需重装。调用方自带 joiner.live 时以调用方为准。',
  member: '属主客户端必须是官方服务、账号网络、本机设备的直连成员客户端；supportsLinked 缺省视为不支持，返回 relay-unsupported。',
} as const;

export interface LinkedVaultCodec {
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

export interface LinkedVaultStore {
  readonly id: string;
  read(): string | null;
  write(cipher: string, check: () => void): void;
}

export interface LinkedBusinessClient {
  request(resource: string, options: SharingRequestOptions): Promise<unknown>;
  close(): void;
}

export interface LinkedGuestOrigin { server: string; networkId: string; rootPublicKey: string; hostDeviceId: string }

export interface ProviderShareLinkedHostSources {
  scope(): string | null;
  device(): string | null;
  realm(): 'cn' | 'global';
  official(): string | null;
  member(): AgentNetClient | null;
  supportsLinked(base: string, rootPublicKey: string): boolean;
  codec(): LinkedVaultCodec | null;
  vault(scope: string): LinkedVaultStore;
  authority: { capture(): { check(): void } };
  executors: { invalidate(shareId: string, memberId?: string, device?: string): void };
  business(route: LinkRoute, member: AgentNetClient, seed: string, check: () => void): LinkedBusinessClient;
  log: { info(message: string): void; warn(message: string): void };
  now?(): number;
  joiner?: ProviderShareLinkedJoinSources;
  liveNet?: ProviderShareLinkedLiveNet;
}

export interface ProviderShareLinkedLiveNet {
  binding(): LinkedScopedBinding | null;
  node(): LinkedScopedSocketOpener | null;
  user(): string | null;
  transport: ProviderShareLinkedLiveSources['transport'];
  timers: LinkedLiveTimers;
  business(route: LinkRoute, seed: string, check: () => void): AgentNetSharingClient;
  random?(): number;
  factories?: Pick<ProviderShareLinkedLiveSources, 'createClient' | 'createLease' | 'createApi'>;
}

interface State {
  key: string;
  store: LinkedVaultStore;
  codec: LinkedVaultCodec;
  cipher: string | null;
  vault: LinkedSharesVault;
  business: Map<string, LinkedBusinessClient>;
  persistedAt: Map<string, number>;
  lastTouchSaveAt: number;
  unlinkRetryAt: Map<string, number>;
  unsaved: boolean;
  saved: LinkedSharesVault;
  provisional: Set<string>;
}

type Grant = { check(): void };

const MAX_SERVER_RETRY_AFTER_MS = 30 * 60_000;
const short = (id: string) => id.slice(0, 8);
const ownerChanged = () => new Error('AGENT_NET_OWNER_CHANGED');

export function admittedLinkedGuest(hosted: HostedLink, api: AgentNetClient | null, request: DelegationRequest): HostedGuest | null {
  if (hosted.pendingUnlink || request.kind !== 'provider-share' || !api || hosted.route.networkId !== request.networkId
    || hosted.route.rootPublicKey !== api.rootPublicKey || hosted.route.networkId !== api.certificate.networkId
    || hosted.route.server !== api.base || hosted.route.hostDeviceId !== request.hostDeviceId
    || api.identity.deviceId !== request.hostDeviceId) return null;
  return findHostedGuest(hosted, { memberId: request.scope.memberId, guestDeviceId: request.guestDeviceId,
    guestSigningKey: request.guestSigningKey, guestTransportKey: request.guestTransportKey }) ?? null;
}

export function createProviderShareLinkedHost(sources: ProviderShareLinkedHostSources) {
  const now = () => sources.now?.() ?? Date.now();
  let state: State | null = null;
  let closed = false;
  const tombstones = new Map<string, { revoked: Map<string, LinkedGuestRef>; unlinked: Set<string>; forgotten: Set<string> }>();
  const withdrawnAt = new Map<string, number>();
  let withdrawals = 0;
  const shareMark = (shareId: string) => JSON.stringify(['share', shareId]);
  const joinedMark = (link: { shareId: string; seed: string }) => JSON.stringify([link.shareId, link.seed]);

  function tombstonesFor(id: string) {
    let entry = tombstones.get(id);
    if (!entry) { entry = { revoked: new Map(), unlinked: new Set(), forgotten: new Set() }; tombstones.set(id, entry); }
    return entry;
  }

  function restrict(id: string, vault: LinkedSharesVault, unlink = true): LinkedSharesVault {
    const entry = tombstones.get(id);
    if (!entry) return vault;
    return { ...vault, hosted: vault.hosted.map(h => unlink && entry.unlinked.has(h.shareId)
      ? (h.pendingUnlink ? h : { ...h, guests: [], pendingUnlink: true as const })
      : { ...h, guests: h.guests.filter(g => !entry.revoked.has(hostedGuestKey(h.shareId, g))) }),
      joined: vault.joined.filter(j => !entry.forgotten.has(joinedMark(j))) };
  }

  function reowned(owned: ReadonlyMap<string, ReadonlySet<string>>) {
    const key = sources.scope();
    if (closed || !key) return;
    let id: string;
    try { id = state?.key === key ? state.store.id : sources.vault(key).id; } catch { return; }
    const entry = tombstones.get(id);
    if (!entry) return;
    let reread = false;
    for (const shareId of entry.unlinked) {
      if (!owned.has(shareId)) continue;
      entry.unlinked.delete(shareId);
      if (state?.store.id === id && state.vault.hosted.some(h => h.shareId === shareId && h.pendingUnlink)) reread = true;
    }
    if (entry.revoked.size + entry.unlinked.size + entry.forgotten.size === 0) tombstones.delete(id);
    if (reread) retire();
  }

  function retire() {
    const s = state;
    state = null;
    live?.stopAll();
    if (s) for (const client of s.business.values()) client.close();
  }

  function guard(s: State) {
    if (closed || state !== s || sources.scope() !== s.key) throw ownerChanged();
  }

  function durable(s: State, vault: LinkedSharesVault): LinkedSharesVault {
    const held = (h: HostedLink) => h.pendingUnlink && s.provisional.has(h.shareId);
    if (!vault.hosted.some(held)) return vault;
    const revoked = tombstones.get(s.store.id)?.revoked;
    const hosted: HostedLink[] = [];
    for (const h of vault.hosted) {
      if (!held(h)) { hosted.push(h); continue; }
      const saved = s.saved.hosted.find(f => f.shareId === h.shareId);
      if (saved) hosted.push({ ...saved, guests: saved.guests.filter(g => !revoked?.has(hostedGuestKey(h.shareId, g))) });
    }
    return { ...vault, hosted };
  }

  function encode(s: State, vault: LinkedSharesVault) {
    guard(s);
    const cipher = s.codec.encrypt(JSON.stringify(durable(s, vault)));
    guard(s);
    return cipher;
  }

  function open(): State {
    if (closed) throw ownerChanged();
    const key = sources.scope();
    if (!key) throw ownerChanged();
    if (state?.key === key) return state;
    retire();
    const codec = sources.codec();
    if (!codec) throw new Error('AGENT_NET_LINKED_SHARES_UNAVAILABLE');
    const store = sources.vault(key);
    const cipher = store.read();
    let vault: LinkedSharesVault;
    if (cipher === null) vault = { version: 1, seed: randomBytes(32).toString('base64url'), hosted: [], joined: [] };
    else {
      if (Buffer.byteLength(cipher, 'utf8') > LINKED_SHARES_LIMITS.vaultBytes) throw new Error('AGENT_NET_LINKED_SHARES_UNAVAILABLE');
      let saved: unknown;
      try { saved = JSON.parse(codec.decrypt(cipher)); } catch { throw new Error('AGENT_NET_LINKED_SHARES_UNREADABLE'); }
      if (!linkedVaultValid(saved)) throw new Error('AGENT_NET_LINKED_SHARES_UNREADABLE');
      vault = saved;
    }
    if (sources.scope() !== key || closed) throw ownerChanged();
    const saved = restrict(store.id, vault, false);
    vault = restrict(store.id, vault);
    const marks = tombstones.get(store.id);
    const unsaved = !!marks && marks.revoked.size + marks.unlinked.size + marks.forgotten.size > 0;
    const provisional = new Set(saved.hosted.filter(h => !h.pendingUnlink && marks?.unlinked.has(h.shareId)).map(h => h.shareId));
    state = { key, store, codec, cipher, vault, business: new Map(), persistedAt: new Map(), lastTouchSaveAt: 0, unlinkRetryAt: new Map(), unsaved,
      saved, provisional };
    return state;
  }

  function tryOpen(): State | null {
    try { return open(); } catch (error) {
      if ((error as Error | null)?.message !== 'AGENT_NET_OWNER_CHANGED') sources.log.warn(`linked shares unavailable: ${String(error)}`);
      return null;
    }
  }

  function persist(s: State, grant: Grant, encrypted?: string) {
    grant.check();
    guard(s);
    if (s.store.read() !== s.cipher) {
      retire();
      throw new Error('AGENT_NET_LINKED_SHARES_CHANGED');
    }
    const cipher = encrypted ?? encode(s, s.vault);
    if (Buffer.byteLength(cipher, 'utf8') > LINKED_SHARES_LIMITS.vaultBytes) throw new Error('AGENT_NET_LINKED_SHARES_TOO_LARGE');
    const written = durable(s, s.vault);
    s.store.write(cipher, () => { guard(s); grant.check(); });
    s.cipher = cipher;
    s.saved = written;
    s.unsaved = false;
    s.persistedAt.clear();
    for (const shareId of s.provisional) if (!s.vault.hosted.some(h => h.shareId === shareId && h.pendingUnlink)) s.provisional.delete(shareId);
    if (s.provisional.size) tombstones.set(s.store.id, { revoked: new Map(), unlinked: new Set(s.provisional), forgotten: new Set() });
    else tombstones.delete(s.store.id);
  }

  function apply(s: State, vault: LinkedSharesVault, label: string, grant: Grant | null) {
    s.vault = vault;
    s.unsaved = true;
    if (!grant) return false;
    try {
      persist(s, grant);
      return true;
    } catch (error) {
      if ((error as Error | null)?.message !== 'AGENT_NET_OWNER_CHANGED') sources.log.warn(`could not save ${label}: ${String(error)}`);
      return false;
    }
  }

  function hostMember(): AgentNetClient | null {
    const api = sources.member(), base = sources.official(), device = sources.device();
    if (!api || !base || !device || api.delegation || api.base !== base || !api.certificate.networkId.startsWith('account:')
      || api.identity.deviceId !== device || api.certificate.deviceId !== device) return null;
    return api;
  }

  function business(s: State, route: LinkRoute, member: AgentNetClient) {
    const key = JSON.stringify([route.server, route.networkId, route.rootPublicKey, member.certificate.signature]);
    const existing = s.business.get(key);
    if (existing) return existing;
    const client = sources.business(route, member, s.vault.seed, () => guard(s));
    s.business.set(key, client);
    return client;
  }

  function hostedFor(s: State, shareId: string, api: AgentNetClient | null): HostedLink | null {
    const hosted = s.vault.hosted.find(h => h.shareId === shareId);
    return hosted && !hosted.pendingUnlink && api && hosted.route.networkId === api.certificate.networkId
      && hosted.route.rootPublicKey === api.rootPublicKey && hosted.route.hostDeviceId === api.identity.deviceId
      && hosted.route.server === api.base ? hosted : null;
  }

  function invalidate(refs: Iterable<LinkedGuestRef>) {
    for (const ref of refs) sources.executors.invalidate(ref.shareId, ref.memberId, ref.deviceId);
  }

  async function link(controller: string, raw: unknown): Promise<ProviderShareAgentNetLinkResponse> {
    const peer = parseProviderSharePeer(controller);
    const request = parseProviderShareAgentNetLinkRequest(raw);
    if (!peer || peer.role !== 'guest' || !request) throw new Error('[INVALID_PARAMS] Invalid Agent-Net link request');
    const api = hostMember();
    if (!api) return { unavailable: 'agent-net-off' };
    if (!sources.supportsLinked(api.base, api.rootPublicKey)) return { unavailable: 'relay-unsupported' };
    const s = open();
    const since = withdrawals;
    const grant = sources.authority.capture();
    const route: LinkRoute = { server: api.base, networkId: api.certificate.networkId, rootPublicKey: api.rootPublicKey,
      hostDeviceId: api.identity.deviceId, region: sources.realm() };
    grant.check();
    try {
      await business(s, route, api).request('/api/device-link/provider-shares/linked', { method: 'POST', body: { shareId: peer.shareId } });
    } catch (error) {
      guard(s);
      const status = error instanceof AgentNetSharingError ? error.status : 0;
      const code = error instanceof AgentNetSharingError ? error.code : '';
      sources.log.warn(`linking share ${short(peer.shareId)} on Agent-Net failed (${status || (error instanceof Error ? error.message : 'error')})`);
      if (status === 404) return { unavailable: 'relay-unsupported' };
      if (status === 429) {
        const retryAfterMs = error instanceof AgentNetSharingError && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt)
          ? Math.min(MAX_SERVER_RETRY_AFTER_MS, Math.max(0, Math.ceil(error.retryAt - now())))
          : undefined;
        return retryAfterMs && retryAfterMs > 0 ? { unavailable: 'rate-limited', retryAfterMs } : { unavailable: 'rate-limited' };
      }
      if (code === 'LINKED_SHARE_LIMIT' || status === 403 || status === 409) return { unavailable: 'limit-reached' };
      return { unavailable: 'link-failed' };
    }
    guard(s);
    const guest = { shareId: peer.shareId, memberId: peer.memberId, deviceId: peer.deviceId };
    const prior = s.vault.hosted.find(h => h.shareId === peer.shareId);
    const moved = prior && !sameLinkedRoute(prior.route, route)
      ? prior.guests.filter(g => !(g.memberId === guest.memberId && g.deviceId === guest.deviceId)) : [];
    if ((withdrawnAt.get(hostedGuestKey(peer.shareId, guest)) ?? 0) > since || (withdrawnAt.get(shareMark(peer.shareId)) ?? 0) > since) {
      sources.log.warn(`linking share ${short(peer.shareId)} superseded by a revocation; dropping`);
      return { unavailable: 'link-failed' };
    }
    const merged = withHostedGuest(s.vault, { ...guest, signingKey: request.signingKey, transportKey: request.transportKey }, route, now());
    if (!merged) return { unavailable: 'link-failed' };
    const fitted = fitHostedVaultBudget({ ...s.vault, hosted: merged.hosted }, vault => encode(s, vault), peer.shareId, guest);
    if (!fitted) {
      sources.log.warn(`linked share vault size budget exceeded for ${short(peer.shareId)}; refusing write to keep vault readable`);
      return { unavailable: 'link-failed' };
    }
    const previous = s.vault;
    s.vault = fitted.vault;
    try { persist(s, grant, fitted.encrypted); } catch (error) {
      if (state === s) s.vault = previous;
      throw error;
    }
    invalidate([guest]);
    invalidate(moved.map(g => ({ shareId: peer.shareId, memberId: g.memberId, deviceId: g.deviceId })));
    invalidate(merged.evicted.map(g => ({ shareId: peer.shareId, memberId: g.memberId, deviceId: g.deviceId })));
    invalidate(fitted.evicted.map(e => ({ shareId: e.shareId, memberId: e.guest.memberId, deviceId: e.guest.deviceId })));
    if (merged.evicted.length + fitted.evicted.length > 0) {
      sources.log.warn(`linked share guests evicted to stay within limits (${merged.evicted.length + fitted.evicted.length})`);
    }
    sources.log.info(`share ${short(peer.shareId)} member ${short(peer.memberId)} may use Agent-Net`);
    return { route };
  }

  function touch(s: State, shareId: string, guest: HostedGuest) {
    const at = now();
    const nextAt = nextHostedGuestAt(s.vault, at, guest);
    const key = hostedGuestKey(shareId, guest);
    let anchor = s.persistedAt.get(key);
    if (nextAt > guest.at) {
      if (anchor === undefined) {
        anchor = Math.min(guest.at, at);
        s.persistedAt.set(key, anchor);
      }
      guest.at = nextAt;
    } else if (anchor === undefined) {
      return;
    }
    if (at < anchor) {
      anchor = at;
      s.persistedAt.set(key, anchor);
    }
    if (at - anchor < LINKED_SHARES_LIMITS.guestActivityPersistMs
      || (at >= s.lastTouchSaveAt && at - s.lastTouchSaveAt < LINKED_SHARES_LIMITS.guestTouchSaveCooldownMs)) return;
    s.lastTouchSaveAt = at;
    let grant: Grant;
    try { grant = sources.authority.capture(); } catch { return; }
    apply(s, s.vault, 'linked share guest activity', grant);
  }

  function admission(request: DelegationRequest): boolean | null {
    return admit(request, true);
  }

  function admit(request: DelegationRequest, record: boolean): boolean | null {
    if (request.kind !== 'provider-share') return null;
    const s = tryOpen();
    if (!s) return null;
    const hosted = s.vault.hosted.find(h => h.shareId === request.resourceId);
    if (!hosted) return null;
    const guest = admittedLinkedGuest(hosted, hostMember(), request);
    if (!guest) return false;
    if (!record) return true;
    touch(s, hosted.shareId, guest);
    return state === s ? true : admit(request, false);
  }

  async function withdraw(key: string, grant: Grant, targets: LinkedGuestRef[]) {
    const api = hostMember();
    if (!api) return;
    const current = () => {
      if (closed || sources.scope() !== key) throw ownerChanged();
      grant.check();
    };
    current();
    const { grants } = await api.request<{ grants: Array<{ id: string; kind?: string; resourceId?: string;
      scope?: { memberId?: string }; guestDeviceId?: string }> }>('GET', '/grants');
    current();
    for (const d of Array.isArray(grants) ? grants : []) {
      if (d?.kind !== 'provider-share' || !targets.some(t => t.shareId === d.resourceId && t.memberId === d.scope?.memberId
        && t.deviceId === d.guestDeviceId)) continue;
      current();
      await api.request('DELETE', '/grants/' + encodeURIComponent(d.id)).catch(() => undefined);
      current();
    }
  }

  async function revokeGuests(match: (controller: string) => boolean): Promise<void> {
    const s = tryOpen();
    if (!s) return;
    const hit = (ref: LinkedGuestRef) => match(providerShareGuestPeer(ref.shareId, ref.memberId, ref.deviceId));
    const { hosted, removed } = withoutHostedGuests(s.vault, hit);
    const held = withoutHostedGuests({ ...s.saved, hosted: s.saved.hosted.filter(h => !h.pendingUnlink
      && s.vault.hosted.some(v => v.shareId === h.shareId && v.pendingUnlink)) }, hit).removed;
    removed.push(...held.filter(ref => !removed.some(r => hostedGuestKey(r.shareId, r) === hostedGuestKey(ref.shareId, ref))));
    if (!removed.length) return;
    const marks = tombstonesFor(s.store.id);
    for (const ref of removed) {
      marks.revoked.set(hostedGuestKey(ref.shareId, ref), ref);
      withdrawnAt.set(hostedGuestKey(ref.shareId, ref), ++withdrawals);
    }
    invalidate(removed);
    let grant: Grant | null = null;
    try { grant = sources.authority.capture(); } catch (error) {
      sources.log.warn(`linked share revocation not saved yet: ${String(error)}`);
    }
    apply(s, { ...s.vault, hosted }, 'linked share revocation', grant);
    if (!grant) return;
    await withdraw(s.key, grant, removed).catch((error: unknown) => sources.log.warn(`withdrawing linked share grants failed: ${String(error)}`));
  }

  function dropHosted(s: State, shareId: string, grant: Grant) {
    const current = s.vault.hosted.find(h => h.shareId === shareId);
    if (!current?.pendingUnlink) return;
    apply(s, { ...s.vault, hosted: s.vault.hosted.filter(h => h !== current) }, 'linked share cleanup', grant);
  }

  function reconcile(owned: ReadonlyMap<string, ReadonlySet<string>>): Promise<{ nextAt: number | null }> {
    return reconcileOnce(owned, true);
  }

  async function reconcileOnce(owned: ReadonlyMap<string, ReadonlySet<string>>, reopen: boolean): Promise<{ nextAt: number | null }> {
    reowned(owned);
    const s = tryOpen();
    if (!s) return { nextAt: null };
    if (s.provisional.size) { s.provisional.clear(); s.unsaved = true; }
    let grant: Grant | null = null;
    try { grant = sources.authority.capture(); } catch { grant = null; }
    const ours = () => state === s || (state === null && !closed && sources.scope() === s.key);
    const later = () => ours() && (s.unsaved || s.vault.hosted.some(h => h.pendingUnlink)) ? now() + LINKED_SHARES_LIMITS.unlinkRetryMs : null;
    if (s.unsaved && grant) {
      apply(s, s.vault, 'linked share changes', grant);
      if (state !== s) return reopen && ours() ? reconcileOnce(owned, false) : { nextAt: later() };
    }
    const pending = withPendingUnlink(s.vault, owned);
    if (pending) {
      for (const shareId of pending.marked) {
        tombstonesFor(s.store.id).unlinked.add(shareId);
        withdrawnAt.set(shareMark(shareId), ++withdrawals);
      }
      for (const h of s.vault.hosted) if (!owned.has(h.shareId)) sources.executors.invalidate(h.shareId);
      if (!apply(s, { ...s.vault, hosted: pending.hosted }, 'linked share cleanup', grant)) return { nextAt: later() };
    }
    const api = hostMember();
    if (!api || !grant || s.unsaved || !s.vault.hosted.some(h => h.pendingUnlink)) return { nextAt: later() };
    let reread: string | null;
    try { reread = s.store.read(); } catch { return { nextAt: later() }; }
    if (reread !== s.cipher) {
      retire();
      return reopen && ours() ? reconcileOnce(owned, false) : { nextAt: later() };
    }
    const at = now();
    const work: Promise<void>[] = [];
    let nextAt: number | null = null;
    for (const h of s.vault.hosted) {
      if (!h.pendingUnlink) continue;
      const retryAt = s.unlinkRetryAt.get(h.shareId) ?? 0;
      if (retryAt > at) { nextAt = nextAt === null ? retryAt : Math.min(nextAt, retryAt); continue; }
      if (h.route.server !== api.base || h.route.networkId !== api.certificate.networkId) { dropHosted(s, h.shareId, grant); continue; }
      const until = at + LINKED_SHARES_LIMITS.unlinkRetryMs;
      s.unlinkRetryAt.set(h.shareId, until);
      nextAt = nextAt === null ? until : Math.min(nextAt, until);
      const shareId = h.shareId, check = grant;
      work.push((async () => {
        check.check();
        await business(s, h.route, api).request(`/api/device-link/provider-shares/linked/${encodeURIComponent(shareId)}/remove`,
          { method: 'POST', body: {} });
        if (state !== s) return;
        s.unlinkRetryAt.delete(shareId);
        dropHosted(s, shareId, check);
      })().catch(() => undefined));
    }
    await Promise.all(work);
    const settled = s.vault.hosted.some(h => h.pendingUnlink) ? nextAt : null, flush = ours() && s.unsaved ? now() + LINKED_SHARES_LIMITS.unlinkRetryMs : null;
    return { nextAt: settled === null ? flush : flush === null ? settled : Math.min(settled, flush) };
  }

  function hosted(shareId: string): boolean {
    const s = tryOpen();
    return !!s && !!hostedFor(s, shareId, hostMember());
  }

  function executorSource(input: { shareId: string; memberId: string; guestDeviceId: string }): {
    route: LinkedGuestOrigin; guest: { signingKey: string; transportKey: string } | null;
  } | null {
    const s = tryOpen();
    const api = hostMember();
    const link = s && hostedFor(s, input.shareId, api);
    if (!link) return null;
    const guest = link.guests.find(g => g.memberId === input.memberId && g.deviceId === input.guestDeviceId);
    return {
      route: Object.freeze({ server: link.route.server, networkId: link.route.networkId, rootPublicKey: link.route.rootPublicKey,
        hostDeviceId: link.route.hostDeviceId }),
      guest: guest ? Object.freeze({ signingKey: guest.signingKey, transportKey: guest.transportKey }) : null,
    };
  }

  const liveNet = sources.liveNet;
  const live: ReturnType<typeof createLinkedLive> | null = liveNet ? createLinkedLive({
    binding: () => liveNet.binding(),
    node: () => liveNet.node(),
    current(link) {
      const s = state;
      if (!s) throw ownerChanged();
      guard(s);
      if (sources.joiner?.eligible() !== true
        || !s.vault.joined.some(j => j.shareId === link.shareId && j.seed === link.seed && j.memberId === link.memberId)) throw ownerChanged();
    },
    device: () => sources.device(),
    guestSubject(route) {
      const user = liveNet.user();
      return user ? agentNetSharingSubject(user, sources.realm(), route.region) : null;
    },
    business(route, check) {
      const s = state;
      if (!s) throw ownerChanged();
      return liveNet.business(route, s.vault.seed, () => { guard(s); check(); });
    },
    transport: liveNet.transport,
    joined: (): readonly JoinedLink[] => joiner.joined(),
    notedExecutor: (shareId, device): boolean => joiner.notedExecutor(shareId, device),
    leave: (shareId, link): void => { joiner.leave(shareId, link); },
    hostUnavailable: (shareId, link): void => { joiner.relink(shareId, link).catch((error: unknown) => sources.log.warn(`linked share relink failed: ${String(error)}`)); },
    timers: liveNet.timers,
    now,
    random: liveNet.random,
    log: sources.log,
    ...liveNet.factories,
  }) : null;
  const joinerSources: ProviderShareLinkedJoinSources | undefined = sources.joiner && live && !sources.joiner.live
    ? { ...sources.joiner, eligible: () => sources.joiner!.eligible(), live: live.port }
    : sources.joiner;

  const joiner = createLinkedJoiner<State>({
    open,
    tryOpen,
    current: s => state === s && !closed,
    guard,
    capture() { try { return sources.authority.capture(); } catch { return null; } },
    commit(s, vault, grant) {
      const previous = s.vault;
      s.vault = vault;
      try { persist(s, grant); } catch (error) {
        if (state === s) s.vault = previous;
        throw error;
      }
    },
    apply,
    forgotten: (s, link) => { tombstonesFor(s.store.id).forgotten.add(joinedMark(link)); },
    device: () => sources.device(),
    official: () => sources.official(),
    realm: () => sources.realm(),
    now,
    log: sources.log,
    sources: joinerSources,
  });

  return {
    link,
    admission,
    revokeGuests,
    reconcile,
    hosted,
    executorSource,
    joiner,
    live,
    close() { closed = true; retire(); },
  };
}

export type ProviderShareLinkedHost = ReturnType<typeof createProviderShareLinkedHost>;

export function createLinkedBusinessClient(input: {
  route: LinkRoute;
  member?: AgentNetClient;
  seed: string;
  device: string;
  fetch: typeof fetch;
  identityCard(nonce: string, check: () => void): Promise<{ card: string; expiresAt: string }>;
  check(): void;
}): AgentNetSharingClient {
  const identity = identityFromSeed('cindy-agent-net/linked-sharing-business/1', input.seed, input.device);
  return new AgentNetSharingClient({
    base: input.route.server, networkId: input.route.networkId, rootPublicKey: input.route.rootPublicKey,
    signer: { identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
      random: async () => randomBytes(18).toString('base64url') },
    hash: (bytes: Uint8Array) => createHash('sha256').update(bytes).digest(),
    assertCurrent: input.check,
    fetch: input.fetch,
    memberAuthorization: input.member ? (method, resource, body) => { input.check(); return input.member!.header(method, resource, body); } : undefined,
    getIdentityCard: nonce => input.identityCard(nonce, input.check),
  });
}
