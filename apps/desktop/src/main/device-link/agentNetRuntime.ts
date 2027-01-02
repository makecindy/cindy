import fs from 'node:fs';
import { scheduleUnrefTimeout } from '../utils/scheduleDeadline';
import path from 'node:path';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { app } from 'electron';
import { currentLinkTraffic } from './linkTraffic.desktop.js';
import { openLinkWebSocket } from './linkWebSocket.desktop.js';
import { AgentNetWorkerSocket, type AgentNetAppSocket, type AgentNetSocketOptions, type PathPreference, type RelayRoute, type SessionConfig, type SessionHandle } from '@cindy/agent-net';
import { DeviceLinkRegistrationRemovedError, isScopedPeer, normalizeAgentNetReportedName } from '@cindy/device-link';
import { approveJoin, identityFromSeed, issueCertificate, publicBytes, signTenantJoinRequest, verifyCertificate, type Bootstrap, type Identity, type JoinRequest, type DeviceCertificate, type TenantJoinRequest } from '@cindy/agent-net-relay';
import { AgentNetClient, createDelegationApprover, createDeviceSigner, createTransportModeProof, exportDeviceSigningKey, type DeviceSigningSource } from '@cindy/agent-net-relay/client';
import { CERT_LIFETIME_MS, agentNetStunServer, extractDateHeader, type DeviceView } from '@cindy/agent-net-protocol';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { activeSelfHostedRelay, isAgentNetOnlyRelay } from './selfHostedRelayRouting.js';
import { desktopAgentNetRtcRuntime } from './directLink.js';
import { readRelaySecrets, writeRelaySecrets, relayDataPath, readRelayConfig } from './selfHostedRelayConfig.js';
import * as authManager from '../authManager.js';
import { currentOfficialAgentNetClient, ensureOfficialAgentNetClient, officialAgentNetBase, officialAgentNetSlot, forgetOfficialDeviceSigningKey, officialDeviceSigningSource, officialAgentNetStatementIdentity, outgoingOfficialAgentNetClient } from './agentNetOfficial.js';
import { AgentNetDialFailures, type AgentNetDialEvidence } from './agentNetDialEvidence.js';
import { agentNetMediaPeerUnavailable, type MediaSlotFailure } from './agentNetMediaFailure.js';
import { desktopAgentNetMediaRoute, resetDesktopAgentNetMediaRoutes } from './agentNetMediaRouteStore.js';
import { evaluateTransportStatement, type TransportStatementRejectReason } from './agentNetTransportStatement.js';
import { deviceName } from './deviceName.js';
import { authorizeAgentNetSharingRequest, prepareAgentNetSharingPrimary } from './agentNetSharingPolicy.js';
import { createAgentNetSharingDiagnostics } from './agentNetSharingDiagnostics.js';
import { createLogger } from '../logger';
import { AgentNetMembership } from '@cindy/agent-net';
import { isMobilePlatform } from './controllerPlatform.js';
import { readAgentNetDirectoryCache, writeAgentNetDirectoryCache } from './agentNetDirectoryCache.js';
import {
  AGENT_NET_UDP_PORT_ENV,
  getCachedPeerOfficialStunServer,
  getOfficialAgentNetPeerBase,
  mergeStunServers,
  parseAgentNetUdpPort,
  readPeerOfficialStunServer,
} from './agentNetStunDiscovery.js';

const agentNetLog = createLogger('agent-net');
let current: AgentNetWorkerSocket | null = null;
let currentSocketScope: string | null = null;
let previousSocket: AgentNetAppSocket | null = null;
let sessionConfig: SessionConfig | null = null;
const privateSharingRoots = new Map<string, string>();
export function supportsPrivateAgentNetSharing(base: string, root: string): boolean { return privateSharingRoots.get(base) === root; }
const linkedShareRoots = new Map<string, string>();
export function supportsLinkedProviderShares(base: string, root: string): boolean { return linkedShareRoots.get(base) === root; }
const lastUdpServer = new Map<string, string>();
const lastRelayMode = new Map<string, unknown>();
const SCOPED_NO_UDP_CACHE_TTL_MS = 60_000;
const lastNoUdpInfoAt = new Map<string, number>();
const scopedInfoInFlight = new Map<string, Promise<void>>();
export interface DeviceLinkListedDevice { deviceId: string; platform?: string | null }
let deviceLinkDeviceList: (() => Promise<readonly DeviceLinkListedDevice[] | null>) | null = null;
let listedPhones: { scope: string; ids: readonly string[] } | null = null;
function noteListedPhones(scope: string, devices: readonly DeviceLinkListedDevice[]): void {
  listedPhones = { scope, ids: devices.filter((device) => isMobilePlatform(device.platform)).map((device) => device.deviceId) };
}
const membership = new AgentNetMembership({
  readDeviceLinkDeviceIds: async () => {
    const scope = membershipScope;
    if (scope === null || scope !== officialMembershipScope()) return null;
    const devices = await (deviceLinkDeviceList?.() ?? Promise.resolve(null));
    if (!devices || scope !== membershipScope || scope !== officialMembershipScope()) return null;
    noteListedPhones(scope, devices);
    return devices.map((device) => device.deviceId);
  },
  apply: (rule) => {
    if (!current || membershipScope === null || membershipScope !== officialMembershipScope()) return;
    current.restrictPeers?.(rule);
    const self = authManager.getDeviceId();
    if (self && rule.allowed && !rule.allowed.includes(self)) {
      if (agentNetRequiresEncryption()) current.close(4410);
      else noteAgentNetRemoved();
    }
  },
  active: () => current !== null && membershipScope !== null && membershipScope === officialMembershipScope() && isAgentNetActive(),
  log: agentNetLog,
});
let membershipScope: string | null = null;
function officialMembershipScope(): string | null {
  if (activeSelfHostedRelay() || isAppSessionBoundaryPending()) return null;
  const owner = activeOwnerScopeKey();
  return owner ? JSON.stringify([owner, agentNetSelectionKey()]) : null;
}
function currentMembership(): AgentNetMembership | null {
  const scope = officialMembershipScope();
  if (scope !== membershipScope) { membership.reset(); membershipScope = scope; }
  return scope ? membership : null;
}
export function useDeviceLinkDeviceList(read: () => Promise<readonly DeviceLinkListedDevice[] | null>): void { deviceLinkDeviceList = read; }
export function agentNetStartDeviceLinkRead(): number {
  currentMembership();
  return Date.now();
}
export function agentNetNoteDeviceLinkDevices(devices: readonly DeviceLinkListedDevice[], startedAt: number): void {
  const members = currentMembership();
  if (!members || membershipScope === null) return;
  noteListedPhones(membershipScope, devices);
  members.noteDeviceList(devices.map((device) => device.deviceId), startedAt);
}
export function agentNetListedPhones(): readonly string[] {
  const scope = officialMembershipScope();
  return scope !== null && listedPhones?.scope === scope ? listedPhones.ids : [];
}
const relayListeners = new Set<() => void>();
const pathListeners = new Set<() => void>();
const delegationListeners = new Set<(socket: AgentNetAppSocket | null) => void>();
export function onAgentNetPathChange(listener: () => void): () => void {
  pathListeners.add(listener);
  return () => { pathListeners.delete(listener); };
}
function pathChanged(): void {
  for (const listener of [...pathListeners]) {
    try { listener(); } catch (error) { agentNetLog.error('agent-net path listener threw', error); }
  }
}
export function onAgentNetDelegationsChange(listener: (socket: AgentNetAppSocket | null) => void): () => void {
  delegationListeners.add(listener);
  return () => { delegationListeners.delete(listener); };
}
function delegationsChanged(socket: AgentNetAppSocket | null): void {
  for (const listener of [...delegationListeners]) {
    try { listener(socket); } catch (error) { agentNetLog.error('agent-net delegation listener threw', error); }
  }
}
export function refreshCurrentAgentNetDirectory(): void { current?.refreshDirectory?.(); }
export function agentNetRelayRoute(): RelayRoute | null { return current?.relayRoute() ?? null; }
export function agentNetRelayConnected(): boolean | null {
  return current?.relayConnected ? current.relayConnected() : null;
}
export function onAgentNetRelayChange(listener: () => void): () => void {
  relayListeners.add(listener);
  return () => { relayListeners.delete(listener); };
}
function relayChanged(): void {
  for (const listener of [...relayListeners]) {
    try { listener(); } catch (error) { agentNetLog.error('agent-net relay listener threw', error); }
  }
}
export function agentNetNetworkChanged(): void {
  resetDesktopAgentNetMediaRoutes();
  current?.networkChanged?.();
  for (const socket of scopedSockets) socket.networkChanged?.();
}
export function refreshAgentNetLocalCandidates(): void {
  current?.refreshLocalCandidates?.();
  for (const socket of scopedSockets) socket.refreshLocalCandidates?.();
}
export function agentNetRelayStalled(peer: string): void { sessionSocket(peer)?.relayStalled?.(peer); }
export function agentNetDirectStalled(peer: string): void { sessionSocket(peer)?.directStalled?.(peer); }
export function agentNetNoteDeviceRemoved(deviceId: string): void { currentMembership()?.noteRemoved(deviceId); }
export function agentNetDeviceAccepted(deviceId: string): boolean {
  const rule = currentMembership()?.rule();
  return !rule || (!rule.refused.includes(deviceId) && (rule.allowed === null || rule.allowed.includes(deviceId)));
}
const scopedSockets = new Set<AgentNetAppSocket>();
const MAX_HOST_SHARING_DIAGNOSTICS = 512;
function sharingDelegationApprover(api: AgentNetClient, assertCurrent: () => void) {
  const diagnostics = new Map<string, ReturnType<typeof createAgentNetSharingDiagnostics>>();
  const diagnosticFor = (request: { kind: 'provider-share' | 'shared-task' | 'device-share'; resourceId: string }) => {
    const key = `${request.kind}:${request.resourceId}`;
    let emit = diagnostics.get(key);
    if (emit) {
      diagnostics.delete(key);
      diagnostics.set(key, emit);
      return emit;
    }
    emit = createAgentNetSharingDiagnostics({ ...request, role: 'host' });
    while (diagnostics.size >= MAX_HOST_SHARING_DIAGNOSTICS) {
      const oldest = diagnostics.keys().next().value;
      if (oldest === undefined) break;
      diagnostics.delete(oldest);
    }
    diagnostics.set(key, emit);
    return emit;
  };
  return createDelegationApprover(api, assertCurrent, async request => {
    const diagnostic = diagnosticFor(request);
    const context = { requestId: request.id, requestExpiresAt: request.expiresAt, memberVersion: request.scope.memberVersion };
    const startedAt = Date.now();
    diagnostic({ ...context, stage: 'authorize', outcome: 'started' });
    try {
      const allowed = await authorizeAgentNetSharingRequest(request);
      diagnostic({ ...context, stage: 'authorize', outcome: allowed ? 'ok' : 'denied', startedAt });
      return allowed;
    } catch (error) {
      diagnostic({ ...context, stage: 'authorize', outcome: 'failed', error, startedAt }); throw error;
    }
  }, (_code, request, error, phase) => {
    if (phase !== 'issue') return;
    diagnosticFor(request)({ stage: 'issue', outcome: 'failed',
      requestId: request.id, requestExpiresAt: request.expiresAt, memberVersion: request.scope.memberVersion, error });
  }, (request, delegation) => {
    diagnosticFor(request)({ stage: 'issue', outcome: 'ok', grant: delegation,
      requestId: request.id, requestExpiresAt: request.expiresAt, memberVersion: request.scope.memberVersion });
  });
}
let scopedSessionRoute: (peer: string) => AgentNetAppSocket | 'primary' | null = () => null;
export function setAgentNetScopedSessionRoute(route: (peer: string) => AgentNetAppSocket | 'primary' | null): void { scopedSessionRoute = route; }
let pendingScopedSocket: {
  isConnecting(peer: string): boolean;
  wait(peer: string, maxWaitMs: number): Promise<AgentNetAppSocket | null>;
} | null = null;
export function setAgentNetPendingScopedSocket(hooks: {
  isConnecting(peer: string): boolean;
  wait(peer: string, maxWaitMs: number): Promise<AgentNetAppSocket | null>;
} | null): void { pendingScopedSocket = hooks; }
function sessionSocket(peer: string): AgentNetAppSocket | null {
  if (!isScopedPeer(peer)) return current;
  let route: AgentNetAppSocket | 'primary' | null;
  try { route = scopedSessionRoute(peer); } catch { return null; }
  return route === 'primary' ? current : route && scopedSockets.has(route) ? route : null;
}
function sessionConfigFor(socket: AgentNetAppSocket, config: SessionConfig, delegatedOnly: boolean): SessionConfig {
  return { laneFor: config.laneFor, delegatedOnly, handlers: (key) => {
    const handlers = config.handlers(key);
    if (!isScopedPeer(key)) return handlers;
    const owns = () => sessionSocket(key) === socket;
    let owned = owns();
    const gate = <A extends unknown[], R>(handler: ((...args: A) => R) | undefined) => handler && ((...args: A) => {
      if (!owns()) return undefined;
      owned = true;
      return handler(...args);
    });
    return { onOpen: gate(handlers.onOpen), onClose: gate(handlers.onClose), onRequest: gate(handlers.onRequest),
      onPush: gate(handlers.onPush), onPresence: gate(handlers.onPresence),
      onBroken: handlers.onBroken && ((code: string) => { if (owned || owns()) handlers.onBroken!(code); }) };
  } };
}
export function useAgentNetSessions(config: SessionConfig): void {
  sessionConfig = config;
  if (current) current.useSessions?.(sessionConfigFor(current, config, false));
}
export function agentNetSession(peer: string): SessionHandle | null { return sessionSocket(peer)?.session?.(peer) ?? null; }
const peerConnectedAt = new WeakMap<AgentNetAppSocket, Map<string, number>>();
const peerDialFailures = new WeakMap<AgentNetAppSocket, AgentNetDialFailures>();
const notifyCoverage = new WeakMap<AgentNetAppSocket, Set<string>>();
export function agentNetNotifyCoverage(): ReadonlySet<string> | null {
  const covered = current ? notifyCoverage.get(current) ?? null : null;
  if (!covered) return null;
  const accepted = [...covered].filter((id) => agentNetDeviceAccepted(id));
  return accepted.length === covered.size ? covered : new Set(accepted);
}
function sessionDevice(socket: AgentNetAppSocket, peer: string): string | null {
  if (!isScopedPeer(peer)) return peer;
  try { return socket.sessionDevice?.(peer) ?? socket.scopedPeerTarget(peer)?.relayId ?? null; } catch { return null; }
}
export function agentNetPeerConnectedAt(peer: string): number | null {
  const socket = sessionSocket(peer), device = socket ? sessionDevice(socket, peer) : null;
  return socket && device ? peerConnectedAt.get(socket)?.get(device) ?? null : null;
}
export function agentNetPeerRoute(peer: string): { path: 'direct' | 'relay' | null; rttMs: number | null } {
  const socket = sessionSocket(peer);
  return { path: socket?.pathTo(peer) ?? null, rttMs: socket?.peerSnapshot(peer)?.rttMs ?? null };
}
const SCOPED_TARGET_WAIT_MS = 4_000;
const SCOPED_DIRECTORY_REFRESH_DELAY_MS = 400;

function waitScopedPeerTarget(peer: string, socket: AgentNetAppSocket, deadline: number): Promise<boolean> {
  if (sessionSocket(peer) !== socket) return Promise.resolve(false);
  if (socket.scopedPeerTarget(peer)) return Promise.resolve(true);
  const remaining = deadline - performance.now();
  if (remaining <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanups: Array<() => void> = [];
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(refreshTimer);
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { }
      }
      resolve(ok);
    };
    const check = () => {
      if (sessionSocket(peer) !== socket) { finish(false); return; }
      if (socket.scopedPeerTarget(peer)) finish(true);
    };
    cleanups.push(onAgentNetDelegationsChange(check));
    if (typeof socket.on === 'function' && typeof socket.removeListener === 'function') {
      socket.on('delegations', check);
      socket.on('directory', check);
      socket.once('close', check);
      cleanups.push(() => {
        socket.removeListener('delegations', check);
        socket.removeListener('directory', check);
        socket.removeListener('close', check);
      });
    }
    const refreshDelay = Math.min(SCOPED_DIRECTORY_REFRESH_DELAY_MS, remaining);
    if (typeof socket.refreshDirectory === 'function' && refreshDelay < remaining) {
      refreshTimer = setTimeout(() => {
        if (done || sessionSocket(peer) !== socket || socket.scopedPeerTarget(peer)) return;
        try { socket.refreshDirectory?.(); } catch { }
      }, Math.ceil(refreshDelay));
      refreshTimer.unref?.();
    }
    timer = setTimeout(() => finish(sessionSocket(peer) === socket && !!socket.scopedPeerTarget(peer)), Math.ceil(remaining));
    timer.unref?.();
    check();
  });
}

export async function connectAgentNetSessionPeer(peer: string): Promise<boolean> {
  if (!isScopedPeer(peer)) {
    const socket = sessionSocket(peer);
    return socket?.connectSession ? socket.connectSession(peer) : false;
  }
  const deadline = performance.now() + SCOPED_TARGET_WAIT_MS;
  let socket = sessionSocket(peer);
  if (socket && socket === current) return false;
  if (!socket) {
    if (!pendingScopedSocket?.isConnecting(peer)) return false;
    const waited = await pendingScopedSocket.wait(peer, Math.max(0, deadline - performance.now()));
    socket = waited && sessionSocket(peer) === waited ? waited : sessionSocket(peer);
    if (!socket || socket === current) return false;
  }
  if (!socket.connectSession) return false;
  if (!socket.scopedPeerTarget(peer)) {
    const ready = await waitScopedPeerTarget(peer, socket, deadline);
    if (!ready || sessionSocket(peer) !== socket) return false;
  }
  return socket.connectSession(peer);
}
export function agentNetPeerState(peer: string): 'online' | 'offline' | null {
  if (isScopedPeer(peer)) {
    try {
      if (!isAgentNetActive()) return null;
      const socket = sessionSocket(peer);
      if (socket && socket !== current) return 'online';
      return !socket && pendingScopedSocket?.isConnecting(peer) ? 'online' : null;
    } catch { return null; }
  }
  if (!current) return null;
  try {
    if (!isAgentNetActive() || !current.knowsPeer(peer)) return null;
    return current.supports(peer) ? 'online' : 'offline';
  } catch { return null; }
}
let socketAttempt = 0;
let coreModule: Promise<WebAssembly.Module> | null = null;
function rootKey(seed: string) {
  const bytes = Buffer.from(seed, 'base64url');
  if (bytes.length !== 32) throw new Error('INVALID_AGENT_NET_ROOT_KEY');
  return createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), bytes]), format: 'der', type: 'pkcs8' });
}
function initialIdentity(relayId: string, seed: string, deviceId: string): Identity {
  return identityFromSeed(relayId, seed, deviceId);
}
function decodeIdentity(value: NonNullable<ReturnType<typeof readRelaySecrets>>): Identity {
  const stored = value.agentNet;
  if (!stored || stored.version !== 2) throw new Error('INVALID_AGENT_NET_IDENTITY');
  const signingPrivateKey = createPrivateKey(stored.signingPrivateKey), transportPrivateKey = createPrivateKey(stored.transportPrivateKey);
  if (signingPrivateKey.asymmetricKeyType !== 'ed25519' || transportPrivateKey.asymmetricKeyType !== 'x25519') throw new Error('INVALID_AGENT_NET_IDENTITY');
  return { deviceId: stored.certificate.deviceId, signingPrivateKey, transportPrivateKey,
    signingKey: publicBytes(signingPrivateKey), transportKey: publicBytes(transportPrivateKey) };
}
export function memberAgentNetIdentity(relayId: string, seed: string, deviceId: string): Identity {
  const identity = initialIdentity(relayId, seed, deviceId);
  identity.signingPrivateKey = rootKey(seed); identity.signingKey = publicBytes(identity.signingPrivateKey);
  return identity;
}
export function memberAgentNetSecrets(identity: Identity, certificate: DeviceCertificate, rootPublicKey: string) {
  if (!verifyCertificate(rootPublicKey, certificate) || certificate.deviceId !== identity.deviceId
    || certificate.signingKey !== identity.signingKey || certificate.transportKey !== identity.transportKey) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  return { version: 2 as const, signingPrivateKey: String(identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    transportPrivateKey: String(identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })), certificate, rootPublicKey };
}
export function approveAgentNetMember(relayId: string, request: JoinRequest, secret: string): DeviceCertificate {
  const stored = readRelaySecrets(relayId), subject = authManager.getCurrentUserId();
  if (!stored || !subject || request.networkId !== 'private:' + relayId || isAppSessionBoundaryPending()) throw new Error('AGENT_NET_OWNER_NOT_READY');
  return approveJoin(rootKey(stored.seed), request, secret, subject);
}
export function ensureOwnerAgentNetBootstrap(relayId: string, name: string): Bootstrap {
  const secrets = readRelaySecrets(relayId);
  const subject = authManager.getCurrentUserId();
  if (!secrets || !subject || isAppSessionBoundaryPending()) throw new Error('AGENT_NET_OWNER_NOT_READY');
  const root = rootKey(secrets.seed), rootPublicKey = publicBytes(root);
  const identity = secrets.agentNet ? decodeIdentity(secrets) : initialIdentity(relayId, secrets.seed, authManager.getDeviceId());
  const networkId = 'private:' + relayId;
  const old = secrets.agentNet?.certificate;
  if (old && (old.role !== 'owner' || old.networkId !== networkId || old.subject !== subject || old.deviceId !== authManager.getDeviceId()
    || old.signingKey !== identity.signingKey || old.transportKey !== identity.transportKey
    || secrets.agentNet!.rootPublicKey !== rootPublicKey || !verifyCertificate(rootPublicKey, old, old.issuedAt))) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  const certificate = old && old.expiresAt - Date.now() > 24 * 60 * 60 * 1000 ? old
    : issueCertificate(root, { networkId, subject, identity, role: 'owner' });
  if (!old || certificate !== old) writeRelaySecrets(relayId, { ...secrets, agentNet: {
    version: 2, signingPrivateKey: String(identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    transportPrivateKey: String(identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })), certificate, rootPublicKey,
  } });
  return { networkId, name, rootPublicKey, ownerCertificate: certificate };
}
export function createAgentNetTenantRequest(networkUuid: string, seed: string, input: { name: string; accountName: string; inviteCode: string; pairingSecret: string }): TenantJoinRequest {
  const subject = authManager.getCurrentUserId();
  if (!subject || isAppSessionBoundaryPending()) throw new Error('AGENT_NET_OWNER_NOT_READY');
  const root = rootKey(seed), identity = initialIdentity(networkUuid, seed, authManager.getDeviceId());
  const certificate = issueCertificate(root, { networkId: 'private:' + networkUuid, subject, identity, role: 'owner' });
  writeRelaySecrets(networkUuid, { credential: '', seed, agentNet: {
    version: 2, signingPrivateKey: String(identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
    transportPrivateKey: String(identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })), certificate, rootPublicKey: publicBytes(root),
  } });
  const bootstrap = ensureOwnerAgentNetBootstrap(networkUuid, input.name);
  return signTenantJoinRequest({ requestId: randomUUID(), inviteCode: input.inviteCode, bootstrap,
    accountName: input.accountName, deviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy') }, input.pairingSecret);
}
export function isAgentNetActive(): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const relay = activeSelfHostedRelay();
  if (isAgentNetOnlyRelay(relay)) return !!readRelaySecrets(relay!.relayId)?.agentNet;
  return readDeviceLinkSettings().agentNetEnabled === true
    && (relay ? !!readRelaySecrets(relay.relayId)?.agentNet : !!officialAgentNetBase())
    && !agentNetIdentityRefused();
}
let refusedSelection: string | null = null;
let refusedReason: string | null = null;
let unreadableIdentitySelection: string | null = null;
let reenrollmentApprovalSelection: string | null = null;
let untrustedEnrollmentSelection: string | null = null;
const refusalListeners = new Set<() => void>();
const agentNetRefusalScope = () => {
  const relay = activeSelfHostedRelay();
  return JSON.stringify([
    authManager.getCurrentUserId(),
    authManager.getDeviceId(),
    agentNetSelectionKey(),
    relay ? null : officialAgentNetSlot(),
  ]);
};
const agentNetSessionScope = () => JSON.stringify([activeOwnerScopeKey(), agentNetSelectionKey()]);
function notifyRefusalChanged(): void {
  for (const listener of [...refusalListeners]) {
    try { listener(); } catch (error) { agentNetLog.error('agent-net refusal listener threw', error); }
  }
}
export function onAgentNetIdentityRefusedChange(listener: () => void): () => void {
  refusalListeners.add(listener);
  return () => { refusalListeners.delete(listener); };
}
export function agentNetIdentityRefused(): boolean { return refusedSelection !== null && refusedSelection === agentNetRefusalScope(); }
export function agentNetIdentityRefusalReason(): string | null {
  if (agentNetIdentityRefused()) return refusedReason;
  return untrustedEnrollmentSelection === agentNetRefusalScope() ? 'UNTRUSTED_ENROLLMENT' : null;
}
export function agentNetIdentityUnreadable(): boolean {
  return unreadableIdentitySelection !== null && unreadableIdentitySelection === agentNetRefusalScope();
}
export function agentNetReenrollmentApprovalRequired(): boolean {
  return reenrollmentApprovalSelection !== null && reenrollmentApprovalSelection === agentNetRefusalScope();
}
export function isAgentNetIdentityUnreadable(error: unknown): boolean {
  return error instanceof Error && error.message === 'AGENT_NET_IDENTITY_UNREADABLE';
}
function markAgentNetIdentityUnreadable(): boolean {
  const scope = agentNetRefusalScope();
  if (unreadableIdentitySelection === scope) return false;
  unreadableIdentitySelection = scope;
  return true;
}
function markAgentNetReenrollmentApprovalRequired(): boolean {
  const scope = agentNetRefusalScope();
  if (reenrollmentApprovalSelection === scope) return false;
  reenrollmentApprovalSelection = scope;
  return true;
}
export function noteAgentNetReenrollmentApprovalRequired(): void {
  if (markAgentNetReenrollmentApprovalRequired()) notifyRefusalChanged();
}
export function clearAgentNetLocalIdentityRefusal(): void {
  const changed = refusedSelection !== null
    || refusedReason !== null
    || unreadableIdentitySelection !== null
    || reenrollmentApprovalSelection !== null
    || untrustedEnrollmentSelection !== null;
  refusedSelection = null;
  refusedReason = null;
  unreadableIdentitySelection = null;
  reenrollmentApprovalSelection = null;
  untrustedEnrollmentSelection = null;
  if (changed) notifyRefusalChanged();
}
export function isAgentNetIdentityRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return /^AGENT_NET_UPGRADE_(401|403)$/.test(message)
    || isAgentNetIdentityUnreadable(error)
    || ['DEVICE_REVOKED', 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL'].includes(String((error as { code?: unknown } | null)?.code));
}
function recordAgentNetIdentityRefused(reason: string): { refused: boolean; changed: boolean } {
  if (agentNetRequiresEncryption()) return { refused: false, changed: false };
  const scope = agentNetRefusalScope();
  const changed = refusedSelection !== scope || refusedReason !== reason;
  if (changed) agentNetLog.warn(`agent-net refused this device (${reason}); running on Device Link until the account or selection changes`);
  refusedSelection = scope;
  refusedReason = reason;
  return { refused: true, changed };
}
export function noteAgentNetIdentityRefused(reason: string): boolean {
  const result = recordAgentNetIdentityRefused(reason);
  if (result.changed) notifyRefusalChanged();
  return result.refused;
}
export async function rejoinOfficialAgentNet(options?: { force?: boolean }): Promise<'rejoined' | 'skipped'> {
  if (activeSelfHostedRelay() || !officialAgentNetBase()) { membership.reset(); return 'skipped'; }
  const settings = readDeviceLinkSettings();
  if (options?.force !== true && !readRelaySecrets(officialAgentNetSlot())?.agentNet
    && settings.agentNetEnabled !== true && settings.agentNetRemoved !== true) {
    membership.reset();
    return 'skipped';
  }
  await ensureOfficialAgentNetClient(deviceName(), { rejoin: true });
  membership.reset();
  clearAgentNetLocalIdentityRefusal();
  return 'rejoined';
}
export async function officialAgentNetRemoved(): Promise<boolean> {
  if (activeSelfHostedRelay() || !officialAgentNetBase()) return false;
  const self = authManager.getDeviceId();
  const devices = await Promise.race([(deviceLinkDeviceList?.() ?? Promise.resolve(null)).catch(() => null),
    new Promise<null>((resolve) => { setTimeout(() => resolve(null), 3_000).unref(); })]);
  if (self && devices && !devices.some((device) => device.deviceId === self)) return true;
  if (!readRelaySecrets(officialAgentNetSlot())?.agentNet) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        try { await (await ensureOfficialAgentNetClient(deviceName())).directory(AbortSignal.timeout(3_000)); return false; }
        catch (error) { return (error as { code?: unknown } | null)?.code === 'DEVICE_REVOKED'; }
      })(),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 3_000); timer.unref(); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}
const removalListeners = new Set<() => void>();
export function onAgentNetRemoved(listener: () => void): () => void {
  removalListeners.add(listener);
  return () => { removalListeners.delete(listener); };
}
export function noteOfficialAgentNetRemoved(): void { noteAgentNetRemoved(); }
function noteAgentNetRemoved(): void {
  forgetDeviceSigningKeys();
  if (activeSelfHostedRelay() || agentNetRequiresEncryption() || readDeviceLinkSettings().agentNetEnabled !== true) return;
  for (const listener of [...removalListeners]) {
    try { listener(); } catch (error) { agentNetLog.error('agent-net removal listener threw', error); }
  }
}
export function agentNetSupportsPeer(id: string): boolean { return current?.supports(id) ?? false; }
export function agentNetKnowsPeer(id: string): boolean { return current?.knowsPeer(id) ?? false; }
export function agentNetRequiresEncryption(): boolean {
  if (isAgentNetOnlyRelay(activeSelfHostedRelay())) return true;
  const settings = readDeviceLinkSettings();
  return settings.agentNetEnabled === true && settings.agentNetOnlyEncrypted === true;
}
export function agentNetSelectionKey(pendingMediaSlot?: string): string {
  const active = activeSelfHostedRelay(), settings = readDeviceLinkSettings();
  const pending = !active && pendingMediaSlot ? readRelayConfig().active : null;
  const relay = active ?? (pending?.relayId === pendingMediaSlot ? pending : null);
  return JSON.stringify([relay?.relayId ?? null, relay?.baseUrl ?? officialAgentNetBase(), relay?.ownerPublicKey ?? null,
    settings.agentNetEnabled === true, settings.agentNetOnlyEncrypted === true]);
}
export function agentNetAllowsLegacy(): boolean { return !agentNetRequiresEncryption(); }
export function agentNetOnlyEncryptedByUser(): boolean {
  const settings = readDeviceLinkSettings();
  return settings.agentNetEnabled === true && settings.agentNetOnlyEncrypted === true;
}
export async function createAgentNetOrLegacySocket<T>(
  legacy: () => T | Promise<T>,
  onTransport?: (encrypted: boolean) => void,
  identityConflict?: AgentNetIdentityConflictObserver,
): Promise<AgentNetAppSocket | T> {
  const scope = agentNetSessionScope();
  const enrollmentScope = agentNetRefusalScope();
  let encrypted: AgentNetAppSocket | null;
  try { encrypted = await createAgentNetAppSocket(identityConflict); }
  catch (error) {
    if (scope !== agentNetSessionScope() || isAppSessionBoundaryPending()) throw error;
    let stateChanged = false;
    if (!activeSelfHostedRelay() && error instanceof Error && error.message === 'UNTRUSTED_ENROLLMENT'
      && enrollmentScope === agentNetRefusalScope() && untrustedEnrollmentSelection !== enrollmentScope) {
      untrustedEnrollmentSelection = enrollmentScope;
      stateChanged = true;
    }
    if (!activeSelfHostedRelay() && isAgentNetIdentityUnreadable(error)) {
      stateChanged = markAgentNetIdentityUnreadable() || stateChanged;
    }
    const errorCode = (error as { code?: unknown } | null)?.code;
    if (!activeSelfHostedRelay() && errorCode === 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL') {
      stateChanged = markAgentNetReenrollmentApprovalRequired() || stateChanged;
    }
    if (!activeSelfHostedRelay() && agentNetRequiresEncryption() && errorCode === 'DEVICE_REVOKED') {
      if (stateChanged) notifyRefusalChanged();
      throw new DeviceLinkRegistrationRemovedError();
    }
    if (!activeSelfHostedRelay() && errorCode === 'DEVICE_REVOKED') noteAgentNetRemoved();
    const refusalReason = typeof errorCode === 'string' && errorCode
      ? errorCode
      : error instanceof Error && error.message
        ? error.message
        : 'refused';
    if (!isAgentNetIdentityRefusal(error)) {
      if (stateChanged) notifyRefusalChanged();
      throw error;
    }
    const refusal = recordAgentNetIdentityRefused(refusalReason);
    if (stateChanged || refusal.changed) notifyRefusalChanged();
    if (!refusal.refused) throw error;
    throw new Error('AGENT_NET_IDENTITY_REFUSED');
  }
  if (encrypted) {
    if (!activeSelfHostedRelay() && (unreadableIdentitySelection !== null || reenrollmentApprovalSelection !== null
      || untrustedEnrollmentSelection === enrollmentScope)) {
      unreadableIdentitySelection = null;
      reenrollmentApprovalSelection = null;
      untrustedEnrollmentSelection = null;
      notifyRefusalChanged();
    }
    onTransport?.(true);
    return encrypted;
  }
  if (agentNetRequiresEncryption()) throw new Error('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
  const socket = await legacy();
  onTransport?.(false);
  return socket;
}
export function agentNetShouldUseLegacyPeer(id: string): boolean { return (current ?? previousSocket)?.knowsPeer(id) === false; }
export function agentNetShouldProbeLegacyPeer(id: string): boolean { return !!current?.knowsPeer(id) && !current.supports(id); }
export function agentNetDialEvidence(deviceId: string): AgentNetDialEvidence | null {
  return current ? peerDialFailures.get(current)?.read(deviceId, current) ?? null : null;
}
export function agentNetPeerSnapshot(id: string) { return current?.peerSnapshot(id) ?? null; }
export function agentNetPeerRoutes() {
  return current?.peerRoutes().filter(({ deviceId }) => !isScopedPeer(deviceId) && agentNetDeviceAccepted(deviceId)) ?? [];
}
export function setAgentNetPeerPathPreference(deviceId: string, preference: PathPreference): void {
  current?.setPeerPathPreference?.(deviceId, preference);
  pathChanged();
}
export function currentAgentNetScopedTarget(peer: string) { return current?.scopedPeerTarget(peer) ?? null; }
export function currentAgentNetExecutorCertificate(deviceId: string): DeviceCertificate | null {
  if (!current || !isAgentNetActive() || !current.supports(deviceId)) return null;
  const certificate = current.certificateFor(deviceId), api = currentAgentNetClient();
  return certificate && api && !api.delegation && certificate.deviceId === deviceId
    && certificate.deviceId !== api.identity.deviceId && certificate.networkId === api.certificate.networkId
    && certificate.subject === api.certificate.subject && verifyCertificate(api.rootPublicKey, certificate)
    ? certificate : null;
}
export function agentNetMediaTarget(peer: string) {
  if (!current?.knowsPeer(peer)) return null;
  const api = currentAgentNetClient(), certificate = current.certificateFor(peer);
  if (!api) throw agentNetMediaPeerUnavailable('PEER_CLIENT_MISSING');
  if (!certificate) throw agentNetMediaPeerUnavailable('PEER_CERT_MISSING');
  if (!verifyCertificate(api.rootPublicKey, certificate)) {
    throw agentNetMediaPeerUnavailable((certificate as DeviceCertificate).expiresAt <= Date.now() ? 'PEER_CERT_EXPIRED' : 'PEER_CERT_INVALID');
  }
  return { api, recipient: peer, transportKey: certificate.transportKey, slot: activeSelfHostedRelay()?.relayId ?? officialAgentNetSlot() };
}
export function agentNetClientForMediaSlot(slot: string, networkId: string, recheck = false): AgentNetClient | MediaSlotFailure | null {
  if (isAppSessionBoundaryPending()) return 'session_boundary';
  let api: AgentNetClient | null = null;
  if (officialAgentNetBase() && slot === officialAgentNetSlot()) {
    if (activeSelfHostedRelay()) return 'slot_or_relay_mismatch';
    if (!authManager.getCurrentUserId()) return null;
    const stored = readRelaySecrets(slot, { retryMissingAgentNet: recheck })?.agentNet;
    if (!stored) return 'identity_unavailable';
    api = currentOfficialAgentNetClient();
    if (!api && stored.certificate.expiresAt <= Date.now() && !authManager.getRetiredDeviceIds().includes(stored.certificate.deviceId)) {
      return 'cert_expired';
    }
  } else {
    const config = readRelayConfig();
    const route = [config.active, ...config.deployments].find((entry) => entry?.relayId === slot);
    if (!route && config.host.relayId !== slot) return 'slot_or_relay_mismatch';
    if (!readRelaySecrets(slot, { retryMissingAgentNet: recheck })?.agentNet) return 'identity_unavailable';
    if (route) {
      api = agentNetClientForRelay(slot, route.baseUrl);
      if (api.rootPublicKey !== route.ownerPublicKey) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
    } else {
      api = agentNetClientForRelay(slot, `http://127.0.0.1:${config.host.port}`);
    }
  }
  return api && api.certificate.networkId !== networkId ? 'network_mismatch' : api;
}
export function agentNetTransportCapabilities(): readonly string[] {
  return current && isAgentNetActive() && currentSocketScope === agentNetSessionScope() ? ['agent-net-node-v2'] : [];
}
export function agentNetTransportAttestation(peer: string, requestId: string): unknown {
  try {
    const relay = activeSelfHostedRelay();
    const api = relay && readRelaySecrets(relay.relayId)?.agentNet ? agentNetClientForRelay(relay.relayId, relay.baseUrl) : currentOfficialAgentNetClient();
    if (api) return createTransportModeProof(api.identity, peer, requestId, isAgentNetActive());
    const keys = !relay && !isAgentNetActive() ? officialAgentNetStatementIdentity() : null;
    return keys ? createTransportModeProof(keys, peer, requestId, false) : undefined;
  } catch { return undefined; }
}
let relaySigningMemo: { secrets: NonNullable<ReturnType<typeof readRelaySecrets>>; identity: Identity } | null = null;
export function forgetDeviceSigningKeys(): void {
  relaySigningMemo = null;
  forgetOfficialDeviceSigningKey();
}
function deviceSigningSource(): DeviceSigningSource | null {
  const held = relaySigningMemo;
  relaySigningMemo = null;
  const relay = activeSelfHostedRelay();
  if (!relay) return officialDeviceSigningSource();
  forgetOfficialDeviceSigningKey();
  const secrets = readRelaySecrets(relay.relayId), certificate = secrets?.agentNet?.certificate;
  if (!secrets || !certificate || isAppSessionBoundaryPending() || certificate.deviceId !== relay.deviceId
    || certificate.subject !== authManager.getCurrentUserId()) return null;
  relaySigningMemo = held?.secrets === secrets ? held : { secrets, identity: decodeIdentity(secrets) };
  return { identity: relaySigningMemo.identity, base: relay.baseUrl };
}
export const desktopDeviceSigner = createDeviceSigner(deviceSigningSource);
export function exportedDesktopDeviceKey(): ReturnType<typeof exportDeviceSigningKey> {
  return exportDeviceSigningKey(() => {
    const slot = activeSelfHostedRelay()?.relayId ?? (officialAgentNetBase() && officialAgentNetSlot());
    if (slot) readRelaySecrets(slot, { retryMissingAgentNet: true });
    return deviceSigningSource();
  });
}
export type AgentNetAttestationRejectReason = TransportStatementRejectReason | 'no-client' | 'exception';
export interface AgentNetAttestationRejection {
  reason: AgentNetAttestationRejectReason;
  hasCert: boolean;
  offOnly: boolean;
  at: number;
}
const lastAttestationRejections = new Map<string, AgentNetAttestationRejection>();
const coldStartPendingStatements = new Map<string, { requestId: string; proof: unknown; at: number; scope: string }>();
const coldStartAttestationFailedListeners = new Set<(peer: string, detail: AgentNetAttestationRejection | null) => void>();
const attestationAcceptedListeners = new Set<(peer: string) => void>();
const directoryChangeListeners = new Set<() => void>();
function recordAttestationRejection(peer: string, rejection: Omit<AgentNetAttestationRejection, 'at'>): void {
  if (lastAttestationRejections.size >= 256 && !lastAttestationRejections.has(peer)) {
    const oldest = lastAttestationRejections.keys().next().value;
    if (oldest !== undefined) lastAttestationRejections.delete(oldest);
  }
  lastAttestationRejections.set(peer, { ...rejection, at: Date.now() });
}
export function lastAgentNetAttestationRejection(peer: string): AgentNetAttestationRejection | null {
  return lastAttestationRejections.get(peer) ?? null;
}
export function onAgentNetColdStartAttestationFailed(
  listener: (peer: string, detail: AgentNetAttestationRejection | null) => void,
): () => void {
  coldStartAttestationFailedListeners.add(listener);
  return () => { coldStartAttestationFailedListeners.delete(listener); };
}
export function onAgentNetAttestationAccepted(listener: (peer: string) => void): () => void {
  attestationAcceptedListeners.add(listener);
  return () => { attestationAcceptedListeners.delete(listener); };
}
function notifyAttestationAccepted(peer: string): void {
  for (const listener of attestationAcceptedListeners) {
    try { listener(peer); } catch (error) { agentNetLog.warn('agent-net attestation-accepted listener failed', error); }
  }
}
export function onAgentNetDirectoryChange(listener: () => void): () => void {
  directoryChangeListeners.add(listener);
  return () => { directoryChangeListeners.delete(listener); };
}
function notifyDirectoryChanged(): void {
  for (const listener of directoryChangeListeners) {
    try { listener(); } catch (error) { agentNetLog.warn('agent-net directory listener failed', error); }
  }
}
function reverifyColdStartAttestations(socket: AgentNetAppSocket, directoryConfirmed: boolean): void {
  if (current !== socket || coldStartPendingStatements.size === 0) return;
  const scope = agentNetSessionScope();
  for (const [peer, saved] of [...coldStartPendingStatements.entries()]) {
    if (saved.scope !== scope) {
      coldStartPendingStatements.delete(peer);
      continue;
    }
    if (!socket.knowsPeer(peer)) {
      if (directoryConfirmed) coldStartPendingStatements.delete(peer);
      continue;
    }
    coldStartPendingStatements.delete(peer);
    if (!verifyAgentNetTransportAttestation(peer, saved.requestId, saved.proof, saved.at)) {
      const detail = lastAgentNetAttestationRejection(peer);
      for (const listener of coldStartAttestationFailedListeners) {
        try { listener(peer, detail); } catch (error) { agentNetLog.warn('agent-net cold-start attestation listener failed', error); }
      }
    }
  }
}
export function verifyAgentNetTransportAttestation(peer: string, requestId: string, proof: unknown, proofReceivedAt?: number): boolean {
  if (!current) {
    if (isAgentNetActive()) {
      if (coldStartPendingStatements.size >= 256 && !coldStartPendingStatements.has(peer)) {
        const oldest = coldStartPendingStatements.keys().next().value;
        if (oldest !== undefined) coldStartPendingStatements.delete(oldest);
      }
      coldStartPendingStatements.set(peer, { requestId, proof, at: Date.now(), scope: agentNetSessionScope() });
    }
    lastAttestationRejections.delete(peer);
    return true;
  }
  coldStartPendingStatements.delete(peer);
  if (!current.knowsPeer(peer)) {
    lastAttestationRejections.delete(peer);
    notifyAttestationAccepted(peer);
    return true;
  }
  try {
    const certificate = current.certificateFor(peer), api = currentAgentNetClient();
    if (!api) {
      recordAttestationRejection(peer, { reason: 'no-client', hasCert: Boolean(certificate), offOnly: !certificate });
      return false;
    }
    const offOnly = !certificate;
    const cert = certificate ?? current.lastKnownCertificateFor?.(peer);
    const result = evaluateTransportStatement(api.rootPublicKey, cert, current.deviceId, requestId, proof,
      agentNetDeviceAccepted(peer), { offOnly, proofReceivedAt });
    if (result.accepted) {
      lastAttestationRejections.delete(peer);
      notifyAttestationAccepted(peer);
      return true;
    }
    recordAttestationRejection(peer, { reason: result.reason, hasCert: Boolean(cert), offOnly });
    return false;
  } catch {
    recordAttestationRejection(peer, { reason: 'exception', hasCert: false, offOnly: false });
    return false;
  }
}
export function agentNetPrefersPrimary(payload: unknown): boolean {
  const value = payload as { capabilities?: string[]; transportAttestation?: { enabled?: unknown } } | null;
  const mode = value?.transportAttestation?.enabled;
  return typeof mode === 'boolean' ? mode : value?.capabilities?.includes('agent-net-node-v2') === true;
}
export function agentNetClientForRelay(relayId: string, baseUrl: string): AgentNetClient {
  if (isAppSessionBoundaryPending()) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  return outgoingAgentNetClientForRelay(relayId, baseUrl);
}
export function outgoingAgentNetClientForRelay(relayId: string, baseUrl: string): AgentNetClient {
  const secrets = readRelaySecrets(relayId), stored = secrets?.agentNet;
  if (!secrets || !stored || stored.certificate.subject !== authManager.getCurrentUserId()
    || stored.certificate.networkId !== 'private:' + relayId) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  return new AgentNetClient(baseUrl, decodeIdentity(secrets), stored.certificate, stored.rootPublicKey, undefined, {
    ownerPinnedHttp: true, fetch: outboundFetch,
    createWebSocket: (url, options) => openLinkWebSocket('agent-net', url, options),
    mediaRoute: desktopAgentNetMediaRoute(baseUrl),
  });
}
export function currentAgentNetClient(): AgentNetClient | null {
  const relay = activeSelfHostedRelay();
  if (!isAgentNetActive()) return null;
  if (!relay) return currentOfficialAgentNetClient();
  let secrets = readRelaySecrets(relay.relayId)!;
  if (relay.role === 'owner') {
    ensureOwnerAgentNetBootstrap(relay.relayId, relay.name); secrets = readRelaySecrets(relay.relayId)!;
  }
  const stored = secrets.agentNet!;
  if (stored.rootPublicKey !== relay.ownerPublicKey || stored.certificate.networkId !== 'private:' + relay.relayId
    || stored.certificate.deviceId !== relay.deviceId) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  return outgoingAgentNetClientForRelay(relay.relayId, relay.baseUrl);
}
export function outgoingAgentNetClient(): AgentNetClient | null {
  const relay = activeSelfHostedRelay();
  if (!relay) return outgoingOfficialAgentNetClient();
  const stored = readRelaySecrets(relay.relayId)?.agentNet;
  if (!stored || stored.rootPublicKey !== relay.ownerPublicKey || stored.certificate.networkId !== 'private:' + relay.relayId
    || stored.certificate.deviceId !== relay.deviceId) return null;
  return outgoingAgentNetClientForRelay(relay.relayId, relay.baseUrl);
}
async function loadCore(): Promise<WebAssembly.Module> {
  if (coreModule) return coreModule;
  coreModule = (async () => {
    const base = app.getAppPath();
    const candidates = [path.join(process.resourcesPath ?? '', 'agent-net', 'core.wasm'),
      path.join(base, 'resources', 'agent-net', 'core.wasm'), path.join(base, '..', '..', 'packages', 'agent-net-core', 'dist', 'core.wasm')];
    for (const file of candidates) {
      try { return await WebAssembly.compile(await fs.promises.readFile(file)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    throw new Error('AGENT_NET_CORE_BUNDLE_MISSING');
  })().catch((error) => { coreModule = null; throw error; });
  return coreModule;
}
const AGENT_NET_NATIVE_BINDING = 'cindy-agent-net.node';
function agentNetNative(): { binding: string } | undefined {
  const binding = [path.join(process.resourcesPath ?? '', 'agent-net', AGENT_NET_NATIVE_BINDING),
    path.join(app.getAppPath(), 'resources', 'agent-net', AGENT_NET_NATIVE_BINDING)].find(file => fs.existsSync(file));
  return binding ? { binding } : undefined;
}
export async function openScopedAgentNetAppSocket(api: AgentNetClient, assertCurrent: () => void,
  onRelayClosed?: AgentNetSocketOptions['onRelayClosed']): Promise<AgentNetAppSocket> {
  assertCurrent();
  const module = await loadCore(); assertCurrent();
  let primaryStun: string | null = lastUdpServer.get(api.base) ?? null;
  let relayUdpServer: string | undefined = primaryStun ?? undefined;
  let mode: unknown = lastRelayMode.get(api.base);
  const lastNoUdpAt = lastNoUdpInfoAt.get(api.base);
  const hasFreshNegativeCache = !primaryStun && lastNoUdpAt !== undefined
    && Date.now() - lastNoUdpAt < SCOPED_NO_UDP_CACHE_TTL_MS;
  if (!primaryStun && !hasFreshNegativeCache) {
    let probe = scopedInfoInFlight.get(api.base);
    if (!probe) {
      probe = (async () => {
        try {
          const response = await outboundFetch(api.base + '/api/agent-net/info', { redirect: 'error', signal: AbortSignal.timeout(3_000) });
          if (!response.redirected) api.syncClockOffsetFromDate(extractDateHeader(response.headers));
          const info: unknown = await response.json();
          if (response.ok) {
            if (info && typeof info === 'object') {
              lastRelayMode.set(api.base, (info as { mode?: unknown }).mode);
            }
            const server = agentNetStunServer(api.base, info);
            if (server) {
              lastUdpServer.set(api.base, server);
              lastNoUdpInfoAt.delete(api.base);
            } else {
              lastUdpServer.delete(api.base);
              lastNoUdpInfoAt.set(api.base, Date.now());
            }
          } else {
            lastNoUdpInfoAt.set(api.base, Date.now());
          }
        } catch {
          if (!lastUdpServer.has(api.base)) lastNoUdpInfoAt.set(api.base, Date.now());
        } finally {
          if (scopedInfoInFlight.get(api.base) === probe) scopedInfoInFlight.delete(api.base);
        }
      })();
      scopedInfoInFlight.set(api.base, probe);
    }
    await probe;
    assertCurrent();
    primaryStun = lastUdpServer.get(api.base) ?? null;
    relayUdpServer = primaryStun ?? undefined;
    mode = lastRelayMode.get(api.base);
  }
  const isOfficialBase = !activeSelfHostedRelay() && api.base === officialAgentNetBase() && mode !== 'self-hosted';
  const peerOfficialBase = isOfficialBase ? getOfficialAgentNetPeerBase(api.base) : null;
  const initialPeerStun = peerOfficialBase ? getCachedPeerOfficialStunServer(peerOfficialBase) : null;
  const stunServers = mergeStunServers(primaryStun, initialPeerStun);
  const workerFile = [path.join(process.resourcesPath ?? '', 'agent-net', 'node-worker.mjs'),
    path.join(app.getAppPath(), 'resources', 'agent-net', 'node-worker.mjs'),
    path.join(app.getAppPath(), '..', '..', 'packages', 'agent-net', 'dist', 'node-worker.mjs')].find(file => fs.existsSync(file));
  if (!workerFile) throw new Error('AGENT_NET_WORKER_BUNDLE_MISSING');
  const approver = api.delegation ? null : sharingDelegationApprover(api, assertCurrent);
  const connectedAt = new Map<string, number>();
  try {
    const socket = await AgentNetWorkerSocket.open({ workerFile, client: api, assertCurrent, module, log: agentNetLog,
      ...(stunServers.length ? { stunServers } : {}),
      ...(relayUdpServer ? { relayUdpServer } : {}),
      ...(isOfficialBase ? { webrtcRuntime: desktopAgentNetRtcRuntime, webrtcRole: 'responder' as const } : {}),
      observeUdpTraffic: read => currentLinkTraffic().track('agent-net', read), native: agentNetNative(),
      userId: authManager.getCurrentUserId() ?? '', scoped: true, onRelayClosed,
      onDelegationRequests: requests => approver?.update(requests),
      onPathChanged(deviceId, route) { if (route) connectedAt.set(deviceId, performance.now()); else connectedAt.delete(deviceId); } });
    try { assertCurrent(); } catch (error) { socket.close(); throw error; }
    socket.on('delegations', () => delegationsChanged(socket));
    socket.once('close', () => { approver?.close(); scopedSockets.delete(socket); delegationsChanged(socket); });
    peerConnectedAt.set(socket, connectedAt);
    scopedSockets.add(socket);
    delegationsChanged(socket);
    if (sessionConfig && readDeviceLinkSettings().agentNetEnabled === true) socket.useSessions?.(sessionConfigFor(socket, sessionConfig, true));
    return socket;
  } catch (error) { approver?.close(); throw error; }
}
interface AgentNetIdentityConflictObserver {
  onReplaced(readDirectory: () => Promise<Array<{ deviceId: string; isSelf: true; selfName?: string | null }>>): void;
  cooldownActive(): boolean;
}

export function setAgentNetDuplicateIdentityCooldown(active: boolean): void {
  current?.setDuplicateIdentityCooldown(active);
}

export async function createAgentNetAppSocket(identityConflict?: AgentNetIdentityConflictObserver): Promise<AgentNetAppSocket | null> {
  if (!isAgentNetActive()) return null;
  const attempt = ++socketAttempt;
  const scope = activeOwnerScopeKey();
  const selection = agentNetSelectionKey();
  const assertOwner = () => { if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || selection !== agentNetSelectionKey()) throw new Error('AGENT_NET_OWNER_CHANGED'); };
  const relay = activeSelfHostedRelay();
  const api = relay ? currentAgentNetClient() : await ensureOfficialAgentNetClient(deviceName());
  assertOwner(); if (!api) return null;
  prepareAgentNetSharingPrimary(api); assertOwner();
  const directoryFile = relayDataPath('agent-net', relay?.relayId ?? officialAgentNetSlot(), 'directory.json');
  const cache = await readAgentNetDirectoryCache(directoryFile, assertOwner);
  const cachedDirectory: DeviceView[] = cache.devices;
  const directoryExpiresAt = cache.expiresAt;
  if (!cachedDirectory.some((entry) => entry?.certificate?.deviceId === api.identity.deviceId)) {
    cachedDirectory.push({ certificate: api.certificate, name: '', online: false, remoteControlEnabled: false, capabilities: [] });
  }
  const members = relay ? null : currentMembership();
  const membersScope = membershipScope;
  const liveMembers = () => (members && membershipScope === membersScope && officialMembershipScope() === membersScope ? members : null);
  members?.noteDirectory(cachedDirectory.filter((view) => view?.certificate?.deviceId)
    .map((view) => ({ deviceId: view.certificate.deviceId, online: false })));
  const listing = members && !members.hasDeviceList()
    ? Promise.race([members.prime(), new Promise<void>((resolve) => { setTimeout(resolve, 3000).unref(); })]) : null;
  const peerOfficialBase = !relay ? getOfficialAgentNetPeerBase(api.base) : null;
  const peerStunLookup = peerOfficialBase ? readPeerOfficialStunServer(peerOfficialBase, outboundFetch) : null;
  const module = await loadCore(); assertOwner();
  let primaryStun: string | null = null;
  let primaryMode: unknown;
  let relayUdpServer: string | undefined;
  let answered = false;
  try {
    const response = await outboundFetch(api.base + '/api/agent-net/info', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.redirected) api.syncClockOffsetFromDate(extractDateHeader(response.headers));
    const info: unknown = await response.json(); assertOwner();
    const server = response.ok ? agentNetStunServer(api.base, info) : null;
    answered = response.ok;
    if (answered && info && typeof info === 'object') {
      primaryMode = (info as { mode?: unknown }).mode;
      lastRelayMode.set(api.base, primaryMode);
    }
    if (relay && answered) {
      if (Array.isArray((info as { features?: unknown })?.features) && (info as { features: unknown[] }).features.includes('private-sharing-v1'))
        privateSharingRoots.set(api.base, api.rootPublicKey);
      else privateSharingRoots.delete(api.base);
    }
    if (answered) {
      if (Array.isArray((info as { features?: unknown })?.features) && (info as { features: unknown[] }).features.includes('linked-provider-shares-v1'))
        linkedShareRoots.set(api.base, api.rootPublicKey);
      else linkedShareRoots.delete(api.base);
    }
    if (server) { primaryStun = server; relayUdpServer = server; lastUdpServer.set(api.base, server); lastNoUdpInfoAt.delete(api.base); }
    else if (answered) { lastUdpServer.delete(api.base); lastNoUdpInfoAt.set(api.base, Date.now()); }
  } catch { assertOwner(); }
  const remembered = answered ? undefined : lastUdpServer.get(api.base);
  if (remembered) { primaryStun = remembered; relayUdpServer = remembered; }
  if (listing) { await listing; assertOwner(); }
  if (members?.lists(api.identity.deviceId) === false) {
    throw Object.assign(new Error('AGENT_NET_DEVICE_NOT_LISTED'), { code: 'DEVICE_REVOKED' });
  }
  const allowPeerStun = !relay && peerOfficialBase !== null && primaryMode !== 'self-hosted';
  const allowWebRtcOverlay = !relay && primaryMode !== 'self-hosted';
  const initialPeerStun = allowPeerStun ? getCachedPeerOfficialStunServer(peerOfficialBase) : null;
  const stunServers = mergeStunServers(primaryStun, initialPeerStun);
  const bindPort = parseAgentNetUdpPort(process.env[AGENT_NET_UDP_PORT_ENV], agentNetLog);
  const workerFile = [path.join(process.resourcesPath ?? '', 'agent-net', 'node-worker.mjs'),
    path.join(app.getAppPath(), 'resources', 'agent-net', 'node-worker.mjs'),
    path.join(app.getAppPath(), '..', '..', 'packages', 'agent-net', 'dist', 'node-worker.mjs')].find((file) => fs.existsSync(file));
  if (!workerFile) throw new Error('AGENT_NET_WORKER_BUNDLE_MISSING');
  let approver = sharingDelegationApprover(api, assertOwner);
  const connectedAt = new Map<string, number>();
  const dialFailures = new AgentNetDialFailures((message) => agentNetLog.warn(message));
  const notifyCovered = new Set<string>();
  const checkRemoval = async () => {
    try { await api.directory(AbortSignal.timeout(3000)); }
    catch (error) {
      assertOwner();
      if ((error as { code?: unknown } | null)?.code === 'DEVICE_REVOKED') throw error;
    }
  };
  let directoryConfirmed = false;
  let socket: AgentNetWorkerSocket;
  const initialPeerPathPreferences = readDeviceLinkSettings().peerPathPreferences;
  try { socket = await AgentNetWorkerSocket.open({ workerFile, assertCurrent: assertOwner, client: api, module, log: agentNetLog, userId: api.certificate.subject, cachedDirectory, directoryExpiresAt, stunServers, relayUdpServer,
    ...(allowWebRtcOverlay ? { webrtcRuntime: desktopAgentNetRtcRuntime, webrtcRole: 'responder' as const } : {}),
    ...(bindPort !== undefined ? { bindPort } : {}),
    ...(initialPeerPathPreferences ? { initialPeerPathPreferences } : {}),
    observeUdpTraffic: read => currentLinkTraffic().track('agent-net', read), native: agentNetNative(),
    ...(members ? { peerRule: members.rule() } : {}),
    verifyUpgradeRefusal: !relay,
    scoped: true, onDelegationRequests: requests => approver.update(requests),
    ...(identityConflict ? { onRelayReplaced() {
      if (attempt !== socketAttempt || scope !== activeOwnerScopeKey()
        || selection !== agentNetSelectionKey() || isAppSessionBoundaryPending()) return;
      identityConflict.onReplaced(async () => {
        const devices = await api.directory(AbortSignal.timeout(10_000));
        assertOwner();
        if (attempt !== socketAttempt) return [];
        return devices.flatMap((device) => device.online && device.certificate.deviceId === api.identity.deviceId
          ? [{ deviceId: device.certificate.deviceId, isSelf: true as const, selfName: device.selfName }] : []);
      });
    } } : {}),
    onPathChanged(deviceId, route) {
      if (route) { connectedAt.set(deviceId, performance.now()); dialFailures.forget(deviceId); }
      else connectedAt.delete(deviceId);
    },
    onPeerDial(deviceId, report) { dialFailures.note(deviceId, report, socket); },
    onDirectory(directory) {
      assertOwner();
      liveMembers()?.noteDirectory(directory.map((view) => ({ deviceId: view.certificate.deviceId, online: view.online })));
      notifyCovered.clear();
      for (const view of directory) if (view.notificationKey) notifyCovered.add(view.certificate.deviceId);
      directoryConfirmed = true;
      writeAgentNetDirectoryCache(directoryFile, directory);
      if (current === socket) {
        reverifyColdStartAttestations(socket, true);
        notifyDirectoryChanged();
      }
    },
  }); } catch (error) {
    approver.close();
    assertOwner();
    if (attempt !== socketAttempt) throw new Error('AGENT_NET_CONNECTION_SUPERSEDED');
    if (!relay && (error as { code?: unknown } | null)?.code !== 'DEVICE_REVOKED'
      && isAgentNetIdentityRefusal(error) && !isAgentNetIdentityUnreadable(error)) await checkRemoval();
    throw error;
  }
  socket.once('close', () => approver.close());
  if (!relay && socket.relayConnected() === false) {
    try { await checkRemoval(); } catch (error) { socket.close(); throw error; }
  }
  try {
    assertOwner();
    if (attempt !== socketAttempt) throw new Error('AGENT_NET_CONNECTION_SUPERSEDED');
  } catch (error) { socket.close(); throw error; }
  peerConnectedAt.set(socket, connectedAt);
  peerDialFailures.set(socket, dialFailures);
  notifyCoverage.set(socket, notifyCovered);
  const previous = current;
  current = socket;
  currentSocketScope = agentNetSessionScope();
  previous?.close();
  reverifyColdStartAttestations(socket, directoryConfirmed);
  notifyDirectoryChanged();
  if (allowPeerStun && peerStunLookup?.pending) {
    void peerStunLookup.pending.then((peerStun) => {
      if (current !== socket) return;
      try { assertOwner(); } catch { return; }
      const updated = mergeStunServers(primaryStun, peerStun);
      if (updated.length !== stunServers.length || updated.some((server, index) => server !== stunServers[index])) {
        socket.setStunServers?.(updated);
      }
    });
  }
  if (identityConflict?.cooldownActive()) socket.setDuplicateIdentityCooldown(true);
  socket.on('relay', () => { if (current === socket) relayChanged(); });
  socket.on('relay-route', () => { if (current === socket) relayChanged(); });
  socket.on('peer-routes-changed', () => { if (current === socket) pathChanged(); });
  socket.on('delegations', () => { if (current === socket) delegationsChanged(socket); });
  relayChanged();
  delegationsChanged(socket);
  const live = liveMembers();
  if (live) socket.restrictPeers?.(live.rule());
  if (sessionConfig) socket.useSessions?.(sessionConfigFor(socket, sessionConfig, false));
  let renewal: (() => void) | undefined;
  let activeCertificate = api.certificate.signature;
  const scheduleRenewal = (expiresAt: number, retry = false) => {
    renewal = scheduleUnrefTimeout(() => {
      if (current !== socket) return;
      try { assertOwner(); if (activeSelfHostedRelay() || !isAgentNetActive()) return; }
      catch { return; }
      void ensureOfficialAgentNetClient(deviceName()).then(async (next) => {
        assertOwner(); if (current !== socket) return;
        if (next.certificate.signature !== activeCertificate) {
          await socket.replaceClient(next);
          approver.close(); approver = sharingDelegationApprover(next, assertOwner);
          activeCertificate = next.certificate.signature;
        }
        scheduleRenewal(next.certificate.expiresAt);
      }).catch(() => { if (current === socket) scheduleRenewal(expiresAt, true); });
    }, retry ? 60_000 : Math.max(60_000, expiresAt - Date.now() - 24 * 60 * 60_000));
  };
  if (!relay) scheduleRenewal(api.certificate.expiresAt);
  socket.once('close', () => { renewal?.(); renewal = undefined; if (current === socket) { previousSocket = socket; current = null; relayChanged(); delegationsChanged(null); } });
  return socket;
}
