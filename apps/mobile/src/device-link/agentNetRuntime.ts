import * as Network from 'expo-network';
import { subscribeAppForegroundState } from '@/platform/appForegroundState';
import {
  AgentNetMembership, AgentNetSocket, NativeTransport, isIpv4Literal, isUsableIpv6Candidate, resolveUdpServerPortable,
  type SessionConfig, type SessionHandle,
} from '@cindy/agent-net/portable';
import { agentNetStunServer } from '@cindy/agent-net-protocol';
import { getOfficialAgentNetPeerBase } from '@cindy/maker-shared/client-endpoints';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getOfficialAgentNetApiBaseUrl, getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { apiFetchRaw } from '@/api/client';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, isAgentNetOnlyRoute, subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';
import { MobileAgentNetEngine } from './agentNetNative';
import type { createMobileAgentNetWebRtc } from './agentNetWebRtc';
import { ensureMobileAgentNetIdentity, clearMobileAgentNetIdentity, currentMobileAgentNetIdentity, type MobileAgentNetEnrollmentOptions } from './agentNetIdentity';
import { getMobileAgentNetPreferences, mobileAgentNetRequiresEncryption, setMobileAgentNetPreferences, subscribeMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from './agentNetPreferences';
import { clearMobileAgentNetNotifications, clearMobileAgentNetNotificationDelivery, refreshMobileAgentNetNotificationPreferences,
  mobileAgentNetNotificationScope, mutateMobileAgentNetNotificationRegistration, updateMobileAgentNetNotificationTrust,
  sendMobileAgentNetNotification } from './agentNetNotifications';
import { installMobileAgentNetPush } from './agentNetPushRegistry';
import { installMobileAgentNetMedia, type MobileMediaPreparation } from './agentNetMediaRegistry';
import { mobileAgentNetDiscovery } from './agentNetLan';
import { verifyMobileAgentNetCertificate, verifyMobileAgentNetDelegation } from './agentNetProtocol';
import { readMobileAgentNetDirectory, writeMobileAgentNetDirectory } from './agentNetDirectoryCache';
import { verifyMobileAgentNetModeProof } from './agentNetMode';
import { clearMobileAgentNetRefusal, mobileAgentNetIdentityRefused, recordMobileAgentNetRefusal } from './agentNetRefusal';
import { connectMobileAgentNetSharingSession, mobileAgentNetSharingMediaTarget, mobileAgentNetSharingReachable,
  mobileAgentNetSharingSession, setMobileAgentNetPrivateSharingSupport, useMobileAgentNetSharingSessions } from './agentNetSharing';
import { DeviceLinkRegistrationRemovedError, isScopedPeer } from '@cindy/device-link';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

let current: { socket: AgentNetSocket; guard(): void; liveDirectory: boolean } | null = null;
let mobileWebRtc: ReturnType<typeof createMobileAgentNetWebRtc>;
let openAttempt = 0;
const pendingMediaDirectory = new Set<Promise<unknown>>();
const mediaWaiters = new Set<() => void>();
const directoryListeners = new Set<() => void>();
export function subscribeMobileAgentNetDirectory(listener: () => void): () => void {
  directoryListeners.add(listener);
  return () => { directoryListeners.delete(listener); };
}
export function isMobileAgentNetDirectoryPending(): boolean {
  return isMobileAgentNetActive() && (!live() || current?.liveDirectory !== true);
}
let refusedMediaAttempt: number | undefined;
function notifyMediaWaiters(): void { for (const check of mediaWaiters) check(); }
function trackMediaDirectory(work: Promise<unknown>): void {
  pendingMediaDirectory.add(work);
  const finish = () => { if (pendingMediaDirectory.delete(work)) notifyMediaWaiters(); };
  void work.then(finish, finish);
}
function live(): AgentNetSocket | null {
  try { current?.guard(); return current?.socket ?? null; } catch { return null; }
}
/** True once the Agent-Net service refused this phone's identity (e.g. permanently revoked on removal); resets on account/route/preference change. */
export { mobileAgentNetIdentityRefused };
/** After this removed phone rejoined (deviceRejoin.ts): its next connection tries Agent-Net again instead of running as with it off. */
export function clearMobileAgentNetIdentityRefusal(): void {
  clearMobileAgentNetRefusal();
  membership.reset();
}
function isMobileIdentityRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  const status = (error as { status?: unknown } | null)?.status;
  const code = (error as { code?: unknown } | null)?.code;
  return /^AGENT_NET_UPGRADE_(401|403)$/.test(message)
    || status === 401 || status === 403
    || code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'
    || code === 'DEVICE_REVOKED';
}
/** What the service answered, for the diagnostic log: an error code or status, never a message body or credential. */
function refusalReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code, status = (error as { status?: unknown } | null)?.status;
  if (typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  if (/^AGENT_NET_[A-Z0-9_]{1,60}$/.test(message)) return message;
  return typeof status === 'number' ? 'HTTP_' + status : 'REFUSED';
}
function noteMobileIdentityRefused(reason: string): boolean {
  refusedMediaAttempt = openAttempt;
  notifyMediaWaiters();
  if (mobileAgentNetRequiresEncryption()) return false;
  return recordMobileAgentNetRefusal(reason);
}
/**
 * 2026-11-26（用户定：被删后默认关掉，再打开就重新加入）：官方服务说这台手机被移除过——身份被撤销（`DEVICE_REVOKED`），或读到的
 * 账号设备列表里没有它（重新登录后 Device Link 照常能连，同账号的电脑却在 Agent-Net 上都拦它，手机分不清被拦和慢，只能干等）——
 * 就把开关关掉并记下原因；设置里写明「重新打开即可重新加入」，打开时由 deviceRejoin.ts 重新加入。网络错误不算。
 * 「仅使用加密连接」时不关：关了就会改走未加密的 Device Link，照旧走「已移除」的重新加入入口。
 */
function turnOffMobileAgentNetAfterRemoval(): boolean {
  const preferences = getMobileAgentNetPreferences();
  if (getActiveSelfHostedRelay() || !preferences.ready || !preferences.enabled || mobileAgentNetRequiresEncryption()) return false;
  void setMobileAgentNetPreferences({ enabled: false, removed: true }).catch(() => undefined);
  return true;
}
const isRevocation = (error: unknown) => (error as { code?: unknown } | null)?.code === 'DEVICE_REVOKED';

// ─── Sessions (docs/agent-net-session-plan.md §10, stage 4), as the Desktop's agentNetRuntime.ts ───────────────────
let sessionConfig: SessionConfig | null = null;
/** When this phone's connection to each peer came up (or changed), `performance.now()`; the session layer waits briefly after it. */
const peerConnectedAt = new Map<string, number>();
/**
 * Verified direct UDP addresses from the previous socket on the same local IP (process memory only, never persisted;
 * cleared on account/route/preference change and on physical route switches). Lets a foreground resume dial LAN computers
 * straight away without waiting for the relay WebSocket and relay UDP registration first.
 */
const MAX_REMEMBERED_DIRECT = 64;
const rememberedDirect = new Map<string, { address: string; port: number; localIp: string | null }>();
let lastKnownLocalIp: string | null = null;
function isPrivateAddress(address: string): boolean {
  if (address.includes(':')) return /^(fe80:|fc|fd)/i.test(address);
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254);
}
function rememberDirectAddress(deviceId: string, address: { address: string; port: number }, localIp: string | null): void {
  if (rememberedDirect.has(deviceId)) rememberedDirect.delete(deviceId);
  else if (rememberedDirect.size >= MAX_REMEMBERED_DIRECT) rememberedDirect.delete(rememberedDirect.keys().next().value!);
  rememberedDirect.set(deviceId, { address: address.address, port: address.port, localIp });
}
/**
 * Turns Agent-Net sessions on for this phone's connections: the main one (same account) and each shared task's own
 * (cross-account, as a guest). Two new nodes then talk on sessions instead of Device Link frames; with an older computer,
 * or Agent-Net off, nothing changes.
 */
export function useMobileAgentNetSessions(config: SessionConfig | null): void {
  sessionConfig = config;
  if (config) live()?.useSessions(config);
  useMobileAgentNetSharingSessions(config);
}
/** The live session with this peer: a device of this account on the main connection, a shared task on its own; null otherwise. */
export function mobileAgentNetSession(peer: string): SessionHandle | null {
  if (isScopedPeer(peer)) return mobileAgentNetSharingSession(peer);
  return live()?.session(peer) ?? null;
}
/** Connects before the first link so its session exists before the first message (PortableSocket.connectSession). */
export function connectMobileAgentNetSessionPeer(peer: string): Promise<boolean> {
  if (isScopedPeer(peer)) return connectMobileAgentNetSharingSession(peer);
  const socket = live();
  if (!socket) return Promise.resolve(false);
  // Both sides dialing at once: this phone's handshake can lose to the computer's, whose connection is up meanwhile.
  return socket.connectSession(peer).then(connected => connected || socket.pathTo(peer) !== null);
}
/**
 * This peer on this phone's Agent-Net (AgentNetSessionLinksOptions.agentNetPeer): a device of this account online on it now,
 * known but offline, or null (Agent-Net off, not an Agent-Net device). A shared task: online while its own connection exists.
 */
export function mobileAgentNetPeerState(peer: string): 'online' | 'offline' | null {
  if (isScopedPeer(peer)) return mobileAgentNetSharingReachable(peer) ? 'online' : null;
  const socket = live();
  if (!socket || !isMobileAgentNetActive() || !socket.knowsPeer(peer)) return null;
  return socket.canConnectSession(peer) ? 'online' : 'offline';
}
export function mobileAgentNetPeerRoute(peer: string, mode?: 'passive') {
  const snapshot = live()?.peerSnapshot(peer, mode);
  return {
    path: snapshot?.path ?? null,
    rttMs: snapshot?.rttMs ?? null,
    directTransport: snapshot?.directTransport,
    peerRelayVia: snapshot?.peerRelayVia,
  };
}
export function mobileAgentNetRelayStalled(peer: string): void {
  if (!isScopedPeer(peer)) live()?.relayStalled();
}
export function mobileAgentNetPeerConnectedAt(peer: string): number | null { return peerConnectedAt.get(peer) ?? null; }
/**
 * The phone changed networks: connections send from the new address now and candidates are gathered again. `routeChanged`
 * (Wi-Fi ↔ cellular, lost and back) also replaces the relay connection, which may sit half-open on the old route.
 */
export function notifyMobileAgentNetNetworkChanged(options?: { routeChanged?: boolean }): void {
  if (options?.routeChanged) {
    mobileWebRtc?.suspend();
    rememberedDirect.clear();
    lastKnownLocalIp = null;
  }
  const socket = live();
  if (options?.routeChanged) socket?.replaceRelayConnection(); else socket?.networkChanged();
}

// ─── Devices removed in Device Link (docs/dev-rules/protocol-compatibility/agent-net-device-removal.md) ─────────────
/**
 * On the official Agent-Net, a computer removed from this account in Device Link keeps a valid certificate until it signs
 * in again; like the Desktop, this phone accepts only devices in the account's Device Link list. The list is read through
 * a raw official Device Link request. The merged UI directory can contain the same removed certificate.
 */
let deviceListReader: (() => Promise<readonly string[] | null>) | null = null;
const membership = new AgentNetMembership({
  readDeviceLinkDeviceIds: () => deviceListReader?.() ?? Promise.resolve(null),
  apply: rule => {
    if (getActiveSelfHostedRelay()) return;
    const socket = live();
    socket?.restrictPeers(rule);
    // A later read of the list (it is read again in the background) no longer has this phone: removed, as at open below.
    const self = currentMobileAgentNetIdentity()?.api.identity.deviceId;
    if (socket && self && rule.allowed && !rule.allowed.includes(self)) {
      if (mobileAgentNetRequiresEncryption()) socket.close(4410);
      else turnOffMobileAgentNetAfterRemoval();
    }
  },
  active: () => !!live() && !getActiveSelfHostedRelay(),
});
/** An existing read of the official device list finished (it started at `startedAt`). */
export function noteMobileAgentNetDeviceList(deviceIds: readonly string[], startedAt: number): void {
  if (!getActiveSelfHostedRelay() && getMobileAgentNetPreferences().enabled && isMobileAgentNetActive()) {
    membership.noteDeviceList(deviceIds, startedAt);
  }
}

// ─── The relay's STUN and UDP forwarding (`/api/agent-net/info`) ─────────────────────────────────────────────────
// A foreground reconnect can reuse both an in-flight lookup and its result.
const RELAY_INFO_TTL_MS = 10 * 60_000;
const RELAY_INFO_RETRY_MS = 60_000;
interface RelayInfo { server: string | null; privateSharing: boolean; selfHosted: boolean; }
const relayInfo = new Map<string, RelayInfo & { nextReadAt: number; pending?: Promise<RelayInfo> }>();
function readRelayInfo(base: string): Promise<RelayInfo> {
  const entry = relayInfo.get(base) ?? { server: null, privateSharing: false, selfHosted: false, nextReadAt: 0 };
  if (entry.pending) return entry.pending;
  if (Date.now() < entry.nextReadAt) return Promise.resolve(entry);
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 5_000);
  entry.pending = (async () => {
    let interval = RELAY_INFO_RETRY_MS;
    try {
      const response = await fetch(base + '/api/agent-net/info', { signal: abort.signal });
      if (response.ok) {
        const info = await response.json();
        entry.selfHosted = info?.mode === 'self-hosted';
        entry.server = agentNetStunServer(base, info);
        entry.privateSharing = Array.isArray(info?.features) && info.features.includes('private-sharing-v1');
        interval = RELAY_INFO_TTL_MS;
      }
    } catch { /* Keep the last known server while the lookup is unavailable. */ }
    finally {
      clearTimeout(timer);
      entry.nextReadAt = Date.now() + interval;
    }
    return entry;
  })().finally(() => { entry.pending = undefined; });
  relayInfo.set(base, entry);
  return entry.pending;
}
export function isMobileAgentNetActive(): boolean {
  const settings = getMobileAgentNetPreferences(), route = getActiveSelfHostedRelay();
  // 只走 V2 的网络(别人分享来的中转)不看「启用 Agent-Net」开关:没有旧版可退。
  if (isAgentNetOnlyRoute(route)) return settings.ready && MobileAgentNetEngine.available() && !!route!.signing?.agentNet?.certificate;
  return settings.ready && settings.enabled && MobileAgentNetEngine.available()
    && !mobileAgentNetIdentityRefused()
    && (route ? !!route.signing?.agentNet : !!getOfficialAgentNetApiBaseUrl());
}
export function mobileAgentNetShouldUseLegacyPeer(id: string): boolean { return live()?.knowsPeer(id) === false; }
export function mobileAgentNetShouldProbeLegacyPeer(id: string): boolean { const socket = live(); return !!socket?.knowsPeer(id) && !socket.supports(id); }
export function mobileAgentNetPrefersPrimary(payload: unknown): boolean {
  const value = payload as { transportAttestation?: { enabled?: unknown } } | null;
  return value?.transportAttestation?.enabled === true;
}
export function mobileAgentNetMediaPeer(deviceId: string) {
  const socket = live();
  if (!socket) return null;
  const certificate = socket.certificateFor(deviceId);
  return certificate ? { certificate } : null;
}
export function canUploadMobileAgentNetMedia(deviceId?: string): boolean {
  // A known V2 sharing route's errors must never permit plaintext fallback.
  if (deviceId && isScopedPeer(deviceId)) return !!mobileAgentNetSharingMediaTarget(deviceId);
  if (!deviceId || !isMobileAgentNetActive()) return false;
  const socket = live(), certificate = socket?.certificateFor(deviceId);
  if (!certificate && socket?.knowsPeer(deviceId)) throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
  return !!certificate;
}
async function prepareMediaUpload({ deviceId, signal, assertCurrent }: MobileMediaPreparation): Promise<() => void> {
  const owner = getMobileAuthOwner(), route = getSelfHostedRelayRouteGeneration(), preferences = getMobileAgentNetPreferences();
  const refusal = refusedMediaAttempt;
  let preferencesLoaded = preferences.ready;
  let attempt: number | undefined;
  const guard = () => {
    assertCurrent?.();
    if (signal?.aborted) throw new Error('MEDIA_CANCELLED');
    const settings = getMobileAgentNetPreferences();
    // The first successful read publishes exactly once. Any later preference change invalidates this upload.
    const expectedGeneration = preferences.generation + (!preferences.ready && settings.ready ? 1 : 0);
    if (!isMobileAuthOwnerCurrent(owner) || route !== getSelfHostedRelayRouteGeneration()
      || settings.generation !== expectedGeneration || (attempt !== undefined && attempt !== openAttempt)) throw new Error('AGENT_NET_OWNER_CHANGED');
    if (deviceId && !isScopedPeer(deviceId) && (refusal !== refusedMediaAttempt ||
      (refusedMediaAttempt === openAttempt && mobileAgentNetRequiresEncryption()))) throw new Error('AGENT_NET_IDENTITY_REFUSED');
  };
  const ready = () => {
    guard();
    if (!preferencesLoaded) return false;
    if (!deviceId || isScopedPeer(deviceId) || !isMobileAgentNetActive() || !pendingMediaDirectory.size
      || live()?.certificateFor(deviceId)) return true;
    attempt = openAttempt;
    return false;
  };
  if (!ready()) {
    let timer: ReturnType<typeof setTimeout> | undefined, check!: () => void;
    try {
      await new Promise<void>((resolve, reject) => {
        check = () => { try { if (ready()) resolve(); } catch (error) { reject(error); } };
        mediaWaiters.add(check);
        signal?.addEventListener('abort', check, { once: true });
        timer = setTimeout(resolve, 3_000);
        if (!preferencesLoaded) void waitForMobileAgentNetPreferences().then(() => { preferencesLoaded = true; check(); }, reject);
      });
    } finally {
      mediaWaiters.delete(check);
      signal?.removeEventListener('abort', check);
      clearTimeout(timer);
    }
    guard();
    if (!getMobileAgentNetPreferences().ready) throw new Error('AGENT_NET_PREFERENCES_UNREADABLE');
  }
  return guard;
}
installMobileAgentNetMedia({
  prepare: prepareMediaUpload,
  available: canUploadMobileAgentNetMedia,
  requiresEncryption: mobileAgentNetRequiresEncryption,
  async upload(options) {
    const owner = getMobileAuthOwner(), route = getSelfHostedRelayRouteGeneration(), generation = getMobileAgentNetPreferences().generation;
    const guard = () => {
      options.assertCurrent?.();
      if (!owner.accountKey || !isMobileAuthOwnerCurrent(owner) || route !== getSelfHostedRelayRouteGeneration()
        || generation !== getMobileAgentNetPreferences().generation) throw new Error('AGENT_NET_OWNER_CHANGED');
    };
    guard();
    const { uploadMobileAgentNetMedia } = await import('./agentNetMedia');
    guard();
    const result = await uploadMobileAgentNetMedia(options.deviceId, options.size, options.contentType, options.read, { ...options, assertCurrent: guard });
    guard(); return result;
  },
});
const attestationLogAt = new Map<string, number>();
export function verifyMobileAgentNetTransportProof(peer: string, requestId: string, proof: unknown): boolean {
  const socket = live();
  if (!socket?.knowsPeer(peer)) return true;
  const certificate = socket.certificateFor(peer);
  if (certificate && verifyMobileAgentNetModeProof(certificate, socket.deviceId, requestId, proof)) {
    attestationLogAt.delete(peer);
    return true;
  }
  const reason = !certificate ? 'no-certificate' : proof == null ? 'missing-proof' : 'invalid-proof';
  const now = Date.now();
  const last = attestationLogAt.get(peer) ?? 0;
  if (now - last >= 30_000) {
    attestationLogAt.set(peer, now);
    mobileDebugLog('warn', 'device-link', 'agent-net transport attestation rejected', {
      peer: peer.slice(0, 8),
      reason,
      hasCert: Boolean(certificate),
      hasProof: proof != null,
    });
  }
  return false;
}
export function stopMobileAgentNetRuntime(): void {
  openAttempt++;
  mobileWebRtc?.dispose();
  mobileWebRtc = undefined;
  pendingMediaDirectory.clear();
  clearMobileAgentNetRefusal();
  const previous = current; current = null;
  previous?.socket.close();
  notifyMediaWaiters();
  peerConnectedAt.clear();
  attestationLogAt.clear();
  rememberedDirect.clear();
  lastKnownLocalIp = null;
  deviceListReader = null;
  membership.reset();
  clearMobileAgentNetNotifications();
  void clearMobileAgentNetIdentity();
}
subscribeMobileAuthOwner(stopMobileAgentNetRuntime);
subscribeSelfHostedRelayRoute(stopMobileAgentNetRuntime);
subscribeMobileAgentNetPreferences(stopMobileAgentNetRuntime);
installMobileAgentNetPush({ selected: isMobileAgentNetActive, clear: clearMobileAgentNetNotificationDelivery,
  refreshPreferences: refreshMobileAgentNetNotificationPreferences,
  scope: mobileAgentNetNotificationScope, mutate: mutateMobileAgentNetNotificationRegistration });

export function openMobileAgentNetSocket(options: MobileAgentNetEnrollmentOptions): Promise<AgentNetSocket | null> {
  if (!isMobileAgentNetActive()) return Promise.resolve(null);
  const attempt = ++openAttempt;
  // The old socket is no longer live, even if opening its replacement stalls.
  peerConnectedAt.clear();
  mobileWebRtc?.dispose();
  mobileWebRtc = undefined;
  pendingMediaDirectory.clear();
  const work = openSocket(options, attempt);
  trackMediaDirectory(work);
  notifyMediaWaiters();
  return work;
}
async function openSocket(options: MobileAgentNetEnrollmentOptions, attempt: number): Promise<AgentNetSocket> {
  const owner = getMobileAuthOwner(), route = getSelfHostedRelayRouteGeneration();
  const preferences = getMobileAgentNetPreferences();
  const scopeCurrent = () => attempt === openAttempt && isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === route
    && getMobileAgentNetPreferences().generation === preferences.generation;
  const guard = () => {
    if (!scopeCurrent() || !isMobileAgentNetActive()) {
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
  };
  guard();
  // Read again on every network change, for this phone's candidates (NativeTransport.networkChanged).
  // Prefer native multi-interface enumeration (Wi-Fi, cellular, VPN/Tailscale, IPv4 + IPv6); fall back to
  // expo-network on older OTA binaries that do not expose `localIpAddresses` yet.
  const sanitizeCandidateIps = (raw: readonly string[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const ip = typeof item === 'string' ? item.trim().split('%')[0] : '';
      if (!ip || seen.has(ip)) continue;
      if (isIpv4Literal(ip)) {
        if (ip === '0.0.0.0' || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
        seen.add(ip); out.push(ip);
      } else if (ip.includes(':') && isUsableIpv6Candidate(ip)) {
        seen.add(ip); out.push(ip);
      }
    }
    return out;
  };
  const addresses = async (): Promise<string[]> => {
    let found: string[] = [];
    try {
      const nativeIps = await MobileAgentNetEngine.localIpAddresses?.();
      if (Array.isArray(nativeIps) && nativeIps.length > 0) found = sanitizeCandidateIps(nativeIps);
    } catch { /* Fall back to expo-network below. */ }
    if (found.length === 0) {
      try {
        const address = await Network.getIpAddressAsync();
        if (address) found = sanitizeCandidateIps([address]);
      } catch { /* Relay remains available without a local candidate. */ }
    }
    if (attempt === openAttempt) {
      const nextLocalIp = found.find(ip => isIpv4Literal(ip)) ?? found[0] ?? null;
      if (lastKnownLocalIp && nextLocalIp && lastKnownLocalIp !== nextLocalIp) {
        rememberedDirect.clear();
      }
      lastKnownLocalIp = nextLocalIp;
    }
    return found;
  };
  const official = preferences.enabled && !getActiveSelfHostedRelay();
  let membershipReady: Promise<void> = Promise.resolve();
  if (official) {
    deviceListReader = async () => {
      guard();
      const token = await options.getAccessToken();
      guard();
      if (!token) return null;
      const list = await apiFetchRaw<{ devices: { deviceId: string }[] }>('/api/device-link/devices', {
        baseUrl: getOfficialDeviceLinkApiBaseUrl(), token, assertCurrent: guard, timeoutMs: 3_000,
      });
      guard();
      return list.devices.map(device => device.deviceId);
    };
    if (!membership.hasDeviceList()) {
      membershipReady = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Bound pre-open wait to 1s so a slow /api/device-link/devices does not stall cold-start
          // socket open for 3s; the 3s request still finishes in the background and applies via
          // membership.apply / post-open check if it resolves later.
          await Promise.race([membership.prime(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); })]);
        } finally { clearTimeout(timer); }
      })();
    }
  }
  const initialIpsPromise = preferences.enabled ? addresses() : Promise.resolve<string[]>([]);
  let identity: Awaited<ReturnType<typeof ensureMobileAgentNetIdentity>>;
  try {
    identity = await ensureMobileAgentNetIdentity(options); guard();
  } catch (error) {
    guard();
    if (official && mobileAgentNetRequiresEncryption() && isRevocation(error)) {
      noteMobileIdentityRefused(refusalReason(error));
      throw new DeviceLinkRegistrationRemovedError();
    }
    if (official && isRevocation(error)) turnOffMobileAgentNetAfterRemoval();
    if (isMobileIdentityRefusal(error) && noteMobileIdentityRefused(refusalReason(error))) throw new Error('AGENT_NET_IDENTITY_REFUSED');
    throw error;
  }
  const enginePromise = identity.newTransportEngine(guard, preferences.enabled);
  enginePromise.catch(() => undefined);
  let cached: Awaited<ReturnType<typeof readMobileAgentNetDirectory>>;
  let engine: MobileAgentNetEngine;
  let initialIps: string[];
  try {
    [cached, engine, initialIps] = await Promise.all([
      readMobileAgentNetDirectory(identity),
      enginePromise,
      initialIpsPromise,
      membershipReady,
    ]);
    guard();
  } catch (error) {
    void enginePromise.then(created => created.destroy()).catch(() => undefined);
    throw error;
  }
  // Signed in again after a removal: Device Link is back, but the account's device list does not have this phone, so every
  // computer of the account refuses it on Agent-Net. Run as with Agent-Net off instead of waiting on them (2026-11-26); with
  // 「仅使用加密连接」 there is nothing to fall back to: the same "removed" (with 「重新加入」) as a revoked identity, as the Desktop.
  if (official && membership.lists(options.deviceId) === false) {
    void engine.destroy().catch(() => undefined);
    if (mobileAgentNetRequiresEncryption()) {
      noteMobileIdentityRefused('NOT_ON_ACCOUNT_DEVICE_LIST');
      throw new DeviceLinkRegistrationRemovedError();
    }
    turnOffMobileAgentNetAfterRemoval();
    if (noteMobileIdentityRefused('NOT_ON_ACCOUNT_DEVICE_LIST')) throw new Error('AGENT_NET_IDENTITY_REFUSED');
    throw new DeviceLinkRegistrationRemovedError();
  }
  const cachedDirectory = [...(cached?.devices ?? [])];
  // Match Desktop's offline startup: our validated local certificate keeps the
  // node alive for V1 compatibility, without authorizing any unknown remote peer
  // or extending the cached directory's original validity window.
  if (!cachedDirectory.some(view => view.certificate.deviceId === identity.api.identity.deviceId)) {
    cachedDirectory.push({ certificate: identity.api.certificate, name: '', online: false, remoteControlEnabled: false, capabilities: [] });
  }
  const localIp = initialIps.find(ip => isIpv4Literal(ip)) ?? initialIps[0] ?? null;
  const initialCandidates = new Map<string, { address: string; port: number }>();
  if (preferences.enabled && cached?.devices.length) {
    const cachedIds = new Set(cached.devices.map(view => view.certificate.deviceId));
    for (const [deviceId, item] of rememberedDirect) {
      if (deviceId === identity.api.identity.deviceId || !cachedIds.has(deviceId)) continue;
      if (isPrivateAddress(item.address) && (!localIp || item.localIp !== localIp)) continue;
      initialCandidates.set(deviceId, { address: item.address, port: item.port });
    }
  }
  let firstAddressRead = true;
  const readAddresses = async (): Promise<string[]> => {
    if (firstAddressRead) { firstAddressRead = false; return initialIps; }
    return addresses();
  };
  const connectedDuringOpen = new Map<string, number>();
  let openingDirectory = cachedDirectory.map(view => ({ deviceId: view.certificate.deviceId, online: false }));
  let receivedLiveDirectory = false;
  let rtc: ReturnType<typeof createMobileAgentNetWebRtc>;
  try {
    const socket = await AgentNetSocket.openWithBindings({
      client: identity.api, assertCurrent: guard, userId: owner.accountId,
      cachedDirectory, directoryExpiresAt: cached?.expiresAt,
      ...(initialCandidates.size > 0 ? { initialCandidates, deferRelay: true } : {}),
      ...(official ? { peerRule: membership.rule() } : {}),
      onDirectory: devices => {
        receivedLiveDirectory = true;
        void writeMobileAgentNetDirectory(identity, devices).catch(() => undefined);
        updateMobileAgentNetNotificationTrust(identity, devices, guard);
        if (official) {
          openingDirectory = devices.map(view => ({ deviceId: view.certificate.deviceId, online: view.online }));
          if (current?.guard === guard) membership.noteDirectory(openingDirectory);
        }
        if (current?.guard === guard) {
          current.liveDirectory = true;
          notifyMediaWaiters();
          for (const listener of directoryListeners) listener();
        }
      },
      onPathChanged: (deviceId, path) => {
        if (attempt !== openAttempt) return;
        const target = current?.guard === guard ? peerConnectedAt : connectedDuringOpen;
        if (path) target.set(deviceId, performance.now()); else target.delete(deviceId);
      },
      onDirectAddress: (deviceId, address) => {
        if (attempt !== openAttempt) return;
        rememberDirectAddress(deviceId, address, lastKnownLocalIp);
      },
      onIdentityRefused: reason => {
        if (!scopeCurrent()) return false;
        if (official && reason === 'AGENT_NET_CLOSED_4410') turnOffMobileAgentNetAfterRemoval();
        return noteMobileIdentityRefused(reason);
      },
      onRelayConnected: (connectAttempt) => {
        if (attempt !== openAttempt) return;
        const route = current?.socket.relayRoute?.();
        mobileDebugLog('info', 'device-link', 'agent-net relay connected', {
          attempt: connectAttempt,
          via: route?.via ?? null,
        });
      },
      onRelayConnectFailed: (reason, connectAttempt, retryMs) => {
        if (attempt !== openAttempt) return;
        if (connectAttempt === 1 || connectAttempt === 3 || connectAttempt % 10 === 0) {
          mobileDebugLog('warn', 'device-link', 'agent-net relay connect failed', {
            reason,
            attempt: connectAttempt,
            retryMs,
          });
        }
      },
      onRelayClosed: (code, _serverReason, localReason) => {
        if (attempt !== openAttempt) return;
        const route = current?.socket.relayRoute?.();
        mobileDebugLog('info', 'device-link', 'agent-net relay closed', {
          code,
          localReason: localReason ?? null,
          via: route?.via ?? null,
          udpSuspension: route?.udpSuspension?.reason ?? null,
        });
      },
      onRelayReplaced: () => {
        if (attempt !== openAttempt) return;
        mobileDebugLog('warn', 'device-link', 'agent-net relay replaced');
      },
      bindings: {
        verifyCertificate: verifyMobileAgentNetCertificate,
        verifyDelegation: verifyMobileAgentNetDelegation,
        notify: (recipient, payload, signal) => sendMobileAgentNetNotification(identity, recipient, payload, signal, guard),
        createTransport: async transportOptions => {
          guard();
          const base = identity.api.base;
          const cachedRelay = base && preferences.enabled ? relayInfo.get(base) : undefined;
          const privateNetwork = preferences.enabled && identity.api.certificate.networkId.startsWith('private:');
          if (!rtc && official && base && !privateNetwork && !cachedRelay?.selfHosted) {
            const { createMobileAgentNetWebRtc } = await import('./agentNetWebRtc');
            guard();
            rtc ??= createMobileAgentNetWebRtc(options.getAccessToken, guard, async () => !(await readRelayInfo(base)).selfHosted);
            mobileWebRtc = rtc;
          }
          const knownServer = cachedRelay && Date.now() < cachedRelay.nextReadAt && cachedRelay.server ? cachedRelay.server : undefined;
          const peerOfficialBase = official && base && preferences.enabled ? getOfficialAgentNetPeerBase(base) : null;
          const cachedPeer = peerOfficialBase ? relayInfo.get(peerOfficialBase) : undefined;
          const knownPeerServer = cachedPeer && Date.now() < cachedPeer.nextReadAt && cachedPeer.server ? cachedPeer.server : undefined;
          const initialStun = [...new Set([knownServer, knownPeerServer].filter((s): s is string => !!s))];
          const onLog = (level: 'info' | 'warn', message: string) => {
            mobileDebugLog(level, 'device-link', message);
          };
          const resolveUdpServer = MobileAgentNetEngine.supportsResolveHost?.()
            ? (server: string) => resolveUdpServerPortable(server, {
              systemLookup: (host) => MobileAgentNetEngine.resolveHost(host),
            })
            : undefined;
          const transport = await NativeTransport.create(
            engine,
            {
              ...transportOptions,
              ...(rtc ? { webrtcRuntime: rtc, webrtcRole: 'initiator' } : {}),
              onLog,
              ...(resolveUdpServer ? { resolveUdpServer } : {}),
              ...(knownServer ? { relayUdpServer: knownServer } : {}),
              ...(initialStun.length ? { stunServers: initialStun } : {}),
            },
            readAddresses,
            preferences.enabled,
          );
          const udp = preferences.enabled && (transport.supports('stun') || transport.supports('relay-udp-v2'));
          let latestPrimary: string | undefined = knownServer;
          let latestPeer: string | undefined = knownPeerServer;
          if (base && (udp || privateNetwork)) {
            // The existing WebSocket/direct connection can start while the optional lookup runs.
            void readRelayInfo(base).then(info => {
              guard();
              if (info.selfHosted) rtc?.dispose();
              if (privateNetwork) setMobileAgentNetPrivateSharingSupport(base, identity.api.rootPublicKey, info.privateSharing);
              if (udp && info.server && info.server !== latestPrimary) {
                latestPrimary = info.server;
                return latestPeer && latestPeer !== info.server
                  ? transport.configureUdpServer(info.server, [latestPeer])
                  : transport.configureUdpServer(info.server);
              }
            }).catch(() => undefined);
          }
          if (udp && peerOfficialBase && transport.supports('stun')) {
            void readRelayInfo(peerOfficialBase).then(info => {
              guard();
              if (info.server && info.server !== latestPeer) {
                latestPeer = info.server;
                const merged = [...new Set([latestPrimary, latestPeer].filter((s): s is string => !!s))];
                if (merged.length) return transport.configureStunServers?.(merged);
              }
            }).catch(() => undefined);
          }
          return transport;
        },
        createDiscovery: discovery => mobileAgentNetDiscovery(discovery, identity.signer, guard,
          () => currentMobileAgentNetIdentity()?.signer ?? identity.signer),
      },
    });
    try { guard(); } catch (error) { socket.close(); throw error; }
    if (official && membership.lists(options.deviceId) === false) {
      socket.close(4410);
      if (mobileAgentNetRequiresEncryption()) {
        noteMobileIdentityRefused('NOT_ON_ACCOUNT_DEVICE_LIST');
        throw new DeviceLinkRegistrationRemovedError();
      }
      turnOffMobileAgentNetAfterRemoval();
      if (noteMobileIdentityRefused('NOT_ON_ACCOUNT_DEVICE_LIST')) throw new Error('AGENT_NET_IDENTITY_REFUSED');
      throw new DeviceLinkRegistrationRemovedError();
    }
    const previous = current; current = { socket, guard, liveDirectory: receivedLiveDirectory };
    previous?.socket.close();
    for (const [id, at] of connectedDuringOpen) peerConnectedAt.set(id, at);
    if (official) {
      socket.restrictPeers(membership.rule());
      membership.noteDirectory(openingDirectory);
    }
    if (preferences.enabled && sessionConfig) socket.useSessions(sessionConfig);
    if (receivedLiveDirectory) for (const listener of directoryListeners) listener();
    if (socket.whenInitialRelaySettled) trackMediaDirectory(socket.whenInitialRelaySettled());
    let renewal: ReturnType<typeof setTimeout> | undefined, renewing = false;
    const schedule = (retry = false) => {
      if (renewal) clearTimeout(renewal);
      if (getActiveSelfHostedRelay()) return;
      renewal = setTimeout(() => { void renew(); }, retry ? 60_000
        : Math.min(6 * 60 * 60_000, Math.max(60_000, identity.api.certificate.expiresAt - Date.now() - 24 * 60 * 60_000)));
    };
    const renew = async () => {
      if (renewing || current?.socket !== socket || getActiveSelfHostedRelay()) return;
      renewing = true;
      try {
        guard();
        const next = await ensureMobileAgentNetIdentity(options); guard();
        if (current?.socket !== socket) return;
        if (next !== identity) { await socket.replaceClient(next.api); identity = next; }
        schedule();
      } catch { if (current?.socket === socket) schedule(true); }
      finally { renewing = false; }
    };
    const foreground = subscribeAppForegroundState(state => { if (state === 'active') {
      void renew();
      if (current?.socket === socket && scopeCurrent()) trackMediaDirectory(socket.refreshDirectory());
    } });
    schedule();
    socket.once('close', () => {
      rtc?.dispose();
      if (mobileWebRtc === rtc) mobileWebRtc = undefined;
      if (renewal) clearTimeout(renewal); foreground.remove();
      if (current?.socket === socket) {
        current = null; peerConnectedAt.clear();
        if (attempt === openAttempt) { pendingMediaDirectory.clear(); notifyMediaWaiters(); }
      }
    });
    if ((!mobileAgentNetRequiresEncryption() || official) && typeof identity.api.directory === 'function') {
      // On React Native / server.ts `!active(principal)` (`socket.destroy()`), a revoked identity fails the WS upgrade as a
      // generic socket error and `cachedDirectory` keeps `openWithBindings` alive, hiding Device Link's 4410 removal state or
      // stranding a re-signed-in phone. Confirm once via `/directory` only when the initial WS relay attempt failed without an
      // explicit 401/403 status (explicit 401/403/4410 refusals are already converted to 1006 by `onIdentityRefused` above).
      void (socket.whenInitialRelaySettled?.() ?? Promise.resolve()).then(async () => {
        if (!scopeCurrent() || current?.socket !== socket || mobileAgentNetIdentityRefused() || socket.relayConnected?.() !== false) return;
        try { await identity.api.directory!(); }
        catch (error) {
          if (!scopeCurrent() || current?.socket !== socket || !isMobileIdentityRefusal(error)) return;
          if (official && isRevocation(error)) turnOffMobileAgentNetAfterRemoval();
          if (noteMobileIdentityRefused(refusalReason(error))) socket.close(1006);
          else if (official && isRevocation(error)) socket.close(4410);
        }
      });
    }
    return socket;
  } catch (error) {
    rtc?.dispose();
    if (mobileWebRtc === rtc) mobileWebRtc = undefined;
    await engine.destroy();
    if (scopeCurrent() && isMobileIdentityRefusal(error)) noteMobileIdentityRefused(refusalReason(error));
    throw error;
  }
}
