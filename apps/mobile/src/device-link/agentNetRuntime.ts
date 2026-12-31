import { observeRelayEvent } from '../debug/androidCrashWork';
import * as Network from 'expo-network';
import { notifyPeerDeliveryRecovery } from './peerDeliveryRecovery';
import { isFocusedRecoveryDevice, subscribeRecoveryFocus } from './foregroundRecovery';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import {
  AgentNetMembership, AgentNetSocket, NativeTransport, isIpv4Literal, isUsableIpv6Candidate,
  resolveUdpServerCandidatesPortable, resolveUdpServerPortable,
  type AgentNetRtcRetryMemory, type SessionConfig, type SessionHandle,
} from '@cindy/agent-net/portable';
import { agentNetStunServer, extractDateHeader, syncAgentNetClockOffset } from '@cindy/agent-net-protocol';
import { getOfficialAgentNetPeerBase } from '@cindy/maker-shared/client-endpoints';
import { resetPlaybackRates } from './peerVideoQuality';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getOfficialAgentNetApiBaseUrl } from '@/config/env';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, isAgentNetOnlyRoute, subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';
import { MobileAgentNetEngine } from './agentNetNative';
import type { createMobileAgentNetWebRtc } from './agentNetWebRtc';
import { ensureMobileAgentNetIdentity, clearMobileAgentNetIdentity, currentMobileAgentNetIdentity, hasStoredMobileOfficialAgentNetIdentity,
  type MobileAgentNetEnrollmentOptions } from './agentNetIdentity';
import { resetMobileAgentNetMediaRoutes } from './agentNetMediaRouteStore';
import { getMobileAgentNetPreferences, mobileAgentNetRequiresEncryption, setMobileAgentNetPreferences, subscribeMobileAgentNetPreferences, waitForMobileAgentNetPreferences } from './agentNetPreferences';
import { clearMobileAgentNetNotifications, clearMobileAgentNetNotificationDelivery, refreshMobileAgentNetNotificationPreferences,
  mobileAgentNetNotificationScope, mutateMobileAgentNetNotificationRegistration, updateMobileAgentNetNotificationTrust,
  sendMobileAgentNetNotification } from './agentNetNotifications';
import { installMobileAgentNetPush } from './agentNetPushRegistry';
import { installMobileAgentNetMedia, type MobileMediaPreparation } from './agentNetMediaRegistry';
import { mobileAgentNetDiscovery } from './agentNetLan';
import { verifyMobileAgentNetCertificate, verifyMobileAgentNetDelegation } from './agentNetProtocol';
import { readMobileAgentNetDirectory, writeMobileAgentNetDirectory } from './agentNetDirectoryCache';
import { AGENT_NET_MEDIA_DIRECTORY_WAIT_MS } from './networkWaitBudgets';
import { readOfficialDeviceIds } from './officialDeviceList';
import { verifyMobileAgentNetModeProof } from './agentNetMode';
import { clearMobileAgentNetRefusal, mobileAgentNetIdentityRefused, recordMobileAgentNetRefusal } from './agentNetRefusal';
import { connectMobileAgentNetSharingSession, mobileAgentNetSharingMediaTarget, mobileAgentNetSharingReachable,
  mobileAgentNetSharingSession, setMobileAgentNetPrivateSharingSupport, useMobileAgentNetSharingSessions } from './agentNetSharing';
import { DeviceLinkRegistrationRemovedError, isScopedPeer, shortDeviceRef } from '@cindy/device-link';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

let current: { socket: AgentNetSocket; guard(): void; liveDirectory: boolean } | null = null;
let mobileWebRtc: ReturnType<typeof createMobileAgentNetWebRtc>;
let webRtcRetries: AgentNetRtcRetryMemory = new Map();
let openAttempt = 0;
const pendingMediaDirectory = new Set<Promise<unknown>>();
const mediaWaiters = new Set<() => void>();
const directoryListeners = new Set<() => void>();
export function subscribeMobileAgentNetDirectory(listener: () => void): () => void {
  directoryListeners.add(listener);
  return () => { directoryListeners.delete(listener); };
}
const reachabilityListeners = new Set<() => void>();
export function subscribeMobileAgentNetReachability(listener: () => void): () => void {
  reachabilityListeners.add(listener);
  return () => { reachabilityListeners.delete(listener); };
}
const failedDialListeners = new Set<(peer: string) => void>();
export function subscribeMobileAgentNetFailedDial(listener: (peer: string) => void): () => void {
  failedDialListeners.add(listener);
  return () => { failedDialListeners.delete(listener); };
}
function notifyReachability(): void { for (const listener of reachabilityListeners) listener(); }
let relayRetryingAttempt: number | null = null;
function noteRelayRetrying(attempt: number, retrying: boolean): void {
  if ((relayRetryingAttempt === attempt) === retrying) return;
  relayRetryingAttempt = retrying ? attempt : null;
  notifyReachability();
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
export { mobileAgentNetIdentityRefused };
export function clearMobileAgentNetIdentityRefusal(): void {
  clearMobileAgentNetRefusal();
  membership.reset();
}
function isMobileIdentityRefusal(error: unknown, requireExplicitReason = false): boolean {
  const message = error instanceof Error ? error.message : '';
  const status = (error as { status?: unknown } | null)?.status;
  const code = (error as { code?: unknown } | null)?.code;
  return (!requireExplicitReason && (/^AGENT_NET_UPGRADE_(401|403)$/.test(message) || status === 401 || status === 403))
    || code === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'
    || code === 'DEVICE_REVOKED';
}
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
function turnOffMobileAgentNetAfterRemoval(): boolean {
  const preferences = getMobileAgentNetPreferences();
  if (getActiveSelfHostedRelay() || !preferences.ready || !preferences.enabled || mobileAgentNetRequiresEncryption()) return false;
  void setMobileAgentNetPreferences({ enabled: false, removed: true }).catch(() => undefined);
  return true;
}
const isRevocation = (error: unknown) => (error as { code?: unknown } | null)?.code === 'DEVICE_REVOKED';

let sessionConfig: SessionConfig | null = null;
const peerConnectedAt = new Map<string, number>();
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
export function useMobileAgentNetSessions(config: SessionConfig | null): void {
  sessionConfig = config;
  if (config) live()?.useSessions(config);
  useMobileAgentNetSharingSessions(config);
}
export function mobileAgentNetSession(peer: string): SessionHandle | null {
  if (isScopedPeer(peer)) return mobileAgentNetSharingSession(peer);
  return live()?.session(peer) ?? null;
}
export function connectMobileAgentNetSessionPeer(peer: string): Promise<boolean> {
  if (isScopedPeer(peer)) return connectMobileAgentNetSharingSession(peer);
  const socket = live();
  if (!socket) return Promise.resolve(false);
  return socket.connectSession(peer).then(connected => connected || socket.pathTo(peer) !== null);
}
export function mobileAgentNetPeerState(peer: string): 'online' | 'offline' | null {
  if (isScopedPeer(peer)) return mobileAgentNetSharingReachable(peer) ? 'online' : null;
  const socket = live();
  if (!socket || !isMobileAgentNetActive() || !socket.knowsPeer(peer)) return null;
  return socket.canConnectSession(peer) ? 'online' : 'offline';
}
export function isMobileAgentNetPeerSlow(peer: string): boolean {
  if (isScopedPeer(peer) || !isMobileAgentNetActive()) return false;
  const socket = live();
  if (!socket || !socket.knowsPeer(peer) || socket.pathTo(peer) !== null) return false;
  if (socket.isRetryingPeer(peer)) return true;
  return relayRetryingAttempt === openAttempt && !socket.relayConnected()
    && (isMobileAgentNetDirectoryPending() || socket.supports(peer));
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
  if (!isScopedPeer(peer)) live()?.relayStalled(peer);
}
export function mobileAgentNetDirectStalled(peer: string): void {
  if (!isScopedPeer(peer)) live()?.directStalled(peer);
}
export function mobileAgentNetPeerConnectedAt(peer: string): number | null { return peerConnectedAt.get(peer) ?? null; }
export function notifyMobileAgentNetNetworkChanged(options?: { routeChanged?: boolean }): void {
  if (options?.routeChanged) {
    resetPlaybackRates();
    webRtcRetries.clear();
    mobileWebRtc?.suspend();
    rememberedDirect.clear();
    lastKnownLocalIp = null;
  }
  resetMobileAgentNetMediaRoutes();
  currentMobileAgentNetIdentity()?.api.resetMediaRoutes();
  const socket = live();
  if (options?.routeChanged) socket?.replaceRelayConnection();
  else socket?.networkChanged({ resetWebRtcBackoff: false });
}
export function resetMobileAgentNetAfterSuspend(): void {
  mobileWebRtc?.suspend();
  rememberedDirect.clear();
  lastKnownLocalIp = null;
  peerConnectedAt.clear();
  resetMobileAgentNetMediaRoutes();
  currentMobileAgentNetIdentity()?.api.resetMediaRoutes();
  live()?.resetSessionsAfterSuspend();
}

let deviceListReader: (() => Promise<readonly string[] | null>) | null = null;
const membership = new AgentNetMembership({
  readDeviceLinkDeviceIds: () => deviceListReader?.() ?? Promise.resolve(null),
  apply: rule => {
    if (getActiveSelfHostedRelay()) return;
    const socket = live();
    socket?.restrictPeers(rule);
    const self = currentMobileAgentNetIdentity()?.api.identity.deviceId;
    if (socket && self && rule.allowed && !rule.allowed.includes(self)) {
      if (mobileAgentNetRequiresEncryption()) socket.close(4410);
      else turnOffMobileAgentNetAfterRemoval();
    }
  },
  active: () => !!live() && !getActiveSelfHostedRelay(),
});
export function noteMobileAgentNetDeviceList(deviceIds: readonly string[], startedAt: number): void {
  if (!getActiveSelfHostedRelay() && getMobileAgentNetPreferences().enabled && isMobileAgentNetActive()) {
    membership.noteDeviceList(deviceIds, startedAt);
  }
}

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
      const response = await fetch(base + '/api/agent-net/info', { redirect: 'error', signal: abort.signal });
      if (!response.redirected) syncAgentNetClockOffset(base, extractDateHeader(response.headers));
      if (response.ok) {
        const info = await response.json();
        entry.selfHosted = info?.mode === 'self-hosted';
        entry.server = agentNetStunServer(base, info);
        entry.privateSharing = Array.isArray(info?.features) && info.features.includes('private-sharing-v1');
        interval = RELAY_INFO_TTL_MS;
      }
    } catch { }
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
        timer = setTimeout(resolve, AGENT_NET_MEDIA_DIRECTORY_WAIT_MS);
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
  resetPlaybackRates();
  openAttempt++;
  mobileWebRtc?.dispose();
  mobileWebRtc = undefined;
  pendingMediaDirectory.clear();
  clearMobileAgentNetRefusal();
  const previous = current; current = null;
  previous?.socket.close();
  webRtcRetries = new Map();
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
    } catch { }
    if (found.length === 0) {
      try {
        const address = await Network.getIpAddressAsync();
        if (address) found = sanitizeCandidateIps([address]);
      } catch { }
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
    deviceListReader = () => readOfficialDeviceIds(options.getAccessToken, guard);
    if (!membership.hasDeviceList()) {
      membershipReady = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([membership.prime(), new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); })]);
        } finally { clearTimeout(timer); }
      })();
    }
  }
  const initialIpsPromise = preferences.enabled ? addresses() : Promise.resolve<string[]>([]);
  if (official && !mobileAgentNetRequiresEncryption() && !(await hasStoredMobileOfficialAgentNetIdentity())) {
    guard();
    await membership.refresh();
    guard();
    if (membership.lists(options.deviceId) === false) throw new Error('AGENT_NET_DEVICE_REGISTRATION_PENDING');
  }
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
  type DeliveryPath = 'direct' | 'relay' | null;
  let deliveryPaths = new Map<string, DeliveryPath>();
  let relayReconnected = false;
  const updateDeliveryPath = (peer: string, path: DeliveryPath, wake: boolean) => {
    if (!deliveryPaths.has(peer) || current?.guard !== guard) return;
    const socket = live();
    if (!socket) return;
    if (path === 'relay' && !socket.relayConnected()) path = null;
    const previous = deliveryPaths.get(peer);
    if (previous === path) return;
    deliveryPaths.set(peer, path);
    if (wake && path) notifyPeerDeliveryRecovery(peer);
  };
  let rtc: ReturnType<typeof createMobileAgentNetWebRtc>;
  try {
    const socket = await AgentNetSocket.openWithBindings({
      client: identity.api, assertCurrent: guard, userId: owner.accountId, verifyUpgradeRefusal: official,
      cachedDirectory, directoryExpiresAt: cached?.expiresAt,
      ...(initialCandidates.size > 0 ? { initialCandidates, deferRelay: true } : {}),
      ...(official ? { peerRule: membership.rule() } : {}),
      onDirectory: devices => {
        if (!scopeCurrent()) return;
        const wasLive = receivedLiveDirectory;
        receivedLiveDirectory = true;
        const nextPaths = new Map<string, DeliveryPath>();
        for (const { certificate, online, remoteControlEnabled } of devices) {
          const peer = certificate.deviceId;
          if (!online || !remoteControlEnabled || peer === options.deviceId || isScopedPeer(peer)) continue;
          const path = deliveryPaths.get(peer) ?? null;
          nextPaths.set(peer, relayReconnected && path === 'relay' ? null : path);
        }
        deliveryPaths = nextPaths;
        relayReconnected = false;
        void writeMobileAgentNetDirectory(identity, devices).catch(() => undefined);
        updateMobileAgentNetNotificationTrust(identity, devices, guard);
        if (official) {
          openingDirectory = devices.map(view => ({ deviceId: view.certificate.deviceId, online: view.online }));
          if (current?.guard === guard) membership.noteDirectory(openingDirectory);
        }
        if (current?.guard === guard) {
          current.liveDirectory = true;
          for (const peer of deliveryPaths.keys()) updateDeliveryPath(peer, current.socket.pathTo(peer), wasLive);
          notifyMediaWaiters();
          for (const listener of directoryListeners) listener();
        }
      },
      onPathChanged: (deviceId, path) => {
        if (attempt !== openAttempt) return;
        const target = current?.guard === guard ? peerConnectedAt : connectedDuringOpen;
        if (path) target.set(deviceId, performance.now()); else target.delete(deviceId);
        updateDeliveryPath(deviceId, relayReconnected && path === 'relay' ? null : path, true);
        notifyReachability();
      },
      shouldProbeControllerOpen: deviceId => scopeCurrent() && getEffectiveAppState() === 'active'
        && !isScopedPeer(deviceId) && isFocusedRecoveryDevice(deviceId),
      onControllerProbe: (outcome, elapsedMs) => {
        if (scopeCurrent()) mobileDebugLog('info', 'device-link', 'agent-net controller probe', { outcome, elapsedMs });
      },
      onPeerDialSlow: () => { if (attempt === openAttempt) notifyReachability(); },
      onPeerDial: (deviceId, report) => {
        if (attempt !== openAttempt) return;
        mobileDebugLog(report.outcome === 'failed' ? 'warn' : 'info', 'device-link', 'agent-net dial', {
          peer: shortDeviceRef(deviceId),
          outcome: report.outcome,
          attempt: report.attempt,
          reason: report.reason,
          waitedMs: report.elapsedMs,
          limitMs: report.timeoutMs,
          limitBasis: report.timeoutBasis,
          rttMs: report.rttMs,
          route: report.route,
          lanTried: report.lanTried,
          listedOnline: report.listedOnline,
          relayConnected: report.relayConnected,
        });
        if (report.outcome === 'failed' && report.listedOnline) for (const listener of failedDialListeners) listener(deviceId);
        notifyReachability();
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
        if (receivedLiveDirectory) observeRelayEvent('reconnected');
        relayReconnected = receivedLiveDirectory;
        noteRelayRetrying(attempt, false);
        const route = current?.socket.relayRoute?.();
        mobileDebugLog('info', 'device-link', 'agent-net relay connected', {
          attempt: connectAttempt,
          via: route?.via ?? null,
        });
      },
      onRelayConnectFailed: (reason, connectAttempt, retryMs) => {
        if (attempt !== openAttempt) return;
        if (retryMs > 0) observeRelayEvent('retry');
        noteRelayRetrying(attempt, true);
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
        relayReconnected = true;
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
          const resolveUdpServerCandidates = MobileAgentNetEngine.supportsResolveHost?.()
            ? (server: string) => resolveUdpServerCandidatesPortable(server, {
              systemLookup: (host) => MobileAgentNetEngine.resolveHost(host),
            })
            : undefined;
          const transport = await NativeTransport.create(
            engine,
            {
              ...transportOptions,
              ...(rtc ? { webrtcRuntime: rtc, webrtcRole: 'initiator', webrtcRetryMemory: webRtcRetries } : {}),
              onLog,
              ...(resolveUdpServer ? { resolveUdpServer } : {}),
              ...(resolveUdpServerCandidates ? { resolveUdpServerCandidates } : {}),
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
    if (receivedLiveDirectory) {
      for (const peer of deliveryPaths.keys()) updateDeliveryPath(peer, socket.pathTo(peer), false);
      for (const listener of directoryListeners) listener();
    }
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
    const releaseFocus = subscribeRecoveryFocus(deviceId => {
      if (current?.socket === socket && scopeCurrent()) socket.checkControllerOpen?.(deviceId);
    });
    const foreground = subscribeAppForegroundState(state => { if (state === 'active') {
      void renew();
      if (current?.socket === socket && scopeCurrent()) trackMediaDirectory(socket.refreshDirectory());
    } });
    schedule();
    socket.once('close', () => {
      rtc?.dispose();
      if (mobileWebRtc === rtc) mobileWebRtc = undefined;
      if (renewal) clearTimeout(renewal); foreground.remove(); releaseFocus();
      if (current?.socket === socket) {
        current = null; peerConnectedAt.clear();
        if (attempt === openAttempt) { pendingMediaDirectory.clear(); notifyMediaWaiters(); }
      }
    });
    if ((!mobileAgentNetRequiresEncryption() || official) && typeof identity.api.directory === 'function') {
      void (socket.whenInitialRelaySettled?.() ?? Promise.resolve()).then(async () => {
        if (!scopeCurrent() || current?.socket !== socket || mobileAgentNetIdentityRefused() || socket.relayConnected?.() !== false) return;
        try { await identity.api.directory!(); }
        catch (error) {
          if (!scopeCurrent() || current?.socket !== socket || !isMobileIdentityRefusal(error, official)) return;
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
    if (official && scopeCurrent() && isRevocation(error) && mobileAgentNetRequiresEncryption()) {
      throw new DeviceLinkRegistrationRemovedError();
    }
    if (scopeCurrent() && isMobileIdentityRefusal(error)) noteMobileIdentityRefused(refusalReason(error));
    throw error;
  }
}
