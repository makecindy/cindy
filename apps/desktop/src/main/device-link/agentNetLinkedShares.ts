/**
 * Device Link（V1）供应商分享改走 Agent-Net
 * （docs/dev-rules/protocol-compatibility/agent-net-linked-provider-shares.md）。
 *
 * 授权不动，只换线路：成员关系、暂停、移除、额度都还是原来的 V1 分享，没有新的申请与批准。
 * - 受邀者（两边都开着官方 Agent-Net 时）在已认证的 Device Link 分享连接上把自己为这个分享生成的
 *   Agent-Net 公钥报给分享者电脑（PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL）。
 * - 分享者电脑在自己的 Agent-Net 服务上登记这个分享（只说明分享在这台电脑上，不带成员），记下这把钥匙，
 *   之后只给登记过的钥匙、且本机 V1 成员表仍有效的受邀者签放行证（最长 30 分钟，自动续签）。
 * - 受邀者拿到放行证后，这个分享的会话（建链、调用、推送）与附件走 Agent-Net；连接没起来、被撤、
 *   连续失败时整体照旧走 Device Link，不会一半走一边。
 * 本机记录放在账号作用域内的加密文件里（linked-shares-v1.enc），旧版本不读它，降级后自然回到 Device Link。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { safeStorage } from 'electron';
import {
  DeviceLinkClient, parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer,
  type DeviceLinkClientOptions, type InvokeResultPayload, type ProviderShareReceived, type RoutedDeviceLinkClient,
} from '@cindy/device-link';
import { AgentNetSharingClient, AgentNetSharingError, AgentNetSharingTransport,
  type AgentNetAppSocket, type SharingExecutorInput } from '@cindy/agent-net';
import { identityFromSeed, signature, verifyCertificate, verifyDelegation, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { MAX_GRANT_LIFETIME_MS, agentNetMediaBinding, agentNetSharingSubject, delegationPayload,
  type Delegation, type DelegationRequest } from '@cindy/agent-net-protocol';
import type { DeviceLinkPeerLinkView, DeviceLinkProviderShareRouteView } from '../../shared/deviceLinkIpc.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getActiveAuthRealm, getAuthState, getCurrentUserId, getDeviceId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import {
  PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL, parseProviderShareAgentNetLinkRequest, parseProviderShareAgentNetLinkResponse,
  type ProviderShareAgentNetLinkResponse, type ProviderShareAgentNetLinkRoute,
} from '../../shared/providerShareAgentNetLink.js';
import * as agentNetRuntime from './agentNetRuntime.js';
import { agentNetRequiresEncryption, currentAgentNetClient, currentAgentNetExecutorCertificate,
  currentAgentNetScopedTarget, isAgentNetActive, openScopedAgentNetAppSocket,
  supportsLinkedProviderShares } from './agentNetRuntime.js';
import { officialAgentNetBase } from './agentNetOfficial.js';
import { openLinkWebSocket } from './linkWebSocket.desktop.js';
import { relayDataPath, secureStorageAvailable } from './selfHostedRelayConfig.js';
import { activeSelfHostedRelay } from './selfHostedRelayRouting.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';

const log = createLogger('agent-net:linked-shares');

/** 一个分享最多记多少台受邀设备的钥匙（同一成员同一台设备只留最新一把；触顶按最近活跃时间淘汰）。 */
const MAX_GUESTS_PER_SHARE = 512;
const MAX_LINKS = 1024;
/** `linked-shares-v1.enc` 落盘与读盘共用同一大小上限，确保写出的文件始终可重读。 */
const MAX_VAULT_BYTES = 2 * 1024 * 1024;
/**
 * 热路径设置缓存窗口：进程内通过 `writeDeviceLinkSetting` 切换开关会立刻清空 `settings-store` 缓存（0ms 生效），
 * 有界 `maxAgeMs` 仅避免每次 `scopedPeerTarget` / `send` / `transportAllowed` 都触发同步 `fs.statSync`。
 */
const AGENT_NET_HOT_SETTINGS_MAX_AGE_MS = 5_000;
/** 活跃访客续租时节流异步回写 vault：单设备距上次落盘超过 1 小时、且全 vault 距上次活跃回写超过 5 分钟才异步落盘。 */
const GUEST_ACTIVITY_PERSIST_MS = 60 * 60_000;
const GUEST_TOUCH_SAVE_COOLDOWN_MS = 5 * 60_000;
/** 分享者明确不支持、关着 Agent-Net 或服务端确认拒绝：30 分钟后再问（对端重启重连后可提前清除）。 */
const UNSUPPORTED_COOLDOWN_MS = 30 * 60_000;
/** 分享者离线重连（如重启升级完成）时立即清不支持冷却，但两次探测至少间隔 1 分钟防止抖动放大。 */
const RECONNECT_CLEAR_FLOOR_MS = 60_000;
/** 瞬态失败退避阶梯（5s → 10s → 30s → 60s → 2m → 5m 上限，带 0.7x–1.0x 抖动），绝不删盘或轮换密钥。 */
const TRANSIENT_BACKOFF_LADDER_MS = [5_000, 10_000, 30_000, 60_000, 120_000, 300_000] as const;
/** 瞬态退避在主机重新上线时允许提前唤醒的防抖下限。 */
const HOST_RECONNECT_WAKE_FLOOR_MS = 5_000;
/** 404 需连续两次确认才判定为服务端取消登记/回滚，避免滚动发版或单次状态过期误删密钥。 */
const CONFIRMED_NOT_FOUND_LIMIT = 2;
/** 主机确认在线且连续拿不到签名时，用同一把已有密钥幂等补登记（不轮换 seed），每 5 分钟最多一次。 */
const RELINK_ON_HOST_UNAVAILABLE_STREAK = 3;
const RELINK_MIN_INTERVAL_MS = 5 * 60_000;
/** 多条待迁移分享串行收敛间隔，避免等待下一轮 60s 列表轮询。 */
const LINK_NEXT_SHARE_PACING_MS = 100;
const EXECUTOR_PROOF_WAIT_MS = 4_000;
const EXECUTOR_PROOF_REFRESH_DELAY_MS = 400;
const MAX_EXECUTOR_CAS_RETRIES = 4;
const MAX_HOST_DELEGATION_CACHE = 1024;
const MAX_NOTED_EXECUTORS = 512;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_SERVER_RETRY_AFTER_MS = 30 * 60_000;

function jitteredTransientBackoffMs(failures: number, serverRetryUntil = 0, now = Date.now()): number {
  const index = Math.min(Math.max(0, failures - 1), TRANSIENT_BACKOFF_LADDER_MS.length - 1);
  const base = TRANSIENT_BACKOFF_LADDER_MS[index];
  const jittered = Math.round(base * (0.7 + Math.random() * 0.3));
  const serverWait = serverRetryUntil > now ? serverRetryUntil - now : 0;
  return serverWait > 0 ? serverWait + jittered : jittered;
}

type ScopedConnectionOptions = Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'>;
type ShareInvoke = (agentDeviceId: string, channel: string, args: unknown[]) => Promise<InvokeResultPayload>;
/**
 * 这台电脑和这个分享对端的控制链路此刻是不是走在 Agent-Net 会话上（index.ts 按会话层装上）。附件跟着它走：会话层规定
 * 链路中途不换路，已经开在 Device Link 上的链路要等它结束、下一次建链才到会话上，在那之前附件也留在 Device Link。
 */
let controlOnSession: (peer: string) => boolean = () => false;
export function setLinkedShareControlTransport(check: ((peer: string) => boolean) | null): void { controlOnSession = check ?? (() => false); }
export interface LinkedShareSocketEvent {
  kind: 'ready' | 'closed';
  shareId: string;
  hostPeer: string;
}
const socketStateListeners = new Set<(event: LinkedShareSocketEvent) => void>();
export function onLinkedProviderShareSocketState(listener: (event: LinkedShareSocketEvent) => void): () => void {
  socketStateListeners.add(listener);
  return () => { socketStateListeners.delete(listener); };
}
function emitSocketState(event: LinkedShareSocketEvent): void {
  for (const listener of [...socketStateListeners]) {
    try { listener(event); } catch { /* An observer failure must not disrupt the link lifecycle. */ }
  }
}

type LinkRoute = ProviderShareAgentNetLinkRoute;
interface HostedGuest { memberId: string; deviceId: string; signingKey: string; transportKey: string; at: number }
/** `pendingUnlink`: the share is gone here, its service registration not yet confirmed removed (retried, never admits). */
interface HostedLink { shareId: string; route: LinkRoute; guests: HostedGuest[]; pendingUnlink?: true }
interface JoinedLink { shareId: string; memberId: string; seed: string; route: LinkRoute }
interface VaultFile { version: 1; seed: string; hosted: HostedLink[]; joined: JoinedLink[] }
interface CooldownEntry { until: number; kind: 'unsupported' | 'transient' | 'rate-limited'; failures: number }
interface Live {
  link: JoinedLink;
  client?: DeviceLinkClient;
  lease: AgentNetSharingTransport;
  api?: AgentNetClient;
  socket?: AgentNetAppSocket;
  transientFailures: number;
  notFoundFailures: number;
  hostUnavailableStreak: number;
  serverRetryUntil: number;
  lastWakeAt: number;
  lastRelinkAt: number;
  relinking: boolean;
  connecting: boolean;
  socketWaiters: Set<(socket: AgentNetAppSocket | null) => void>;
  wakeRenew?: () => void;
  offIssue?: () => void;
}
interface State {
  key: string;
  file: string;
  vault: VaultFile;
  guard(): void;
  live: Map<string, Live>;
  business: Map<string, AgentNetSharingClient>;
  cooldown: Map<string, CooldownEntry>;
  attemptAt: Map<string, number>;
  hostDevices: Map<string, string>;
  hostOnline: Map<string, boolean>;
  notedExecutors: Map<string, number>;
  guestPersistedAt: Map<string, number>;
  lastTouchSaveAt: number;
  lastPoll: Parameters<typeof linkReceivedProviderShares>[0] | null;
  linking: string | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

let state: State | null = null;
let bound: { client: RoutedDeviceLinkClient; options: ScopedConnectionOptions; offPresence?: () => void } | null = null;
/**
 * 按 vault 文件路径统一协调同步写盘与异步活跃落盘：
 * - 单路径同一时刻最多允许一个异步写盘在途（跨 State / 账号切换代次互斥）；
 * - 同步 `save()` 递增 `version`，若此时有异步写盘在途则暂存最新密文以兜底 rename 竞态，闲时立即释放。
 */
const vaultFileWrites = new Map<string, { version: number; inFlight: boolean; latestEncrypted: string | null }>();
const vaultFileWriteState = (file: string) => {
  let entry = vaultFileWrites.get(file);
  if (!entry) {
    entry = { version: 0, inFlight: false, latestEncrypted: null };
    vaultFileWrites.set(file, entry);
  }
  return entry;
};

const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const seedValid = (seed: unknown): seed is string => typeof seed === 'string' && /^[A-Za-z0-9_-]{43}$/.test(seed)
  && Buffer.from(seed, 'base64url').toString('base64url') === seed;
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const short = (id: string) => id.slice(0, 8);
const stripSlash = (value: string) => value.replace(/\/+$/, '');

function routeValid(route: unknown): route is LinkRoute {
  const r = route as LinkRoute | null;
  try {
    const url = new URL(r!.server);
    const secure = url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !!r && secure && !url.username && !url.password && !url.search && !url.hash && stripSlash(r.server) === r.server
      && typeof r.networkId === 'string' && ID.test(r.networkId) && typeof r.rootPublicKey === 'string' && KEY.test(r.rootPublicKey)
      && typeof r.hostDeviceId === 'string' && ID.test(r.hostDeviceId) && (r.region === 'cn' || r.region === 'global');
  } catch { return false; }
}
function vaultValid(value: unknown): value is VaultFile {
  const v = value as VaultFile | null;
  return !!v && v.version === 1 && seedValid(v.seed) && Array.isArray(v.hosted) && Array.isArray(v.joined)
    && v.hosted.length <= MAX_LINKS && v.joined.length <= MAX_LINKS
    && v.hosted.every(h => !!h && ID.test(h.shareId) && routeValid(h.route) && Array.isArray(h.guests) && h.guests.length <= MAX_GUESTS_PER_SHARE
      && (h.pendingUnlink === undefined || h.pendingUnlink === true)
      && h.guests.every(g => !!g && ID.test(g.memberId) && ID.test(g.deviceId) && KEY.test(g.signingKey) && KEY.test(g.transportKey) && Number.isSafeInteger(g.at)))
    && v.joined.every(j => !!j && ID.test(j.shareId) && ID.test(j.memberId) && seedValid(j.seed) && routeValid(j.route))
    && new Set(v.hosted.map(h => h.shareId)).size === v.hosted.length && new Set(v.joined.map(j => j.shareId)).size === v.joined.length;
}

function readVault(file: string): VaultFile {
  if (!fs.existsSync(file)) return { version: 1, seed: randomBytes(32).toString('base64url'), hosted: [], joined: [] };
  if (!secureStorageAvailable() || fs.statSync(file).size > MAX_VAULT_BYTES) throw new Error('AGENT_NET_LINKED_SHARES_UNAVAILABLE');
  let saved: unknown;
  try { saved = JSON.parse(safeStorage.decryptString(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64'))); }
  catch { throw new Error('AGENT_NET_LINKED_SHARES_UNREADABLE'); }
  if (!vaultValid(saved)) throw new Error('AGENT_NET_LINKED_SHARES_UNREADABLE');
  return saved;
}
function encryptVaultRaw(s: State, vault: VaultFile): string {
  s.guard();
  if (!secureStorageAvailable()) throw new Error('SECURE_STORAGE_UNAVAILABLE');
  const encrypted = safeStorage.encryptString(JSON.stringify(vault)).toString('base64'); s.guard();
  return encrypted;
}
function encryptVault(s: State, vault: VaultFile): string {
  const encrypted = encryptVaultRaw(s, vault);
  if (Buffer.byteLength(encrypted, 'utf8') > MAX_VAULT_BYTES) throw new Error('AGENT_NET_LINKED_SHARES_TOO_LARGE');
  return encrypted;
}
function writeEncryptedSync(file: string, encrypted: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(temporary, encrypted, { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, file); }
  catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
}
function save(s: State, vault: VaultFile, preEncrypted?: string): void {
  const encrypted = preEncrypted ?? encryptVault(s, vault);
  if (Buffer.byteLength(encrypted, 'utf8') > MAX_VAULT_BYTES) throw new Error('AGENT_NET_LINKED_SHARES_TOO_LARGE');
  writeEncryptedSync(s.file, encrypted);
  const entry = vaultFileWriteState(s.file);
  entry.version += 1;
  entry.latestEncrypted = entry.inFlight ? encrypted : null;
  s.vault = vault;
  s.guestPersistedAt.clear();
}

function resolveSocketWaiters(live: Live, socket: AgentNetAppSocket | null): void {
  if (live.socketWaiters.size === 0) return;
  const waiters = [...live.socketWaiters];
  live.socketWaiters.clear();
  for (const resolve of waiters) resolve(socket);
}
function clearRetryTimer(s: State): void {
  if (s.retryTimer !== null) {
    clearTimeout(s.retryTimer);
    s.retryTimer = null;
  }
}
function stopLive(live: Live): void {
  const hadSocket = live.socket !== undefined;
  live.offIssue?.();
  live.offIssue = undefined;
  live.connecting = false;
  live.wakeRenew = undefined;
  live.client?.stop(); live.lease.close();
  live.client = undefined; live.socket = undefined; live.api = undefined;
  resolveSocketWaiters(live, null);
  if (hadSocket) {
    emitSocketState({
      kind: 'closed',
      shareId: live.link.shareId,
      hostPeer: providerShareHostPeer(live.link.shareId, live.link.route.hostDeviceId),
    });
  }
}
function retire(s: State): void {
  clearRetryTimer(s);
  for (const live of s.live.values()) stopLive(live);
  for (const client of s.business.values()) client.close();
  s.live.clear(); s.business.clear();
  hostDelegationCache.clear();
}
/** 当前账号的记录；账号、作用域或登录服务变了就换一份（旧连接全部关掉）。 */
function owner(): State {
  const account = getCurrentUserId(), key = activeOwnerScopeKey(), auth = getClientEndpoint('authApiBaseUrl');
  if (!account || !getAuthState().isAuthenticated || isAppSessionBoundaryPending()) throw new Error('AGENT_NET_OWNER_CHANGED');
  if (state?.key === key) { state.guard(); return state; }
  if (state) retire(state);
  const guard = () => {
    if (!getAuthState().isAuthenticated || getCurrentUserId() !== account || activeOwnerScopeKey() !== key
      || isAppSessionBoundaryPending() || getClientEndpoint('authApiBaseUrl') !== auth) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  const file = relayDataPath('agent-net', 'linked-shares-v1.enc');
  state = { key, file, vault: readVault(file), guard, live: new Map(), business: new Map(),
    cooldown: new Map(), attemptAt: new Map(), hostDevices: new Map(), hostOnline: new Map(),
    notedExecutors: new Map(), guestPersistedAt: new Map(), lastTouchSaveAt: 0, lastPoll: null, linking: null, retryTimer: null };
  return state;
}
/** 热路径（会话选路、附件）只读已经打开的当前账号记录，不读盘、不抛错。 */
function currentState(): State | null {
  if (!state || isAppSessionBoundaryPending() || state.key !== activeOwnerScopeKey()) return null;
  try { state.guard(); return state; } catch { return null; }
}

function signer(identity: Identity) {
  return { identity, sign: async (value: string) => signature(identity.signingPrivateKey, value),
    random: async () => randomBytes(18).toString('base64url') };
}
function transportIdentity(shareId: string, seed: string): Identity {
  return identityFromSeed(JSON.stringify(['cindy-agent-net/linked-sharing-transport/1', 'provider-share', shareId]), seed, getDeviceId());
}
/** 与 Agent-Net 分享同一种附件分区：按网络、分享与成员隔开。 */
function mediaSlot(route: Pick<LinkRoute, 'rootPublicKey' | 'networkId'>, shareId: string, memberId: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['cindy-agent-net/sharing-media-slot/2',
    route.rootPublicKey, route.networkId, 'provider-share', shareId, memberId])).digest('hex').slice(0, 32);
  return [bytes.slice(0, 8), bytes.slice(8, 12), bytes.slice(12, 16), bytes.slice(16, 20), bytes.slice(20)].join('-');
}
function businessClient(s: State, route: LinkRoute, member?: AgentNetClient): AgentNetSharingClient {
  const key = JSON.stringify([route.server, route.networkId, route.rootPublicKey, member?.certificate.signature ?? null]);
  const existing = s.business.get(key); if (existing) return existing;
  const identity = identityFromSeed('cindy-agent-net/linked-sharing-business/1', s.vault.seed, getDeviceId());
  const client = new AgentNetSharingClient({ base: route.server, networkId: route.networkId, rootPublicKey: route.rootPublicKey,
    signer: signer(identity), hash, assertCurrent: s.guard, fetch: outboundFetch,
    memberAuthorization: member ? (method, resource, body) => { s.guard(); return member.header(method, resource, body); } : undefined,
    async getIdentityCard(nonce) {
      return serverApiFetch<{ card: string; expiresAt: string }>('/api/me/identity-card', { method: 'POST',
        body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
        baseUrl: () => { s.guard(); return getClientEndpoint('authApiBaseUrl'); }, timeoutMs: 12_000,
        cache: 'no-store', logLabel: '/api/me/identity-card', redactErrorDetails: true });
    } });
  s.business.set(key, client); return client;
}

// ─── 分享者电脑 ────────────────────────────────────────────────────────────────

/** 本机的官方 Agent-Net 主连接；关着、走自建中转、仅自建网络时为 null（第一版只在官方服务上换线路）。 */
function hostAgentNetClient(): AgentNetClient | null {
  if (readDeviceLinkSettings(false, AGENT_NET_HOT_SETTINGS_MAX_AGE_MS).agentNetEnabled !== true || activeSelfHostedRelay() || !isAgentNetActive()) return null;
  const base = officialAgentNetBase(), api = currentAgentNetClient();
  if (!base || !api || api.delegation || api.base !== base || !api.certificate.networkId.startsWith('account:')
    || api.identity.deviceId !== getDeviceId()) return null;
  return api;
}
const sameRoute = (a: LinkRoute | undefined, b: LinkRoute) => !!a && a.server === b.server && a.networkId === b.networkId
  && a.rootPublicKey === b.rootPublicKey && a.hostDeviceId === b.hostDeviceId && a.region === b.region;
const hostedGuestKey = (shareId: string, guest: Pick<HostedGuest, 'memberId' | 'deviceId'>) => `${shareId}\0${guest.memberId}\0${guest.deviceId}`;
/**
 * 返回全 vault 托管访客中最大的活跃时间戳，用于让登记与活跃刷新在系统时钟回拨期间保持单调递增，
 * 避免新登记或刚活跃的设备因写入较小的墙钟时间戳而在后续淘汰中被当作最旧记录挤出。
 */
function maxHostedGuestAt(vault: VaultFile, exclude?: HostedGuest): number {
  let maxAt = 0;
  for (const h of vault.hosted) {
    for (const g of h.guests) {
      if (g !== exclude && g.at > maxAt) maxAt = g.at;
    }
  }
  return maxAt;
}

/**
 * 刷新已登记访客的最近活跃时间：内存立即更新供 LRU 淘汰使用；落盘通过异步 `fs.promises` 在微任务后执行
 * （不阻塞主进程放行热路径），并受每设备 1 小时 + 全 vault 5 分钟冷却节流。若异步写盘期间有新的同步 `save()`
 * 发生，则放弃过期写入或在 rename 竞态后用最新内存状态补写一次；任何异常只告警，不阻断放行。
 */
function touchHostedGuest(s: State, shareId: string, guest: HostedGuest): void {
  const now = Date.now();
  const maxOtherAt = maxHostedGuestAt(s.vault, guest);
  const nextAt = now > maxOtherAt ? now : Math.min(Number.MAX_SAFE_INTEGER, maxOtherAt + 1);
  const key = hostedGuestKey(shareId, guest);
  let persistedAnchor = s.guestPersistedAt.get(key);
  if (nextAt > guest.at) {
    if (persistedAnchor === undefined) {
      // 首次标脏时记录墙钟锚点（时钟回拨时钳位到当前墙钟），使 1 小时落盘节流与单调 LRU 排序值解耦。
      persistedAnchor = Math.min(guest.at, now);
      s.guestPersistedAt.set(key, persistedAnchor);
    }
    guest.at = nextAt;
  } else if (persistedAnchor === undefined) {
    return;
  }
  if (now < persistedAnchor) {
    persistedAnchor = now;
    s.guestPersistedAt.set(key, persistedAnchor);
  }
  if (vaultFileWrites.get(s.file)?.inFlight || now - persistedAnchor < GUEST_ACTIVITY_PERSIST_MS
    || (now >= s.lastTouchSaveAt && now - s.lastTouchSaveAt < GUEST_TOUCH_SAVE_COOLDOWN_MS)) return;
  const entry = vaultFileWriteState(s.file);
  entry.inFlight = true;
  s.lastTouchSaveAt = now;
  void persistGuestActivityAsync(s, entry);
}
async function persistGuestActivityAsync(
  s: State,
  entry: { version: number; inFlight: boolean; latestEncrypted: string | null },
): Promise<void> {
  let temporary: string | null = null;
  try {
    await Promise.resolve();
    if (state !== s) return;
    const expectedVersion = entry.version;
    const flushedWallAt = Date.now();
    const flushedAt = new Map<string, number>();
    for (const h of s.vault.hosted) for (const g of h.guests) flushedAt.set(hostedGuestKey(h.shareId, g), g.at);
    const encrypted = encryptVault(s, s.vault);
    await fs.promises.mkdir(path.dirname(s.file), { recursive: true, mode: 0o700 });
    if (state !== s || entry.version !== expectedVersion) return;
    s.guard();
    temporary = s.file + '.' + randomUUID() + '.tmp';
    await fs.promises.writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
    if (state !== s || entry.version !== expectedVersion) return;
    s.guard();
    await fs.promises.rename(temporary, s.file);
    temporary = null;
    if (entry.version !== expectedVersion && entry.latestEncrypted) {
      // A newer synchronous save() (even on a subsequent owner State generation for the same file) landed while
      // rename() was in flight; re-apply its already-authorized ciphertext so the stale rename cannot roll it back.
      try { writeEncryptedSync(s.file, entry.latestEncrypted); }
      catch (error) { log.warn(`could not repair linked share vault after concurrent write: ${String(error)}`); }
      return;
    }
    entry.version += 1;
    if (state !== s) return;
    for (const h of s.vault.hosted) {
      for (const g of h.guests) {
        const key = hostedGuestKey(h.shareId, g);
        const savedAt = flushedAt.get(key);
        if (savedAt === undefined) continue;
        if (g.at === savedAt) s.guestPersistedAt.delete(key);
        else s.guestPersistedAt.set(key, Math.min(savedAt, flushedWallAt));
      }
    }
  } catch (error) {
    if ((error as Error)?.message !== 'AGENT_NET_OWNER_CHANGED') {
      log.warn(`could not persist linked share guest activity: ${String(error)}`);
    }
  } finally {
    if (temporary) await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    entry.inFlight = false;
    entry.latestEncrypted = null;
  }
}

/**
 * 保证待落盘的 `linked-shares-v1.enc` 最终密文不超过 `MAX_VAULT_BYTES`（2 MiB）：
 * 多分享累计接近上限时，跨分享按全局最久未活跃顺序淘汰旧访客（保护本次刚登记的访客，不动 pendingUnlink 占位），
 * 确保任意一次成功保存的文件在重启后都一定能被 `readVault()` 正常打开。
 */
function fitHostedVaultBudget(
  s: State,
  vault: VaultFile,
  protectedShareId: string,
  protectedGuest: Pick<HostedGuest, 'memberId' | 'deviceId'>,
): { vault: VaultFile; encrypted: string; evicted: Array<{ shareId: string; guest: HostedGuest }> } | null {
  let encrypted = encryptVaultRaw(s, vault);
  let bytes = Buffer.byteLength(encrypted, 'utf8');
  if (bytes <= MAX_VAULT_BYTES) return { vault, encrypted, evicted: [] };

  const hosted = vault.hosted.map(h => ({ ...h, guests: [...h.guests] }));
  const candidates: Array<{ shareIndex: number; shareId: string; guest: HostedGuest }> = [];
  for (let i = 0; i < hosted.length; i++) {
    const h = hosted[i];
    if (h.pendingUnlink) continue;
    for (const g of h.guests) {
      if (h.shareId === protectedShareId && g.memberId === protectedGuest.memberId && g.deviceId === protectedGuest.deviceId) continue;
      candidates.push({ shareIndex: i, shareId: h.shareId, guest: g });
    }
  }
  candidates.sort((a, b) => a.guest.at - b.guest.at);

  const evicted: Array<{ shareId: string; guest: HostedGuest }> = [];
  let cursor = 0;
  while (bytes > MAX_VAULT_BYTES && cursor < candidates.length) {
    const batch = Math.max(1, Math.min(candidates.length - cursor, Math.ceil((bytes - MAX_VAULT_BYTES) / 240)));
    const droppedByShare = new Map<number, Set<HostedGuest>>();
    for (let j = 0; j < batch; j++) {
      const item = candidates[cursor++];
      evicted.push({ shareId: item.shareId, guest: item.guest });
      let set = droppedByShare.get(item.shareIndex);
      if (!set) { set = new Set(); droppedByShare.set(item.shareIndex, set); }
      set.add(item.guest);
    }
    for (const [shareIndex, drop] of droppedByShare) {
      hosted[shareIndex].guests = hosted[shareIndex].guests.filter(g => !drop.has(g));
    }
    const candidateVault: VaultFile = { ...vault, hosted };
    encrypted = encryptVaultRaw(s, candidateVault);
    bytes = Buffer.byteLength(encrypted, 'utf8');
  }
  if (bytes > MAX_VAULT_BYTES) return null;
  return { vault: { ...vault, hosted }, encrypted, evicted };
}

/**
 * 受邀者经 Device Link 分享连接发来的登记请求。调用方（dispatch）已按本机 V1 成员表放行这个受邀者，
 * 委托执行电脑的短期授权也到不了这里。成功时返回本机所在的 Agent-Net 网络。
 */
export async function handleProviderShareAgentNetLink(controller: string, raw: unknown): Promise<ProviderShareAgentNetLinkResponse> {
  const peer = parseProviderSharePeer(controller);
  const request = parseProviderShareAgentNetLinkRequest(raw);
  if (!peer || peer.role !== 'guest' || !request) throw new Error('[INVALID_PARAMS] Invalid Agent-Net link request');
  const api = hostAgentNetClient();
  if (!api) return { unavailable: 'agent-net-off' };
  if (!supportsLinkedProviderShares(api.base, api.rootPublicKey)) return { unavailable: 'relay-unsupported' };
  const s = owner();
  const route: LinkRoute = { server: api.base, networkId: api.certificate.networkId, rootPublicKey: api.rootPublicKey,
    hostDeviceId: api.identity.deviceId, region: getActiveAuthRealm() };
  try {
    // 幂等：每次登记都确认一遍服务端那条记录在（服务端数据丢了也能自己补回来）。
    await businessClient(s, route, api).request('/api/device-link/provider-shares/linked', { method: 'POST', body: { shareId: peer.shareId } });
  } catch (error) {
    s.guard();
    const status = error instanceof AgentNetSharingError ? error.status : 0;
    const code = error instanceof AgentNetSharingError ? error.code : '';
    log.warn(`linking share ${short(peer.shareId)} on Agent-Net failed (${status || (error instanceof Error ? error.message : 'error')})`);
    if (status === 404) return { unavailable: 'relay-unsupported' };
    if (status === 429) {
      const retryAfterMs = error instanceof AgentNetSharingError && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt)
        ? Math.min(MAX_SERVER_RETRY_AFTER_MS, Math.max(0, Math.ceil(error.retryAt - Date.now())))
        : undefined;
      return retryAfterMs && retryAfterMs > 0
        ? { unavailable: 'rate-limited', retryAfterMs }
        : { unavailable: 'rate-limited' };
    }
    if (code === 'LINKED_SHARE_LIMIT' || status === 403 || status === 409) {
      return { unavailable: 'limit-reached' };
    }
    return { unavailable: 'link-failed' };
  }
  s.guard();
  const previous = s.vault.hosted.find(h => h.shareId === peer.shareId);
  const existingGuests = (sameRoute(previous?.route, route) ? previous!.guests : [])
    .filter(g => !(g.memberId === peer.memberId && g.deviceId === peer.deviceId));
  const maxAt = maxHostedGuestAt(s.vault);
  const now = Date.now();
  const newGuest: HostedGuest = {
    memberId: peer.memberId, deviceId: peer.deviceId,
    signingKey: request.signingKey, transportKey: request.transportKey,
    at: now > maxAt ? now : Math.min(Number.MAX_SAFE_INTEGER, maxAt + 1),
  };
  let evicted: HostedGuest[] = [];
  let retained: HostedGuest[];
  if (existingGuests.length >= MAX_GUESTS_PER_SHARE) {
    // Only evict from existing guests so clock rollback can never drop the just-registered guest.
    const ordered = [...existingGuests].sort((a, b) => a.at - b.at);
    const dropCount = ordered.length - (MAX_GUESTS_PER_SHARE - 1);
    evicted = ordered.slice(0, dropCount);
    retained = [...ordered.slice(dropCount), newGuest];
  } else {
    retained = [...existingGuests, newGuest];
  }
  const hosted = [...s.vault.hosted.filter(h => h.shareId !== peer.shareId), { shareId: peer.shareId, route, guests: retained }];
  if (hosted.length > MAX_LINKS) return { unavailable: 'link-failed' };
  const fitted = fitHostedVaultBudget(s, { ...s.vault, hosted }, peer.shareId, { memberId: peer.memberId, deviceId: peer.deviceId });
  if (!fitted) {
    log.warn('linked share vault size budget exceeded; refusing write to keep vault readable', {
      shareId: short(peer.shareId),
      limitBytes: MAX_VAULT_BYTES,
    });
    return { unavailable: 'link-failed' };
  }
  save(s, fitted.vault, fitted.encrypted);
  invalidateHostDelegationForGuest(peer.shareId, peer.memberId, peer.deviceId);
  if (evicted.length > 0) {
    const oldest = evicted[0];
    log.warn('linked share guest limit reached; evicted least recently active guests', {
      shareId: short(peer.shareId),
      limit: MAX_GUESTS_PER_SHARE,
      evictedCount: evicted.length,
      oldestMemberId: short(oldest.memberId),
      oldestDeviceId: short(oldest.deviceId),
      oldestActiveAt: oldest.at,
    });
  }
  if (fitted.evicted.length > 0) {
    const oldest = fitted.evicted[0];
    log.warn('linked share vault size budget reached; evicted globally least recently active guests', {
      shareId: short(peer.shareId),
      limitBytes: MAX_VAULT_BYTES,
      evictedCount: fitted.evicted.length,
      oldestShareId: short(oldest.shareId),
      oldestMemberId: short(oldest.guest.memberId),
      oldestDeviceId: short(oldest.guest.deviceId),
      oldestActiveAt: oldest.guest.at,
    });
  }
  log.info(`share ${short(peer.shareId)} member ${short(peer.memberId)} may use Agent-Net`);
  return { route };
}

/**
 * 放行证申请是不是本机登记过的旧分享：null 表示不是（交给原来的 Agent-Net 分享规则）。
 * 是的话只认登记过的那把钥匙；成员是否仍有效由调用方按本机 V1 成员表再核对。
 */
export function linkedProviderShareAdmission(request: DelegationRequest): boolean | null {
  if (request.kind !== 'provider-share') return null;
  let s: State;
  try { s = owner(); } catch { return null; }
  const hosted = s.vault.hosted.find(h => h.shareId === request.resourceId);
  if (!hosted) return null;
  if (hosted.pendingUnlink) return false;
  const api = hostAgentNetClient();
  if (!api || hosted.route.networkId !== request.networkId || hosted.route.rootPublicKey !== api.rootPublicKey
    || hosted.route.hostDeviceId !== request.hostDeviceId || api.identity.deviceId !== request.hostDeviceId) return false;
  const guest = hosted.guests.find(g => g.memberId === request.scope.memberId && g.deviceId === request.guestDeviceId
    && g.signingKey === request.guestSigningKey && g.transportKey === request.guestTransportKey);
  if (!guest) return false;
  touchHostedGuest(s, hosted.shareId, guest);
  return true;
}

/** 成员被暂停、移除或分享被删：忘掉他登记的钥匙，并撤掉已签的放行证（服务端随即断开他的 Agent-Net 连接）。 */
export function revokeLinkedProviderShareGuests(match: (controller: string) => boolean): void {
  let s: State;
  try { s = owner(); } catch { return; }
  const removed: Array<{ shareId: string; memberId: string; deviceId: string }> = [];
  const hosted = s.vault.hosted.map(h => ({ ...h, guests: h.guests.filter(g => {
    const hit = match(providerShareGuestPeer(h.shareId, g.memberId, g.deviceId));
    if (hit) removed.push({ shareId: h.shareId, memberId: g.memberId, deviceId: g.deviceId });
    return !hit;
  }) }));
  if (!removed.length) return;
  for (const target of removed) invalidateHostDelegationForGuest(target.shareId, target.memberId, target.deviceId);
  try { save(s, { ...s.vault, hosted }); } catch (error) { log.warn(`could not save linked share revocation: ${String(error)}`); }
  void withdrawGrants(s, removed).catch((error: unknown) => log.warn(`withdrawing linked share grants failed: ${String(error)}`));
}
async function withdrawGrants(s: State, targets: Array<{ shareId: string; memberId: string; deviceId: string }>): Promise<void> {
  // 本机此刻不在 Agent-Net 上：已签的放行证最多 30 分钟后失效，期间每次调用仍按成员表拒绝。
  const api = hostAgentNetClient(); if (!api) return;
  const { grants } = await api.request<{ grants: Delegation[] }>('GET', '/grants'); s.guard();
  for (const d of Array.isArray(grants) ? grants : []) {
    if (d?.kind !== 'provider-share' || !targets.some(t => t.shareId === d.resourceId && t.memberId === d.scope?.memberId
      && t.deviceId === d.guestDeviceId)) continue;
    await api.request('DELETE', '/grants/' + encodeURIComponent(d.id)).catch(() => undefined); s.guard();
  }
}

/** 取消登记失败（本机不在 Agent-Net 上、断网、服务出错）后，同一条记录多久再试一次。 */
const UNLINK_RETRY_MS = 10 * 60_000;
const unlinkRetryAt = new Map<string, number>();
const executorWrites = new Map<string, Promise<unknown>>();
const hostDelegationCache = new Map<string, { shareId: string; memberId: string; guestDeviceId: string; delegation: Delegation }>();

function guestDelegationKey(api: AgentNetClient, input: Pick<SharingExecutorInput, 'shareId' | 'memberId' | 'guestDeviceId'>): string {
  return JSON.stringify([api.base, api.certificate.networkId, api.identity.deviceId, input.shareId, input.memberId, input.guestDeviceId]);
}
function rememberHostDelegation(
  key: string,
  input: Pick<SharingExecutorInput, 'shareId' | 'memberId' | 'guestDeviceId'>,
  delegation: Delegation,
): void {
  hostDelegationCache.delete(key);
  if (hostDelegationCache.size >= MAX_HOST_DELEGATION_CACHE) {
    hostDelegationCache.delete(hostDelegationCache.keys().next().value!);
  }
  hostDelegationCache.set(key, {
    shareId: input.shareId,
    memberId: input.memberId,
    guestDeviceId: input.guestDeviceId,
    delegation,
  });
}
function invalidateHostDelegationForGuest(shareId: string, memberId: string, guestDeviceId: string): void {
  for (const [key, entry] of hostDelegationCache) {
    if (entry.shareId === shareId && entry.memberId === memberId && entry.guestDeviceId === guestDeviceId) {
      hostDelegationCache.delete(key);
    }
  }
}
function invalidateHostDelegationsForShare(shareId: string): void {
  for (const [key, entry] of hostDelegationCache) {
    if (entry.shareId === shareId) hostDelegationCache.delete(key);
  }
}

type ExecutorFallbackReason =
  | 'owner_unavailable'
  | 'share_not_hosted'
  | 'host_agent_net_unavailable'
  | 'guest_unregistered'
  | 'executor_cert_missing'
  | 'grant_missing'
  | 'delegation_expiring';

function logExecutorFallback(input: SharingExecutorInput, reason: ExecutorFallbackReason): void {
  log.warn(`linked executor Agent-Net grant skipped share=${short(input.shareId)} executor=${short(input.executorDeviceId)} reason=${reason}; falling back to Device Link`);
}

function matchesGuestDelegation(
  d: Delegation | null | undefined,
  api: AgentNetClient,
  input: Pick<SharingExecutorInput, 'shareId' | 'memberId' | 'guestDeviceId'>,
  guest: Pick<HostedGuest, 'signingKey' | 'transportKey'>,
  now = Date.now(),
): d is Delegation {
  return !!d && d.kind === 'provider-share'
    && d.resourceId === input.shareId
    && d.hostDeviceId === api.identity.deviceId
    && d.networkId === api.certificate.networkId
    && d.scope?.memberId === input.memberId
    && d.guestDeviceId === input.guestDeviceId
    && d.guestSigningKey === guest.signingKey
    && d.guestTransportKey === guest.transportKey
    && verifyDelegation(api.rootPublicKey, d)
    && d.expiresAt > now;
}

function matchesRevokeDelegation(
  d: Delegation | null | undefined,
  api: AgentNetClient,
  input: SharingExecutorInput & { generation: string },
  now = Date.now(),
): d is Delegation {
  return !!d && d.kind === 'provider-share'
    && d.resourceId === input.shareId
    && d.hostDeviceId === api.identity.deviceId
    && d.networkId === api.certificate.networkId
    && d.scope?.memberId === input.memberId
    && d.guestDeviceId === input.guestDeviceId
    && verifyDelegation(api.rootPublicKey, d)
    && d.expiresAt > now
    && (d.executors?.some(e => e.certificate.deviceId === input.executorDeviceId && e.generation === input.generation) ?? false);
}

function newerDelegation(a: Delegation | null, b: Delegation | null): Delegation | null {
  if (!a) return b;
  if (!b) return a;
  if (b.expiresAt !== a.expiresAt) return b.expiresAt > a.expiresAt ? b : a;
  return b.issuedAt > a.issuedAt ? b : a;
}

function pickLocalGuestDelegation(
  cacheKey: string,
  api: AgentNetClient,
  input: Pick<SharingExecutorInput, 'shareId' | 'memberId' | 'guestDeviceId'>,
  guest: Pick<HostedGuest, 'signingKey' | 'transportKey'>,
  now = Date.now(),
): Delegation | null {
  const entry = hostDelegationCache.get(cacheKey);
  const cached = entry && matchesGuestDelegation(entry.delegation, api, input, guest, now) ? entry.delegation : null;
  if (entry && !cached) hostDelegationCache.delete(cacheKey);
  const scoped = currentAgentNetScopedTarget(providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId))?.delegation;
  const live = matchesGuestDelegation(scoped, api, input, guest, now) ? scoped : null;
  return newerDelegation(cached, live);
}

async function fetchGuestDelegationFromServer(
  api: AgentNetClient,
  input: Pick<SharingExecutorInput, 'shareId' | 'memberId' | 'guestDeviceId'>,
  guest: Pick<HostedGuest, 'signingKey' | 'transportKey'>,
  preferredGrantId: string | undefined,
  guard: () => void,
  signal?: AbortSignal,
): Promise<Delegation | null> {
  if (preferredGrantId) {
    try {
      const result = await api.request<{ delegation: Delegation }>(
        'GET', '/grants/' + encodeURIComponent(preferredGrantId), undefined, { signal });
      guard();
      if (matchesGuestDelegation(result?.delegation, api, input, guest)) return result.delegation;
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (status !== 404) throw error;
    }
  }
  const { grants } = await api.request<{ grants: Delegation[] }>('GET', '/grants', undefined, { signal });
  guard();
  return (Array.isArray(grants) ? grants : [])
    .filter(d => matchesGuestDelegation(d, api, input, guest))
    .sort((a, b) => (b.expiresAt - a.expiresAt) || (b.issuedAt - a.issuedAt))[0] ?? null;
}

function orderedExecutorWrite<T>(api: AgentNetClient, input: SharingExecutorInput, guard: () => void, work: () => Promise<T>): Promise<T> {
  const key = guestDelegationKey(api, input);
  const result = (executorWrites.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => { guard(); return work(); });
  executorWrites.set(key, result);
  void result.finally(() => { if (executorWrites.get(key) === result) executorWrites.delete(key); }).catch(() => undefined);
  return result;
}
export function hasHostedLinkedProviderShare(shareId: string): boolean {
  const s = currentState(), api = s && hostAgentNetClient(), hosted = s?.vault.hosted.find(h => h.shareId === shareId);
  return !!hosted && !hosted.pendingUnlink && !!api && hosted.route.networkId === api.certificate.networkId
    && hosted.route.rootPublicKey === api.rootPublicKey && hosted.route.hostDeviceId === api.identity.deviceId;
}
/**
 * 供应商组主机为已迁移到 Agent-Net 的旧分享受邀者授权组内同账号执行机：只在该受邀者当前持有有效 Agent-Net 放行证、
 * 且目标执行机此刻在本账号 Agent-Net 上在线时签入 `Delegation.executors`；否则记录脱敏告警并返回 null，照旧走 Device Link 委托。
 * 稳态下直接基于本机已确认的放行证缓存或实时目录放行证做 CAS 写入，避免每次分配全量 `GET /grants`；冲突时先定向
 * `GET /grants/<id>`，仅在冷启动、404 或代次替换时回退全量 `GET /grants`。
 */
export async function grantLinkedProviderShareExecutor(input: SharingExecutorInput, signal?: AbortSignal): Promise<{
  generation: string; expiresAt: number; linkedShareAgentNet: true;
} | null> {
  let s: State;
  try { s = owner(); } catch { logExecutorFallback(input, 'owner_unavailable'); return null; }
  const initialHosted = s.vault.hosted.find(h => h.shareId === input.shareId);
  if (!initialHosted || initialHosted.pendingUnlink) { logExecutorFallback(input, 'share_not_hosted'); return null; }
  const api = hostAgentNetClient();
  if (!api || initialHosted.route.networkId !== api.certificate.networkId || initialHosted.route.rootPublicKey !== api.rootPublicKey
    || initialHosted.route.hostDeviceId !== api.identity.deviceId) { logExecutorFallback(input, 'host_agent_net_unavailable'); return null; }
  if (!initialHosted.guests.some(g => g.memberId === input.memberId && g.deviceId === input.guestDeviceId)) {
    logExecutorFallback(input, 'guest_unregistered');
    return null;
  }
  if (!currentAgentNetExecutorCertificate(input.executorDeviceId)) {
    logExecutorFallback(input, 'executor_cert_missing');
    return null;
  }
  const cacheKey = guestDelegationKey(api, input);
  return orderedExecutorWrite(api, input, s.guard, async () => {
    let forceServerFetch = false;
    let retryGrantId: string | undefined;
    const currentHostedGuest = (): { ok: false; reason: ExecutorFallbackReason } | { ok: true; hosted: HostedLink; guest: HostedGuest } => {
      const hosted = s.vault.hosted.find(h => h.shareId === input.shareId);
      if (!hosted || hosted.pendingUnlink) return { ok: false, reason: 'share_not_hosted' };
      const liveApi = hostAgentNetClient();
      if (!liveApi || liveApi.base !== api.base || liveApi.certificate.networkId !== api.certificate.networkId
        || liveApi.rootPublicKey !== api.rootPublicKey || liveApi.identity.deviceId !== api.identity.deviceId
        || hosted.route.networkId !== liveApi.certificate.networkId || hosted.route.rootPublicKey !== liveApi.rootPublicKey
        || hosted.route.hostDeviceId !== liveApi.identity.deviceId) {
        return { ok: false, reason: 'host_agent_net_unavailable' };
      }
      const guest = hosted.guests.find(g => g.memberId === input.memberId && g.deviceId === input.guestDeviceId);
      if (!guest) return { ok: false, reason: 'guest_unregistered' };
      return { ok: true, hosted, guest };
    };
    for (let attempt = 0; ; attempt++) {
      s.guard();
      const preCheck = currentHostedGuest();
      if (!preCheck.ok) {
        hostDelegationCache.delete(cacheKey);
        logExecutorFallback(input, preCheck.reason);
        return null;
      }
      const preCert = currentAgentNetExecutorCertificate(input.executorDeviceId);
      if (!preCert) {
        logExecutorFallback(input, 'executor_cert_missing');
        return null;
      }
      let delegation: Delegation | null = null;
      let fromServer = false;
      if (!forceServerFetch) {
        const local = pickLocalGuestDelegation(cacheKey, api, input, preCheck.guest);
        if (local) {
          const now = Date.now();
          if (Math.min(now + MAX_GRANT_LIFETIME_MS, local.expiresAt, preCert.expiresAt) - now >= 5000) {
            delegation = local;
          } else {
            // 缓存里的放行证临近过期：先查一次服务端，受邀端可能已完成续签。
            retryGrantId = local.id;
          }
        }
      }
      if (!delegation) {
        delegation = await fetchGuestDelegationFromServer(api, input, preCheck.guest, retryGrantId, s.guard, signal);
        fromServer = true;
      }
      // 跨 await 后复验成员资格与执行机证书，防止并发撤销或换证绕过边界。
      const postCheck = currentHostedGuest();
      if (!postCheck.ok) {
        hostDelegationCache.delete(cacheKey);
        logExecutorFallback(input, postCheck.reason);
        return null;
      }
      if (postCheck.guest.signingKey !== preCheck.guest.signingKey || postCheck.guest.transportKey !== preCheck.guest.transportKey) {
        hostDelegationCache.delete(cacheKey);
        if (attempt < MAX_EXECUTOR_CAS_RETRIES) { forceServerFetch = true; retryGrantId = undefined; continue; }
        logExecutorFallback(input, 'grant_missing');
        return null;
      }
      const executorCertificate = currentAgentNetExecutorCertificate(input.executorDeviceId);
      if (!executorCertificate) {
        logExecutorFallback(input, 'executor_cert_missing');
        return null;
      }
      if (!delegation || !matchesGuestDelegation(delegation, api, input, postCheck.guest)) {
        hostDelegationCache.delete(cacheKey);
        logExecutorFallback(input, 'grant_missing');
        return null;
      }
      touchHostedGuest(s, input.shareId, postCheck.guest);
      const at = Date.now(), expiresAt = Math.min(at + MAX_GRANT_LIFETIME_MS, delegation.expiresAt, executorCertificate.expiresAt);
      if (expiresAt - at < 5000) {
        if (!fromServer && attempt < MAX_EXECUTOR_CAS_RETRIES) {
          hostDelegationCache.delete(cacheKey);
          forceServerFetch = true;
          retryGrantId = delegation.id;
          continue;
        }
        hostDelegationCache.delete(cacheKey);
        logExecutorFallback(input, 'delegation_expiring');
        return null;
      }
      const generation = randomUUID(), executors = (delegation.executors ?? [])
        .filter(e => e.expiresAt > at && e.certificate.deviceId !== input.executorDeviceId);
      if (executors.length >= 32) throw new Error('AGENT_NET_EXECUTOR_LIMIT');
      executors.push({ certificate: executorCertificate, generation, expiresAt });
      const plain = { ...delegation, issuedAt: Math.max(Date.now(), delegation.issuedAt), executors };
      const updated = { ...plain, signature: signature(api.identity.signingPrivateKey, delegationPayload(plain)) };
      if (!verifyDelegation(api.rootPublicKey, updated)) throw new Error('INVALID_AGENT_NET_EXECUTOR_GRANT');
      try {
        const result = await api.request<{ delegation: Delegation }>('POST', '/grants',
          { delegation: updated, previousSignature: delegation.signature }, { signal });
        s.guard();
        if (result.delegation.signature !== updated.signature) throw new Error('UNCONFIRMED_AGENT_NET_EXECUTOR_GRANT');
        const stillValid = currentHostedGuest();
        if (stillValid.ok
          && stillValid.guest.signingKey === postCheck.guest.signingKey
          && stillValid.guest.transportKey === postCheck.guest.transportKey) {
          rememberHostDelegation(cacheKey, input, result.delegation);
        } else {
          hostDelegationCache.delete(cacheKey);
        }
        return { generation, expiresAt, linkedShareAgentNet: true as const };
      } catch (error) {
        hostDelegationCache.delete(cacheKey);
        const code = (error as { code?: string } | null)?.code;
        if (code === 'GRANT_CHANGED' && attempt < MAX_EXECUTOR_CAS_RETRIES) {
          forceServerFetch = true;
          retryGrantId = delegation.id;
          continue;
        }
        if (code === 'GRANT_EXISTS' && attempt < MAX_EXECUTOR_CAS_RETRIES) {
          forceServerFetch = true;
          retryGrantId = undefined;
          continue;
        }
        throw error;
      }
    }
  });
}
export async function revokeLinkedProviderShareExecutor(
  input: SharingExecutorInput & { generation: string; linkedShareAgentNet?: boolean },
  signal?: AbortSignal,
): Promise<boolean> {
  if (!input.linkedShareAgentNet) return false;
  let s: State;
  try { s = owner(); } catch { return true; }
  const hosted = s.vault.hosted.find(h => h.shareId === input.shareId), api = hostAgentNetClient();
  if (!hosted || !api || hosted.route.networkId !== api.certificate.networkId || hosted.route.rootPublicKey !== api.rootPublicKey
    || hosted.route.hostDeviceId !== api.identity.deviceId) return true;
  const cacheKey = guestDelegationKey(api, input);
  await orderedExecutorWrite(api, input, s.guard, async () => {
    let forceServerFetch = false;
    let retryGrantId: string | undefined;
    for (let attempt = 0; ; attempt++) {
      s.guard();
      let delegation: Delegation | null = null;
      if (!forceServerFetch) {
        const entry = hostDelegationCache.get(cacheKey);
        const cached = entry && matchesRevokeDelegation(entry.delegation, api, input) ? entry.delegation : null;
        const scoped = currentAgentNetScopedTarget(providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId))?.delegation;
        const live = matchesRevokeDelegation(scoped, api, input) ? scoped : null;
        delegation = newerDelegation(cached, live);
        if (!delegation) retryGrantId = entry?.delegation.id ?? scoped?.id;
      }
      if (!delegation) {
        if (retryGrantId) {
          try {
            const result = await api.request<{ delegation: Delegation }>(
              'GET', '/grants/' + encodeURIComponent(retryGrantId), undefined, { signal });
            s.guard();
            if (matchesRevokeDelegation(result?.delegation, api, input)) delegation = result.delegation;
          } catch (error) {
            const status = (error as { status?: number } | null)?.status;
            if (status !== 404) throw error;
          }
        }
        if (!delegation) {
          const { grants } = await api.request<{ grants: Delegation[] }>('GET', '/grants', undefined, { signal });
          s.guard();
          delegation = (Array.isArray(grants) ? grants : []).find(d => matchesRevokeDelegation(d, api, input)) ?? null;
        }
      }
      if (!delegation) return;
      const executors = (delegation.executors ?? []).filter(e => e.expiresAt > Date.now()
        && !(e.certificate.deviceId === input.executorDeviceId && e.generation === input.generation));
      const plain = { ...delegation, issuedAt: Math.max(Date.now(), delegation.issuedAt), executors };
      const updated = { ...plain, signature: signature(api.identity.signingPrivateKey, delegationPayload(plain)) };
      if (!verifyDelegation(api.rootPublicKey, updated)) throw new Error('INVALID_AGENT_NET_EXECUTOR_GRANT');
      try {
        const result = await api.request<{ delegation?: Delegation }>('POST', '/grants',
          { delegation: updated, previousSignature: delegation.signature }, { signal });
        s.guard();
        const confirmed = result?.delegation?.signature === updated.signature ? result.delegation : null;
        const currentHosted = s.vault.hosted.find(h => h.shareId === input.shareId);
        const currentGuest = currentHosted && !currentHosted.pendingUnlink
          ? currentHosted.guests.find(g => g.memberId === input.memberId && g.deviceId === input.guestDeviceId) : null;
        if (confirmed && currentGuest && matchesGuestDelegation(confirmed, api, input, currentGuest)) {
          rememberHostDelegation(cacheKey, input, confirmed);
        } else {
          hostDelegationCache.delete(cacheKey);
        }
        return;
      } catch (error) {
        hostDelegationCache.delete(cacheKey);
        const code = (error as { code?: string } | null)?.code;
        if (code === 'GRANT_CHANGED' && attempt < MAX_EXECUTOR_CAS_RETRIES) {
          forceServerFetch = true;
          retryGrantId = delegation.id;
          continue;
        }
        if (code === 'GRANT_EXISTS' && attempt < MAX_EXECUTOR_CAS_RETRIES) {
          forceServerFetch = true;
          retryGrantId = undefined;
          continue;
        }
        throw error;
      }
    }
  });
  return true;
}
function executorVerifiedTarget(peer: string) {
  if (isAppSessionBoundaryPending() || !getAuthState().isAuthenticated) return null;
  const p = parseProviderSharePeer(peer);
  if (p?.role !== 'guest') return null;
  const api = hostAgentNetClient();
  if (!api) return null;
  const target = currentAgentNetScopedTarget(peer), proof = target?.delegation;
  if (!target || !proof || proof.kind !== 'provider-share' || proof.networkId !== api.certificate.networkId
    || proof.resourceId !== p.shareId || proof.scope?.memberId !== p.memberId || proof.guestDeviceId !== p.deviceId
    || !verifyDelegation(api.rootPublicKey, proof)) return null;
  const executor = proof.executors?.find(row => row.certificate.deviceId === api.identity.deviceId);
  if (!executor || executor.expiresAt <= Date.now() || executor.certificate.subject !== api.certificate.subject
    || executor.certificate.signingKey !== api.identity.signingKey || executor.certificate.transportKey !== api.identity.transportKey) return null;
  return { api, peer: p, target, proof, executor };
}
/** 组内执行机核验由分享主机签在已登记旧分享放行证上的执行机授权，不写入原生 V2 分享路由表，保留其它未迁移成员的 V1 通路。 */
export function linkedProviderShareExecutorProof(input: SharingExecutorInput, generation?: string) {
  if (input.executorDeviceId !== getDeviceId()) return null;
  const verified = executorVerifiedTarget(providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId));
  if (!verified || (generation !== undefined && verified.executor.generation !== generation)) return null;
  return { delegation: verified.proof, generation: verified.executor.generation, expiresAt: verified.executor.expiresAt,
    ownerDeviceId: verified.proof.hostDeviceId, active: true as const };
}
function subscribeRuntimeDelegations(listener: () => void): (() => void) | null {
  try {
    const fn = agentNetRuntime.onAgentNetDelegationsChange;
    return typeof fn === 'function' ? fn(listener) : null;
  } catch { return null; }
}
function triggerRuntimeDirectoryRefresh(): void {
  try {
    const fn = agentNetRuntime.refreshCurrentAgentNetDirectory;
    if (typeof fn === 'function') fn();
  } catch { /* Best-effort bounded refresh. */ }
}

export async function waitLinkedProviderShareExecutorProof(input: SharingExecutorInput,
  generation: string | undefined, signal?: AbortSignal) {
  const immediate = linkedProviderShareExecutorProof(input, generation);
  if (immediate) return { active: true as const, ownerDeviceId: immediate.ownerDeviceId,
    generation: immediate.generation, expiresAt: immediate.expiresAt, proofId: immediate.delegation.id };
  signal?.throwIfAborted();
  if (!hostAgentNetClient()) throw new Error('AGENT_NET_EXECUTOR_OFFLINE');
  const result = await new Promise<ReturnType<typeof linkedProviderShareExecutorProof> | 'aborted' | 'offline'>((resolve) => {
    let done = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackPoll: ReturnType<typeof setInterval> | undefined;
    let offDelegations: (() => void) | null = null;
    const finish = (value: ReturnType<typeof linkedProviderShareExecutorProof> | 'aborted' | 'offline') => {
      if (done) return;
      done = true;
      clearTimeout(deadlineTimer);
      clearTimeout(refreshTimer);
      clearInterval(fallbackPoll);
      offDelegations?.();
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish('aborted');
    const check = () => {
      const found = linkedProviderShareExecutorProof(input, generation);
      if (found) { finish(found); return; }
      if (!hostAgentNetClient() || agentNetRuntime.agentNetRelayConnected?.() === false) finish('offline');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    offDelegations = subscribeRuntimeDelegations(check);
    refreshTimer = setTimeout(() => {
      if (done || linkedProviderShareExecutorProof(input, generation) || !hostAgentNetClient()) return;
      triggerRuntimeDirectoryRefresh();
    }, EXECUTOR_PROOF_REFRESH_DELAY_MS);
    refreshTimer.unref?.();
    // 生产环境完全由 onAgentNetDelegationsChange 零延迟唤醒；保留低频兜底仅防止测试桩未触发事件时挂满超时。
    fallbackPoll = setInterval(check, offDelegations ? 250 : 25);
    fallbackPoll.unref?.();
    deadlineTimer = setTimeout(() => finish(linkedProviderShareExecutorProof(input, generation)), EXECUTOR_PROOF_WAIT_MS);
    deadlineTimer.unref?.();
    check();
  });
  if (result === 'aborted' || signal?.aborted) signal?.throwIfAborted();
  if (result === 'offline') throw new Error('AGENT_NET_EXECUTOR_OFFLINE');
  if (result && result !== 'aborted') {
    return { active: true as const, ownerDeviceId: result.ownerDeviceId,
      generation: result.generation, expiresAt: result.expiresAt, proofId: result.delegation.id };
  }
  return { active: false as const };
}
/**
 * 拿到完整的本机分享快照后：已不在快照里的分享不再登记在 Agent-Net 上。本机记录先标为待取消（不再放行任何人），
 * 服务端确认删除后才去掉；没确认的随下一次快照重试（每条最多 10 分钟一次），名额不会被遗留登记占满。
 */
export function reconcileLinkedProviderShares(owned: ReadonlyMap<string, ReadonlySet<string>>): void {
  let s: State;
  try { s = owner(); } catch { return; }
  if (s.vault.hosted.some(h => !owned.has(h.shareId) && !h.pendingUnlink)) {
    for (const h of s.vault.hosted) if (!owned.has(h.shareId)) invalidateHostDelegationsForShare(h.shareId);
    try { save(s, { ...s.vault, hosted: s.vault.hosted.map(h => owned.has(h.shareId) || h.pendingUnlink ? h : { ...h, guests: [], pendingUnlink: true as const }) }); }
    catch (error) { log.warn(`could not save linked share cleanup: ${String(error)}`); return; }
  }
  const api = hostAgentNetClient(); if (!api) return;
  const now = Date.now();
  for (const h of s.vault.hosted) {
    if (!h.pendingUnlink || (unlinkRetryAt.get(h.shareId) ?? 0) > now) continue;
    // Another network or service cannot be asked from here; nothing there can admit anyone for this computer either.
    if (h.route.server !== api.base || h.route.networkId !== api.certificate.networkId) { dropHosted(s, h.shareId); continue; }
    unlinkRetryAt.set(h.shareId, now + UNLINK_RETRY_MS);
    void businessClient(s, h.route, api).request(`/api/device-link/provider-shares/linked/${encodeURIComponent(h.shareId)}/remove`,
      { method: 'POST', body: {} }).then(() => { if (state === s) { unlinkRetryAt.delete(h.shareId); dropHosted(s, h.shareId); } })
      .catch(() => undefined);
  }
}
function dropHosted(s: State, shareId: string): void {
  const current = s.vault.hosted.find(h => h.shareId === shareId);
  if (!current?.pendingUnlink) return;
  try { save(s, { ...s.vault, hosted: s.vault.hosted.filter(h => h !== current) }); }
  catch (error) { log.warn(`could not save linked share cleanup: ${String(error)}`); }
}

// ─── 受邀者电脑 ────────────────────────────────────────────────────────────────

/** 受邀者这台此刻能不能换线路：开着官方 Agent-Net、没走自建中转、没开「仅使用 Agent-Net」（那时旧分享本来就不可用）。 */
function guestEligible(): boolean {
  return readDeviceLinkSettings(false, AGENT_NET_HOT_SETTINGS_MAX_AGE_MS).agentNetEnabled === true && isAgentNetActive() && !activeSelfHostedRelay()
    && !!officialAgentNetBase() && !agentNetRequiresEncryption() && secureStorageAvailable();
}

function forgetJoined(s: State, shareId: string, cooldownMs?: number): void {
  const live = s.live.get(shareId);
  if (live) { stopLive(live); s.live.delete(shareId); }
  if (cooldownMs) {
    const now = Date.now();
    s.attemptAt.set(shareId, now);
    s.cooldown.set(shareId, { until: now + cooldownMs, kind: 'unsupported', failures: 1 });
  }
  if (!s.vault.joined.some(j => j.shareId === shareId)) return;
  try { save(s, { ...s.vault, joined: s.vault.joined.filter(j => j.shareId !== shareId) }); }
  catch (error) { log.warn(`could not save linked share removal: ${String(error)}`); }
}

function setTransientCooldown(s: State, shareId: string): void {
  const prev = s.cooldown.get(shareId);
  const failures = prev?.kind === 'transient' ? prev.failures + 1 : 1;
  const delay = jitteredTransientBackoffMs(failures);
  s.cooldown.set(shareId, { until: Date.now() + delay, kind: 'transient', failures });
}

function setUnsupportedCooldown(s: State, shareId: string): void {
  s.cooldown.set(shareId, { until: Date.now() + UNSUPPORTED_COOLDOWN_MS, kind: 'unsupported', failures: 1 });
}

function setRateLimitedCooldown(s: State, shareId: string, retryAfterMs?: number): void {
  const wait = retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? Math.min(MAX_SERVER_RETRY_AFTER_MS, Math.max(TRANSIENT_BACKOFF_LADDER_MS[0], Math.ceil(retryAfterMs)))
    : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  s.cooldown.set(shareId, { until: Date.now() + wait, kind: 'rate-limited', failures: 1 });
}

/**
 * 主机确认在线却连续多次不签放行证（如主机重装清盘或受邀钥匙列表淘汰）：
 * 用同一把已有 seed 幂等补登记（不轮换密钥、不删本地 JoinedLink），每 5 分钟最多一次。
 * 若主机明确回复不支持/已关 Agent-Net，则干净退回并停止无效续租轮询。
 */
function maybeRelinkSameSeed(s: State, live: Live): void {
  const shareId = live.link.shareId;
  if (live.relinking || live.hostUnavailableStreak < RELINK_ON_HOST_UNAVAILABLE_STREAK) return;
  if (s.hostOnline.get(shareId) !== true || !guestEligible()) return;
  const invoke = s.lastPoll?.invoke;
  if (!invoke || Date.now() - live.lastRelinkAt < RELINK_MIN_INTERVAL_MS) return;
  live.relinking = true;
  live.lastRelinkAt = Date.now();
  const { link } = live;
  const identity = transportIdentity(link.shareId, link.seed);
  void invoke(`share:${shareId}`, PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
    [{ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey }])
    .then((result) => {
      if (state !== s || s.live.get(shareId) !== live) return;
      try { s.guard(); } catch { return; }
      if (!result.ok) {
        if (result.error.code === 'CHANNEL_NOT_ALLOWED' || result.error.code === 'ACCESS_REVOKED') {
          log.info(`share ${short(shareId)} returns to Device Link after relink refusal (${result.error.code})`);
          forgetJoined(s, shareId, UNSUPPORTED_COOLDOWN_MS);
        }
        return;
      }
      const parsed = parseProviderShareAgentNetLinkResponse(result.result);
      if (!parsed || 'unavailable' in parsed) {
        const reason = parsed && 'unavailable' in parsed ? parsed.unavailable : 'invalid';
        if (reason === 'rate-limited') {
          const wait = parsed && 'unavailable' in parsed && parsed.retryAfterMs ? parsed.retryAfterMs : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
          live.serverRetryUntil = Math.max(live.serverRetryUntil, Date.now() + Math.min(MAX_SERVER_RETRY_AFTER_MS, wait));
          return;
        }
        if (reason === 'agent-net-off' || reason === 'relay-unsupported' || reason === 'limit-reached' || reason === 'invalid') {
          log.info(`share ${short(shareId)} returns to Device Link after relink check (${reason})`);
          forgetJoined(s, shareId, UNSUPPORTED_COOLDOWN_MS);
        }
        return;
      }
      const route = { ...parsed.route, server: stripSlash(parsed.route.server) };
      if (!guestEligible() || route.server !== officialAgentNetBase() || route.region !== getActiveAuthRealm()
        || route.hostDeviceId !== link.route.hostDeviceId || !route.networkId.startsWith('account:') || !routeValid(route)) {
        forgetJoined(s, shareId, UNSUPPORTED_COOLDOWN_MS);
        return;
      }
      live.hostUnavailableStreak = 0;
      if (!sameRoute(link.route, route)) {
        if (!s.vault.joined.some(j => j.shareId === shareId && j.seed === link.seed && j.memberId === link.memberId)) return;
        const updated: JoinedLink = { ...link, route };
        try { save(s, { ...s.vault, joined: s.vault.joined.map(j => j.shareId === shareId ? updated : j) }); }
        catch (error) { log.warn(`could not save updated linked share route: ${String(error)}`); return; }
        stopLive(live);
        s.live.delete(shareId);
        install(s, updated);
        return;
      }
      if (live.serverRetryUntil <= Date.now()) {
        live.wakeRenew?.();
        live.client?.connectNow('relinked', { keepInFlightAttempt: true });
      }
    })
    .catch(() => undefined)
    .finally(() => { live.relinking = false; });
}

/** 账号、开关或这条记录本身变了（连接马上会被整批重建或停掉）：不是放行证的问题，不计失败。 */
const ownerChanged = (error: unknown) => ['AGENT_NET_OWNER_CHANGED', 'AGENT_NET_SHARING_CLOSED'].includes((error as Error | null)?.message ?? '');
function noteLeaseFailure(s: State, live: Live, error: unknown): 'terminal' | 'transient' {
  if (ownerChanged(error)) return 'transient';
  const status = error instanceof AgentNetSharingError ? error.status : 0;
  // 400 / 403 是服务端明确拒绝：立即撤销本地记录并退回 Device Link。
  if (status === 400 || status === 403) {
    log.info(`share ${short(live.link.shareId)} returns to Device Link (refused ${status})`);
    queueMicrotask(() => {
      if (s.live.get(live.link.shareId) !== live) return;
      forgetJoined(s, live.link.shareId, UNSUPPORTED_COOLDOWN_MS);
    });
    return 'terminal';
  }
  // 单次 404 可能发生在滚动发版或待签状态过期，要求连续确认才判定为分享取消登记/服务端回滚。
  if (status === 404) {
    live.notFoundFailures += 1;
    live.transientFailures += 1;
    if (live.notFoundFailures >= CONFIRMED_NOT_FOUND_LIMIT) {
      log.info(`share ${short(live.link.shareId)} returns to Device Link (confirmed 404)`);
      queueMicrotask(() => {
        if (s.live.get(live.link.shareId) !== live) return;
        forgetJoined(s, live.link.shareId, UNSUPPORTED_COOLDOWN_MS);
      });
      return 'terminal';
    }
    log.debug(`share ${short(live.link.shareId)} lease returned unconfirmed 404 (${live.notFoundFailures}/${CONFIRMED_NOT_FOUND_LIMIT}); retaining key for retry`);
    return 'transient';
  }
  // 瞬态失败（网络断、超时、5xx、429、401、主机短暂离线/重启）：绝不删盘 JoinedLink、绝不轮换 seed、绝不罚站 30 分钟。
  live.notFoundFailures = 0;
  live.transientFailures += 1;
  if (error instanceof AgentNetSharingError && typeof error.retryAt === 'number' && Number.isFinite(error.retryAt)) {
    live.serverRetryUntil = Math.max(live.serverRetryUntil, error.retryAt);
  }
  if ((error as Error | null)?.message === 'AGENT_NET_SHARING_HOST_UNAVAILABLE') {
    live.hostUnavailableStreak += 1;
    maybeRelinkSameSeed(s, live);
  } else {
    live.hostUnavailableStreak = 0;
  }
  return 'transient';
}

function install(s: State, link: JoinedLink): void {
  const target = bound;
  if (!target || s.live.has(link.shareId) || !guestEligible()) return;
  const route = link.route;
  const hostPeer = providerShareHostPeer(link.shareId, route.hostDeviceId);
  const guard = () => {
    s.guard();
    const current = s.vault.joined.find(j => j.shareId === link.shareId);
    if (bound !== target || state !== s || !current || current.seed !== link.seed || current.memberId !== link.memberId
      || readDeviceLinkSettings(false, AGENT_NET_HOT_SETTINGS_MAX_AGE_MS).agentNetEnabled !== true) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  const identity = transportIdentity(link.shareId, link.seed);
  const lease = new AgentNetSharingTransport({ client: businessClient(s, route), applicant: signer(identity), assertCurrent: guard,
    verifyCertificate, verifyDelegation, scope: { kind: 'provider-share', resourceId: link.shareId, networkId: route.networkId,
      rootPublicKey: route.rootPublicKey, hostDeviceId: route.hostDeviceId, memberId: link.memberId,
      guestSubject: agentNetSharingSubject(getCurrentUserId()!, getActiveAuthRealm(), route.region) } });
  const live: Live = {
    link, lease, transientFailures: 0, notFoundFailures: 0, hostUnavailableStreak: 0,
    serverRetryUntil: 0, lastWakeAt: 0, lastRelinkAt: 0, relinking: false, connecting: false,
    socketWaiters: new Set(),
  };
  const client = new DeviceLinkClient({ ...target.options, scopedPeersOnly: true, frameAuth: undefined, directRuntime: undefined,
    timing: {
      ...target.options.timing,
      reconnectBaseMs: TRANSIENT_BACKOFF_LADDER_MS[0],
      reconnectMaxMs: TRANSIENT_BACKOFF_LADDER_MS[TRANSIENT_BACKOFF_LADDER_MS.length - 1],
    },
    getWsUrl: () => route.server.replace(/^http/, 'ws') + '/api/agent-net/guest/ws',
    transportAllowed: () => { try { guard(); return true; } catch { return false; } },
    getToken: async () => { guard(); return 'agent-net-scoped-node'; },
    createWebSocket: async () => {
      guard();
      live.connecting = true;
      let delegation: Delegation;
      try { delegation = await lease.acquire(); }
      catch (error) {
        live.connecting = false;
        resolveSocketWaiters(live, null);
        if (s.live.get(link.shareId) === live) noteLeaseFailure(s, live, error);
        throw error;
      }
      let api: AgentNetClient;
      let socket: AgentNetAppSocket;
      try {
        guard();
        live.transientFailures = 0; live.notFoundFailures = 0; live.hostUnavailableStreak = 0; live.serverRetryUntil = 0;
        api = new AgentNetClient(route.server, identity, delegation.issuerCertificate, route.rootPublicKey, delegation, { fetch: outboundFetch,
          createWebSocket: (url, options) => openLinkWebSocket('agent-net', url, options) });
        socket = await openScopedAgentNetAppSocket(api, guard); guard();
      } catch (error) {
        live.connecting = false;
        resolveSocketWaiters(live, null);
        throw error;
      }
      live.connecting = false;
      live.api = api; live.socket = socket;
      resolveSocketWaiters(live, socket);
      emitSocketState({ kind: 'ready', shareId: link.shareId, hostPeer });
      let renewal: ReturnType<typeof setTimeout> | undefined, ended = false, inRetryBackoff = false;
      const schedule = (retry = false) => {
        if (ended || !live.api?.delegation) return;
        if (renewal) clearTimeout(renewal);
        inRetryBackoff = retry;
        const delay = retry
          ? jitteredTransientBackoffMs(live.transientFailures, live.serverRetryUntil)
          : Math.max(1000, live.api.delegation.expiresAt - Date.now() - 60_000);
        renewal = setTimeout(() => { renewal = undefined; inRetryBackoff = false; void renew(); }, delay);
        renewal.unref();
      };
      const renew = async () => {
        try {
          guard(); if (ended || live.socket !== socket) return;
          const next = await lease.acquire(); guard(); if (ended || live.socket !== socket) return;
          const nextClient = new AgentNetClient(route.server, identity, next.issuerCertificate, route.rootPublicKey, next, api.transport);
          await socket.replaceClient(nextClient); guard();
          live.api = nextClient; live.transientFailures = 0; live.notFoundFailures = 0; live.hostUnavailableStreak = 0; live.serverRetryUntil = 0;
          schedule(false);
        } catch (error) {
          if (ended || live.socket !== socket || ownerChanged(error)) return;
          const outcome = noteLeaseFailure(s, live, error);
          if (outcome === 'transient' && s.live.get(link.shareId) === live) schedule(true);
        }
      };
      live.wakeRenew = () => {
        if (ended || live.socket !== socket || !inRetryBackoff || live.serverRetryUntil > Date.now()) return;
        if (renewal) clearTimeout(renewal);
        renewal = undefined;
        inRetryBackoff = false;
        void renew();
      };
      schedule(false);
      socket.once('close', () => {
        ended = true; if (renewal) clearTimeout(renewal);
        live.wakeRenew = undefined;
        if (live.socket === socket) {
          live.socket = undefined; live.api = undefined;
          emitSocketState({ kind: 'closed', shareId: link.shareId, hostPeer });
        }
      });
      return socket;
    } });
  live.client = client;
  live.offIssue = client.onConnectionIssue((issue) => {
    if (issue?.kind === 'device-removed') {
      live.connecting = false;
      resolveSocketWaiters(live, null);
    }
  });
  s.live.set(link.shareId, live);
  live.client.start();
}

function wakeLiveShare(live: Live, reason: 'host-online' | 'network-changed' | 'system-resume' | 'agent-net-ready'): void {
  const now = Date.now();
  if (live.serverRetryUntil > now) return;
  if (reason === 'host-online' && now - live.lastWakeAt < HOST_RECONNECT_WAKE_FLOOR_MS) return;
  live.lastWakeAt = now;
  if (live.socket) {
    if (reason === 'system-resume') {
      live.client?.restartConnection(reason);
      return;
    }
    live.wakeRenew?.();
    return;
  }
  if (!live.client || live.client.getConnectionIssue()?.kind === 'device-removed') return;
  if (reason === 'network-changed') live.client.notifyNetworkChanged();
  live.client.connectNow(reason, { keepInFlightAttempt: true });
}

function noteHostPresence(s: State, shareId: string, online: boolean): boolean {
  const wasOnline = s.hostOnline.get(shareId);
  s.hostOnline.set(shareId, online);
  if (wasOnline !== false || !online) return false;
  const live = s.live.get(shareId);
  if (live) wakeLiveShare(live, 'host-online');
  const cd = s.cooldown.get(shareId);
  if (cd && cd.kind !== 'rate-limited') {
    const floor = cd.kind === 'transient' ? HOST_RECONNECT_WAKE_FLOOR_MS : RECONNECT_CLEAR_FLOOR_MS;
    if (Date.now() - (s.attemptAt.get(shareId) ?? 0) >= floor) {
      s.cooldown.delete(shareId);
    }
  }
  // Return true for any offline -> online transition so callers can refresh cached hostOnline
  // and let drivePendingLinks(s) handle both never-attempted shares and cleared cooldowns.
  return true;
}

/**
 * 受邀者这台是否已将该旧分享加入 Agent-Net 路线且当前满足 Agent-Net 条件（供组分配声明支持执行机换线）。
 * 刻意区分「已加入 Agent-Net 路线」与「此刻 live.socket 恰好在线」：启动期或毫秒级重连窗口不再漏传
 * linkedShareExecutor 而把整段 25–30 分钟租约锁死在老 Device Link 上；纯老版或关开关受邀者仍返回 false。
 */
export function hasLinkedProviderShareGuest(shareId: string): boolean {
  const s = currentState();
  return !!s && guestEligible() && s.vault.joined.some(j => j.shareId === shareId);
}

/** 该已迁移分享的受邀端 Agent-Net 连接此刻是否正在积极建连中（用于启动/主机重启时短等防老 DL 抢跑，退避中或未迁移时不等待）。 */
export function isLinkedProviderShareConnecting(peer: string): boolean {
  const p = parseProviderSharePeer(peer);
  if (p?.role !== 'host') return false;
  const s = currentState();
  if (!s || !guestEligible()) return false;
  const link = s.vault.joined.find(j => j.shareId === p.shareId);
  if (!link) return false;
  if (p.deviceId !== link.route.hostDeviceId) {
    const notedUntil = s.notedExecutors.get(JSON.stringify([link.shareId, p.deviceId])) ?? 0;
    if (notedUntil <= Date.now()) return false;
  }
  const live = s.live.get(link.shareId);
  return !!live && !live.socket && live.connecting && live.serverRetryUntil <= Date.now();
}

/** 事件驱动地短等正在建连的分享 Agent-Net socket 就绪；连接成功或本次尝试失败时立即返回，不轮询。 */
export function waitLinkedProviderShareSocket(peer: string, maxWaitMs: number): Promise<AgentNetAppSocket | null> {
  const p = parseProviderSharePeer(peer);
  if (p?.role !== 'host') return Promise.resolve(null);
  const s = currentState();
  if (!s || !guestEligible()) return Promise.resolve(null);
  const link = s.vault.joined.find(j => j.shareId === p.shareId);
  if (!link) return Promise.resolve(null);
  const live = s.live.get(link.shareId);
  if (!live) return Promise.resolve(null);
  if (live.socket) return Promise.resolve(live.socket);
  if (!live.connecting || live.serverRetryUntil > Date.now() || maxWaitMs <= 0) return Promise.resolve(null);
  return new Promise<AgentNetAppSocket | null>((resolve) => {
    let settled = false;
    const finish = (socket: AgentNetAppSocket | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      live.socketWaiters.delete(finish);
      resolve(socket);
    };
    const timer = setTimeout(() => finish(null), Math.ceil(maxWaitMs));
    timer.unref?.();
    live.socketWaiters.add(finish);
  });
}

/** 组主机刚在 Agent-Net 上签发了某台执行机：在中转目录推送到达前的几十毫秒窗口内先把选路钉到该分享连接上。 */
export function noteLinkedProviderShareExecutor(shareId: string, executorDeviceId: string, expiresAt: number): void {
  const s = currentState();
  const link = s?.vault.joined.find(j => j.shareId === shareId);
  if (!s || !link || executorDeviceId === link.route.hostDeviceId || expiresAt <= Date.now()) return;
  const now = Date.now();
  for (const [k, until] of s.notedExecutors) if (until <= now) s.notedExecutors.delete(k);
  if (s.notedExecutors.size >= MAX_NOTED_EXECUTORS) s.notedExecutors.delete(s.notedExecutors.keys().next().value!);
  s.notedExecutors.set(JSON.stringify([shareId, executorDeviceId]), expiresAt);
  if (bound && guestEligible() && !s.live.has(shareId)) install(s, link);
}

function scheduleNextLinkDrive(s: State, delayMs: number): void {
  if (state !== s || !bound) return;
  clearRetryTimer(s);
  s.retryTimer = setTimeout(() => {
    s.retryTimer = null;
    if (state !== s || !bound) return;
    drivePendingLinks(s);
  }, Math.max(0, Math.ceil(delayMs)));
  s.retryTimer.unref?.();
}

function drivePendingLinks(s: State): void {
  if (state !== s || !bound || !guestEligible() || s.linking) return;
  if (s.vault.joined.length >= MAX_LINKS) {
    clearRetryTimer(s);
    return;
  }
  const poll = s.lastPoll;
  if (!poll?.invoke) return;
  const now = Date.now(), realm = getActiveAuthRealm();
  let soonestRetryMs: number | null = null;
  let candidate: ProviderShareReceived | undefined;
  for (const share of poll.received) {
    if (share.status !== 'active' || !(share.hostDeviceOnline ?? share.hostOnline)
      || share.owner.region !== realm || s.vault.joined.some(j => j.shareId === share.shareId)
      || poll.isAgentNetShare(share.shareId)) continue;
    const cd = s.cooldown.get(share.shareId);
    if (!cd || cd.until <= now) {
      candidate = share;
      break;
    }
    if (cd.kind === 'transient' || cd.kind === 'rate-limited') {
      const wait = cd.until - now;
      if (soonestRetryMs === null || wait < soonestRetryMs) soonestRetryMs = wait;
    }
  }
  if (!candidate) {
    if (soonestRetryMs !== null) scheduleNextLinkDrive(s, soonestRetryMs);
    else clearRetryTimer(s);
    return;
  }
  clearRetryTimer(s);
  s.linking = candidate.shareId;
  const invoke = poll.invoke;
  void linkOne(s, candidate, invoke)
    .catch((error: unknown) => {
      if (!ownerChanged(error)) {
        if (state === s && !s.vault.joined.some(j => j.shareId === candidate.shareId)) {
          const cd = s.cooldown.get(candidate.shareId);
          if (!cd || cd.until <= Date.now()) setTransientCooldown(s, candidate.shareId);
        }
        log.warn(`moving share ${short(candidate.shareId)} to Agent-Net failed: ${String(error)}`);
      }
    })
    .finally(() => {
      if (s.linking === candidate.shareId) s.linking = null;
      if (state === s && bound && guestEligible()) scheduleNextLinkDrive(s, LINK_NEXT_SHARE_PACING_MS);
    });
}

/**
 * 每次拉到收到的分享列表后调用（约每分钟）：整理已换线路的分享，再给还没换的分享发一次登记请求
 * （一次一个，冷却期内的不问）。只做本机判断时不发任何请求。
 */
export function linkReceivedProviderShares(input: {
  received: readonly ProviderShareReceived[];
  /** 已确认的完整列表；null 表示列表还没确认，这时不因为「不在列表里」而丢掉记录。 */
  confirmedShareIds: ReadonlySet<string> | null;
  /** 已经是 Agent-Net 分享（V2）的不需要换线路。 */
  isAgentNetShare(shareId: string): boolean;
  invoke: ShareInvoke | null;
}): void {
  let s: State;
  try { s = owner(); } catch { return; }
  s.lastPoll = input;
  const byId = new Map(input.received.map(share => [share.shareId, share]));
  for (const share of input.received) {
    if (share.hostDeviceId) s.hostDevices.set(share.shareId, share.hostDeviceId);
    noteHostPresence(s, share.shareId, Boolean(share.hostDeviceOnline ?? share.hostOnline));
  }
  for (const link of [...s.vault.joined]) {
    const share = byId.get(link.shareId);
    const stale = share ? share.status !== 'active' || share.memberId !== link.memberId || share.hostDeviceId !== link.route.hostDeviceId
      : !!input.confirmedShareIds && !input.confirmedShareIds.has(link.shareId);
    if (stale) forgetJoined(s, link.shareId);
  }
  if (!guestEligible()) return;
  for (const link of s.vault.joined) {
    // 4410（device-removed）会让底层客户端停止自重连；若 V1 列表确认分享仍有效（如曾被暂停后恢复或主机换代），重建连接原地恢复。
    const existing = s.live.get(link.shareId);
    if (existing?.client?.getConnectionIssue()?.kind === 'device-removed') {
      stopLive(existing);
      s.live.delete(link.shareId);
    }
    install(s, link);
  }
  drivePendingLinks(s);
}

async function linkOne(s: State, share: ProviderShareReceived, invoke: ShareInvoke): Promise<void> {
  s.attemptAt.set(share.shareId, Date.now());
  const seed = randomBytes(32).toString('base64url');
  const identity = transportIdentity(share.shareId, seed);
  let result: InvokeResultPayload;
  try {
    result = await invoke(`share:${share.shareId}`, PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
      [{ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey }]);
  } catch {
    if (state === s) setTransientCooldown(s, share.shareId);
    return;
  }
  if (state !== s) return;
  try { s.guard(); } catch { return; }
  if (!result.ok) {
    // 旧版本的分享者不认识这个通道或明确撤权：走 30 分钟不支持冷却；超时/繁忙/离线等瞬态错误走短退避。
    const code = result.error.code;
    const unsupported = code === 'CHANNEL_NOT_ALLOWED' || code === 'ACCESS_REVOKED';
    if (unsupported) {
      setUnsupportedCooldown(s, share.shareId);
      if (code === 'CHANNEL_NOT_ALLOWED') log.info(`share ${short(share.shareId)} stays on Device Link: the sharer's Cindy is older`);
    } else {
      setTransientCooldown(s, share.shareId);
    }
    return;
  }
  const parsed = parseProviderShareAgentNetLinkResponse(result.result);
  if (!parsed || 'unavailable' in parsed) {
    const reason = parsed && 'unavailable' in parsed ? parsed.unavailable : 'invalid';
    if (reason === 'rate-limited') {
      setRateLimitedCooldown(s, share.shareId, parsed && 'unavailable' in parsed ? parsed.retryAfterMs : undefined);
    } else if (reason === 'link-failed') {
      setTransientCooldown(s, share.shareId);
    } else {
      setUnsupportedCooldown(s, share.shareId);
    }
    log.info(`share ${short(share.shareId)} stays on Device Link (${reason})`);
    return;
  }
  const route = { ...parsed.route, server: stripSlash(parsed.route.server) };
  // 只接受和本机同一个官方 Agent-Net 服务、同一个区域、就是这个分享那台电脑的线路。
  if (!guestEligible() || route.server !== officialAgentNetBase() || route.region !== getActiveAuthRealm()
    || route.hostDeviceId !== share.hostDeviceId || !route.networkId.startsWith('account:') || !routeValid(route)) {
    setUnsupportedCooldown(s, share.shareId);
    log.warn(`share ${short(share.shareId)} offered an Agent-Net route this computer does not accept`);
    return;
  }
  if (s.vault.joined.length >= MAX_LINKS) {
    setUnsupportedCooldown(s, share.shareId);
    return;
  }
  const link: JoinedLink = { shareId: share.shareId, memberId: share.memberId, seed, route };
  try {
    save(s, { ...s.vault, joined: [...s.vault.joined.filter(j => j.shareId !== share.shareId), link] });
  } catch (error) {
    setTransientCooldown(s, share.shareId);
    throw error;
  }
  s.cooldown.delete(share.shareId);
  log.info(`share ${short(share.shareId)} moves to Agent-Net`);
  install(s, link);
}

/**
 * 会话选路（agentNetSharing.ts 的 sessionRoute）：受邀者这边已换线路的分享（含分享主机及其签名的组内执行机）
 * 用它的 Agent-Net 连接；连接还没起来时为 null（照旧走 Device Link）；不是换过线路的对端为 undefined（按原来的规则）。
 */
export function linkedProviderShareSessionSocket(peer: string): AgentNetAppSocket | null | undefined {
  try { return sessionSocketFor(peer); } catch { return undefined; }
}
function sessionSocketFor(peer: string): AgentNetAppSocket | null | undefined {
  const p = parseProviderSharePeer(peer);
  const s = p?.role === 'host' ? currentState() : null;
  const link = s?.vault.joined.find(j => j.shareId === p!.shareId);
  if (!s || !link) return undefined;
  const live = s.live.get(link.shareId);
  if (p!.deviceId === link.route.hostDeviceId) return live?.socket ?? null;
  const notedKey = JSON.stringify([link.shareId, p!.deviceId]);
  const notedUntil = s.notedExecutors.get(notedKey) ?? 0;
  if (notedUntil > 0 && notedUntil <= Date.now()) s.notedExecutors.delete(notedKey);
  if (!live?.socket?.scopedPeerTarget(peer) && notedUntil <= Date.now()) return undefined;
  return live?.socket ?? null;
}

/** 发往换过线路的分享的附件：连接通着时走 Agent-Net 附件，否则返回 null（照旧走 Device Link 附件）。 */
export function linkedProviderShareMediaTarget(peer: string) {
  try { return mediaTargetFor(peer); } catch { return null; }
}
function mediaTargetFor(peer: string) {
  const p = parseProviderSharePeer(peer);
  if (!p) return null;
  if (p.role === 'host') {
    const s = currentState();
    const link = s?.vault.joined.find(j => j.shareId === p.shareId), live = s?.live.get(p.shareId);
    if (!link || !live?.socket || !live.api || !controlOnSession(peer)) return null;
    const target = live.socket.scopedPeerTarget(peer);
    if (!target || target.delegation.resourceId !== p.shareId || target.delegation.networkId !== link.route.networkId
      || target.delegation.scope?.memberId !== link.memberId || !verifyDelegation(link.route.rootPublicKey, target.delegation)) return null;
    const slot = mediaSlot(link.route, p.shareId, link.memberId);
    return { api: live.api, recipient: target.relayId, transportKey: target.transportKey, slot, grantId: target.delegation.id, binding: agentNetMediaBinding(slot) };
  }
  const s = currentState(), hosted = s?.vault.hosted.find(h => h.shareId === p.shareId);
  if (hosted) {
    const api = hostAgentNetClient();
    if (hosted.pendingUnlink || !api || api.rootPublicKey !== hosted.route.rootPublicKey || api.certificate.networkId !== hosted.route.networkId
      || !controlOnSession(peer)) return null;
    const target = currentAgentNetScopedTarget(peer);
    if (!target || target.delegation.resourceId !== p.shareId || target.delegation.networkId !== hosted.route.networkId
      || target.delegation.scope?.memberId !== p.memberId || !verifyDelegation(hosted.route.rootPublicKey, target.delegation)) return null;
    const slot = mediaSlot(hosted.route, p.shareId, p.memberId);
    return { api, recipient: target.relayId, transportKey: target.transportKey, slot, grantId: target.delegation.id, binding: agentNetMediaBinding(slot) };
  }
  if (!controlOnSession(peer)) return null;
  const verified = executorVerifiedTarget(peer);
  if (!verified) return null;
  const slot = mediaSlot({ rootPublicKey: verified.api.rootPublicKey, networkId: verified.api.certificate.networkId }, p.shareId, p.memberId);
  return { api: verified.api, recipient: verified.target.relayId, transportKey: verified.target.transportKey,
    slot, grantId: verified.proof.id, binding: agentNetMediaBinding(slot) };
}

/** 读换过线路的分享发来的附件：只认本机登记过的分区或本机经用户签名授权的执行机分区，附件键本身不提供地址。 */
export function linkedProviderShareMediaClient(slot: string, networkId: string, caller?: string): AgentNetClient | null {
  try { return mediaClientFor(slot, networkId, caller); } catch { return null; }
}
function mediaClientFor(slot: string, networkId: string, caller?: string): AgentNetClient | null {
  const p = parseProviderSharePeer(caller);
  if (!p) return null;
  if (p.role === 'guest') {
    const s = currentState(), hosted = s?.vault.hosted.find(h => h.shareId === p.shareId);
    if (hosted) {
      if (hosted.pendingUnlink || hosted.route.networkId !== networkId || mediaSlot(hosted.route, p.shareId, p.memberId) !== slot) return null;
      const api = hostAgentNetClient();
      return api && api.rootPublicKey === hosted.route.rootPublicKey && api.certificate.networkId === networkId ? api : null;
    }
    const verified = caller ? executorVerifiedTarget(caller) : null;
    if (!verified || verified.api.certificate.networkId !== networkId) return null;
    const expected = mediaSlot({ rootPublicKey: verified.api.rootPublicKey, networkId }, p.shareId, p.memberId);
    return expected === slot ? verified.api : null;
  }
  const s = currentState(), link = s?.vault.joined.find(j => j.shareId === p.shareId);
  if (!link || link.route.networkId !== networkId || mediaSlot(link.route, p.shareId, link.memberId) !== slot) return null;
  return s!.live.get(p.shareId)?.api ?? null;
}

/** 拓扑面板只读视图：已换到 Agent-Net 的旧分享在连接就绪且没被旧链路占住时按 `agent-net` 展示。 */
export function linkedProviderShareRouteViews(
  linkByShare: ReadonlyMap<string, DeviceLinkPeerLinkView>,
): DeviceLinkProviderShareRouteView[] {
  const s = currentState();
  if (!s || !guestEligible()) return [];
  const out: DeviceLinkProviderShareRouteView[] = [];
  for (const joined of s.vault.joined) {
    const live = s.live.get(joined.shareId), sock = live?.socket;
    if (!sock) continue;
    const link = linkByShare.get(joined.shareId) ?? null;
    if (link?.open && !controlOnSession(link.deviceId)) continue;
    const peerKey = link?.deviceId ?? providerShareHostPeer(joined.shareId, joined.route.hostDeviceId);
    const targetId = sock.sessionDevice?.(peerKey) ?? peerKey;
    const snap = sock.peerSnapshot(targetId);
    const scopedRelay = sock.relayRoute?.() ?? null;
    out.push({
      shareId: joined.shareId,
      path: snap?.path ?? (link?.open ? link.path : null),
      protocol: 'agent-net',
      rttMs: snap?.rttMs ?? (link?.open ? link.rttMs : null),
      sentAgoMs: link?.sentAgoMs ?? null,
      receivedAgoMs: link?.receivedAgoMs ?? null,
      relayKind: 'official',
      relayHost: null,
      ...(scopedRelay?.via ? { relayTransport: scopedRelay.via } : {}),
      relayRttMs: scopedRelay?.rttMs ?? null,
      region: joined.route.region,
    });
  }
  return out;
}

/** 跟着 agentNetSharing.ts 的 bindAgentNetSharing：Agent-Net 开关、账号或中转一变，连接整批重建。 */
export function bindLinkedProviderShares(client: RoutedDeviceLinkClient, options: ScopedConnectionOptions): () => void {
  stopLinkedProviderShares();
  const offPresence = typeof client.onPresenceChanged === 'function' ? client.onPresenceChanged(snap => {
    const p = parseProviderSharePeer(snap.deviceId);
    const s = p?.role === 'host' ? currentState() : null;
    if (!s || s.hostDevices.get(p!.shareId) !== p!.deviceId) return;
    const becameOnline = noteHostPresence(s, p!.shareId, snap.online);
    if (!s.lastPoll) return;
    s.lastPoll = {
      ...s.lastPoll,
      received: s.lastPoll.received.map(share => share.shareId === p!.shareId
        ? { ...share, hostOnline: snap.online, hostDeviceOnline: snap.online } : share),
    };
    if (becameOnline) drivePendingLinks(s);
  }) : undefined;
  const target = { client, options, offPresence };
  bound = target;
  try {
    const s = owner();
    for (const link of s.vault.joined) install(s, link);
    drivePendingLinks(s);
  } catch (error) {
    if ((error as Error)?.message !== 'AGENT_NET_OWNER_CHANGED') log.warn(`linked shares unavailable: ${String(error)}`);
  }
  return () => { if (bound === target) stopLinkedProviderShares(); };
}
/** 主连接刚连上：已换线路的立即装配，尚未迁移的 received 分享也立即开始收敛（不等下一轮列表轮询）。 */
export function ensureLinkedProviderShares(): void {
  if (!bound) return;
  try {
    const s = owner();
    for (const link of s.vault.joined) install(s, link);
    drivePendingLinks(s);
  } catch { /* 账号切换中：下一次绑定再装。 */ }
}
/** 网络恢复、系统唤醒或 Agent-Net 主连接恢复时：立刻唤醒处于本地瞬态退避中的已迁移分享，并驱动待迁移分享收敛（遵守服务端 429 Retry-After）。 */
export function wakeLinkedProviderShares(reason: 'network-changed' | 'system-resume' | 'agent-net-ready'): void {
  if (!bound || !guestEligible()) return;
  try {
    const s = owner();
    for (const [shareId, cd] of [...s.cooldown]) {
      if (cd.kind === 'transient') s.cooldown.delete(shareId);
    }
    for (const link of s.vault.joined) install(s, link);
    for (const live of s.live.values()) wakeLiveShare(live, reason);
    drivePendingLinks(s);
  } catch { /* 账号切换中：下一次绑定再处理。 */ }
}
export function stopLinkedProviderShares(): void {
  bound?.offPresence?.();
  bound = null;
  if (!state) return;
  clearRetryTimer(state);
  for (const live of state.live.values()) stopLive(live);
  state.live.clear();
}

export const __testing = {
  reset(): void {
    bound?.offPresence?.();
    if (state) retire(state);
    state = null; bound = null; vaultFileWrites.clear(); unlinkRetryAt.clear(); executorWrites.clear(); hostDelegationCache.clear();
    controlOnSession = () => false; socketStateListeners.clear();
  },
  mediaSlot,
  transportIdentity,
};
