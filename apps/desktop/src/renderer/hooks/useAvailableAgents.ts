import { useEffect, useReducer, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import {
  canProbeModelCatalogTransport,
  invalidateModelCatalogTransportProbe,
  invokeModelCatalog,
  isModelCatalogAccessRevokedError,
  isModelCatalogNotConnectedError,
  isModelCatalogOfflineError,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  modelCatalogTransportDeviceId,
  probeDeviceLinkState,
  requiresPrimaryDeviceLink,
  type ModelCatalogLinkShape,
} from '@/lib/invokeModelCatalog';
import { CONTROLLED_MODEL_CATALOG_CHANGED, parseModelCatalogKey } from '../../shared/controlledModelCatalog';

import type { MakerVendor } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import {
  evictDeviceCapabilities,
  prefetchDeviceCapabilities,
  refreshLocalCapabilities,
} from './useAgentCapabilities';

const log = createLogger('useAvailableAgents');

let localCapabilitiesRefreshInFlight: Promise<void> | null = null;
const remoteCapabilitiesRefreshInFlight = new Map<string, Promise<void>>();

function refreshLocalCapabilitiesOnce(): void {
  if (localCapabilitiesRefreshInFlight) return;
  const pending = refreshLocalCapabilities().finally(() => {
    if (localCapabilitiesRefreshInFlight === pending) localCapabilitiesRefreshInFlight = null;
  });
  localCapabilitiesRefreshInFlight = pending;
}

function refreshRemoteCapabilitiesOnce(deviceId: string): void {
  if (remoteCapabilitiesRefreshInFlight.has(deviceId)) return;
  evictDeviceCapabilities(deviceId, { retainDisplaySnapshot: true, directOnly: true });
  const pending = prefetchDeviceCapabilities(deviceId).finally(() => {
    if (remoteCapabilitiesRefreshInFlight.get(deviceId) === pending) {
      remoteCapabilitiesRefreshInFlight.delete(deviceId);
    }
  });
  remoteCapabilitiesRefreshInFlight.set(deviceId, pending);
}

type RuntimeAgentKind = 'claude-code' | 'codex' | 'pi';

function toVendor(agent: RuntimeAgentKind): MakerVendor {
  return agent === 'claude-code' ? 'cc' : agent;
}

interface MakerApiShape {
  listAvailableAgents: () => Promise<RuntimeAgentKind[]>;
  onAgentsChanged: (cb: () => void) => () => void;
}
interface DeviceLinkShape extends ModelCatalogLinkShape {
  onPresenceChanged?: (cb: (snapshot: { deviceId: string; online: boolean }) => void) => () => void;
  onStatusChanged?: (
    cb: (payload: { status: 'stopped' | 'connecting' | 'online'; directDataDeviceIds?: readonly string[] }) => void,
  ) => () => void;
  onControlTargetChanged?: (
    cb: (payload: { deviceId: string; enabled: boolean; disabledControlDeviceIds?: readonly string[] }) => void,
  ) => () => void;
  onPeerLinkReopened?: (cb: (payload: { deviceId: string }) => void) => () => void;
  onAccessRevoked?: (cb: (payload: { deviceId: string }) => void) => () => void;
  onRemotePush?: (
    cb: (payload: { deviceId: string; channel: string; payload: unknown }) => void,
  ) => () => void;
}

function getMakerApi(): MakerApiShape | null {
  return (window as unknown as { electronAPI?: { maker?: MakerApiShape } }).electronAPI?.maker ?? null;
}
function getDeviceLink(): DeviceLinkShape | null {
  return (window as unknown as { electronAPI?: { deviceLink?: DeviceLinkShape } }).electronAPI?.deviceLink ?? null;
}

const MODEL_CATALOG_TRANSPORT_SKIPPED = new Error('MODEL_CATALOG_TRANSPORT_SKIPPED');

async function fetchAvailableAgents(
  deviceId: string | null | undefined,
  requestGeneration: number,
): Promise<RuntimeAgentKind[]> {
  if (deviceId) {
    const dl = getDeviceLink();
    if (!dl) throw new Error('device-link IPC not available');
    syncTransportOwner();
    const ownerAtStart = getDataOwnerGeneration();
    const target = modelCatalogTransportDeviceId(deviceId);
    let statusRevAtStart = statusRevision;
    if (isModelCatalogTargetDisconnected(deviceId) || isModelCatalogTargetRevoked(deviceId)) {
      markPendingRecovery(deviceId);
      throw MODEL_CATALOG_TRANSPORT_SKIPPED;
    }
    const known = isKnownTargetReachable(deviceId);
    if (known === false) {
      markPendingRecovery(deviceId);
      throw MODEL_CATALOG_TRANSPORT_SKIPPED;
    }
    if (known === null && canProbeModelCatalogTransport(dl, deviceId)) {
      const controlRevAtStart = controlRevision;
      const stoppedRevAtStart = stoppedRevision;
      const peerRevsAtStart = new Map(peerRevocationRevision);
      const probed = await probeDeviceLinkState(dl);
      if (
        !isDataOwnerGenerationCurrent(ownerAtStart)
        || getDeviceLink() !== dl
        || currentAgentsCacheGeneration(deviceId) !== requestGeneration
      ) {
        throw MODEL_CATALOG_TRANSPORT_SKIPPED;
      }
      syncTransportOwner();
      if (probed && !probed.ok) {
        markPendingRecovery(deviceId);
        throw MODEL_CATALOG_TRANSPORT_SKIPPED;
      }
      if (probed?.ok && probed.state) {
        if (controlRevision === controlRevAtStart && Array.isArray(probed.state.disabledControlDeviceIds)) {
          disabledControlDeviceIds = new Set(probed.state.disabledControlDeviceIds);
        }
        if (statusRevision === statusRevAtStart && typeof probed.state.linkStatus === 'string') {
          relayStatus = probed.state.linkStatus;
          directDataDeviceIds = new Set(probed.state.directDataDeviceIds ?? []);
        }
        if (stoppedRevision === stoppedRevAtStart && Array.isArray(probed.state.revokedByRemoteDeviceIds)) {
          for (const revokedPeer of probed.state.revokedByRemoteDeviceIds) {
            const expectedRev = peerRevsAtStart.get(revokedPeer) ?? 0;
            if (getPeerRevocationRevision(revokedPeer) === expectedRev) {
              revokedByRemoteDeviceIds.add(revokedPeer);
            }
          }
        }
      }
      if (isKnownTargetReachable(deviceId) === false) {
        markPendingRecovery(deviceId);
        throw MODEL_CATALOG_TRANSPORT_SKIPPED;
      }
      statusRevAtStart = statusRevision;
    }
    const invokePeerRev = getPeerRevocationRevision(target);
    const invokeStoppedRev = stoppedRevision;
    const isInvocationCurrent = (): boolean =>
      isDataOwnerGenerationCurrent(ownerAtStart)
      && getDeviceLink() === dl
      && (installedDeviceLink === null || installedDeviceLink === dl)
      && currentAgentsCacheGeneration(deviceId) === requestGeneration
      && getPeerRevocationRevision(target) === invokePeerRev
      && stoppedRevision === invokeStoppedRev;
    try {
      const raw = await invokeModelCatalog(dl, deviceId, 'maker:list-available-agents', []);
      if (isInvocationCurrent()) {
        pendingRecoveryKeys.delete(deviceId);
      }
      return Array.isArray(raw) ? (raw.filter((v): v is RuntimeAgentKind =>
        v === 'claude-code' || v === 'codex' || v === 'pi') as RuntimeAgentKind[]) : [];
    } catch (error) {
      if (isInvocationCurrent()) {
        if (
          !parseModelCatalogKey(deviceId)
          && requiresPrimaryDeviceLink(deviceId)
          && isModelCatalogAccessRevokedError(error)
        ) {
          revokedByRemoteDeviceIds.add(target);
          bumpPeerRevocationRevision(target);
          markPendingRecovery(deviceId);
        } else if (isModelCatalogNotConnectedError(error) || isModelCatalogOfflineError(error)) {
          markPendingRecovery(deviceId);
          if (
            isModelCatalogNotConnectedError(error)
            && typeof dl.getState === 'function'
            && statusRevision === statusRevAtStart
          ) {
            relayStatus = null;
          }
        }
      }
      throw error;
    }
  }
  const api = getMakerApi();
  if (!api) throw new Error('maker IPC not available');
  return api.listAvailableAgents();
}

const REFETCH_MIN_INTERVAL_MS = 15_000;
interface AgentsCacheEntry {
  vendors: ReadonlySet<MakerVendor>;
  fetchedAt: number;
}
const agentsCache = new Map<string, AgentsCacheEntry>();
const inFlight = new Map<string, Promise<ReadonlySet<MakerVendor>>>();
const agentsCacheGeneration = new Map<string, number>();
const agentsCacheInvalidationScheduled = new Set<string>();
const rosterListeners = new Map<string, Set<(refetch: boolean) => void>>();
let localRosterSourceInstalled = false;
let installedDeviceLink: DeviceLinkShape | null = null;
let detachRemoteRosterSource: (() => void) | null = null;
let ownerSubscriptionInstalled = false;
interface PeerRevocationProbeFlight {
  dirty: boolean;
}
let transportOwner = getDataOwnerGeneration();
let relayStatus: 'stopped' | 'connecting' | 'online' | null = null;
let directDataDeviceIds = new Set<string>();
let disabledControlDeviceIds = new Set<string>();
let statusRevision = 0;
let stoppedRevision = 0;
let controlRevision = 0;
const deviceOnline = new Map<string, boolean>();
const pendingRecoveryKeys = new Set<string>();
const knownDisconnected = new Map<string, boolean>();
const revokedByRemoteDeviceIds = new Set<string>();
const peerRevocationRevision = new Map<string, number>();
const peerRevocationProbeInFlight = new Map<string, PeerRevocationProbeFlight>();

function getPeerRevocationRevision(peer: string): number {
  return peerRevocationRevision.get(peer) ?? 0;
}

function bumpPeerRevocationRevision(peer: string): number {
  const next = getPeerRevocationRevision(peer) + 1;
  peerRevocationRevision.set(peer, next);
  return next;
}

function resetRemoteTransportState(): void {
  transportOwner = getDataOwnerGeneration();
  relayStatus = null;
  directDataDeviceIds = new Set();
  disabledControlDeviceIds = new Set();
  statusRevision += 1;
  stoppedRevision += 1;
  controlRevision += 1;
  deviceOnline.clear();
  pendingRecoveryKeys.clear();
  knownDisconnected.clear();
  revokedByRemoteDeviceIds.clear();
  peerRevocationRevision.clear();
  peerRevocationProbeInFlight.clear();
}

function syncTransportOwner(): void {
  if (!isDataOwnerGenerationCurrent(transportOwner)) {
    resetRemoteTransportState();
  }
}

function markPendingRecovery(key: string): void {
  pendingRecoveryKeys.add(key);
  knownDisconnected.set(key, isModelCatalogTargetDisconnected(key));
}

function isKnownTargetReachable(deviceId: string): boolean | null {
  syncTransportOwner();
  if (isModelCatalogTargetDisconnected(deviceId) || isModelCatalogTargetRevoked(deviceId)) return false;
  if (!requiresPrimaryDeviceLink(deviceId)) return true;
  const target = modelCatalogTransportDeviceId(deviceId);
  if (disabledControlDeviceIds.has(target) || revokedByRemoteDeviceIds.has(target)) return false;
  if (relayStatus === null) return null;
  return relayStatus === 'online' || directDataDeviceIds.has(target);
}

function resetAgentsCacheOnOwnerChange(): void {
  const keys = new Set([
    ...agentsCache.keys(),
    ...inFlight.keys(),
    ...agentsCacheGeneration.keys(),
    ...rosterListeners.keys(),
  ]);
  for (const key of keys) {
    agentsCacheGeneration.set(key, currentAgentsCacheGeneration(key) + 1);
  }
  agentsCache.clear();
  inFlight.clear();
  agentsCacheInvalidationScheduled.clear();
  resetRemoteTransportState();
  for (const key of keys) {
    for (const listener of rosterListeners.get(key) ?? []) listener(true);
  }
}

function ensureOwnerSubscription(): void {
  if (ownerSubscriptionInstalled) return;
  ownerSubscriptionInstalled = true;
  subscribeDataOwnerGeneration(resetAgentsCacheOnOwnerChange);
}

function currentAgentsCacheGeneration(key: string): number {
  return agentsCacheGeneration.get(key) ?? 0;
}

function invalidateAgentsCache(key: string, force = false): boolean {
  if (!force && agentsCacheInvalidationScheduled.has(key)) return false;
  if (!agentsCacheInvalidationScheduled.has(key)) {
    agentsCacheInvalidationScheduled.add(key);
    queueMicrotask(() => agentsCacheInvalidationScheduled.delete(key));
  }
  const generation = currentAgentsCacheGeneration(key) + 1;
  agentsCacheGeneration.set(key, generation);
  agentsCache.delete(key);
  inFlight.delete(key);
  return true;
}

function remoteRosterKeys(): Set<string> {
  const keys = new Set([
    ...agentsCache.keys(),
    ...inFlight.keys(),
    ...rosterListeners.keys(),
    ...pendingRecoveryKeys,
  ]);
  keys.delete('');
  return keys;
}

function notifyRosterChanged(
  deviceId?: string,
  force = false,
  visited?: Set<string>,
  cascadeRoutes = true,
): void {
  if (cascadeRoutes && deviceId && !parseModelCatalogKey(deviceId)) {
    for (const key of remoteRosterKeys()) {
      const route = parseModelCatalogKey(key);
      if (route && (route.taskDeviceId === deviceId || route.agentDeviceId === deviceId)) {
        notifyRosterChanged(key, force, visited);
      }
    }
  }
  if (deviceId && !remoteRosterKeys().has(deviceId)) return;
  const key = cacheKeyOf(deviceId);
  if (visited) {
    if (visited.has(key)) return;
    visited.add(key);
  }
  if (deviceId && isKnownTargetReachable(deviceId) === false) {
    agentsCacheGeneration.set(key, currentAgentsCacheGeneration(key) + 1);
    agentsCache.delete(key);
    inFlight.delete(key);
    markPendingRecovery(key);
    for (const listener of rosterListeners.get(key) ?? []) listener(false);
    return;
  }
  pendingRecoveryKeys.delete(key);
  if (!invalidateAgentsCache(key, force)) return;
  if (deviceId) refreshRemoteCapabilitiesOnce(deviceId);
  else refreshLocalCapabilitiesOnce();
  for (const listener of rosterListeners.get(key) ?? []) listener(true);
}

export function refreshControlledAvailableAgents(taskDeviceId: string): void {
  for (const key of remoteRosterKeys()) {
    if (parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId) notifyRosterChanged(key);
  }
}

export function evictControlledAvailableAgents(taskDeviceId: string): void {
  syncTransportOwner();
  for (const key of remoteRosterKeys()) {
    if (parseModelCatalogKey(key)?.taskDeviceId !== taskDeviceId) continue;
    agentsCacheGeneration.set(key, currentAgentsCacheGeneration(key) + 1);
    agentsCache.delete(key);
    inFlight.delete(key);
    markPendingRecovery(key);
    for (const listener of rosterListeners.get(key) ?? []) listener(false);
  }
}

function evictPeerRosterForRevocation(peer: string): void {
  for (const candidate of remoteRosterKeys()) {
    if (modelCatalogTransportDeviceId(candidate) !== peer) continue;
    agentsCacheGeneration.set(candidate, currentAgentsCacheGeneration(candidate) + 1);
    agentsCache.delete(candidate);
    inFlight.delete(candidate);
    markPendingRecovery(candidate);
    for (const listener of rosterListeners.get(candidate) ?? []) listener(false);
  }
}

function recoverPendingCandidatesForPeer(peer: string, recovered = new Set<string>()): void {
  for (const candidate of remoteRosterKeys()) {
    if (modelCatalogTransportDeviceId(candidate) === peer && pendingRecoveryKeys.has(candidate)) {
      notifyRosterChanged(candidate, true, recovered, false);
    }
  }
}

function probePeerRevocationRecovery(peer: string, dl: DeviceLinkShape): void {
  if (typeof dl.getState !== 'function') {
    if (revokedDevicesStore.has(peer)) return;
    revokedByRemoteDeviceIds.delete(peer);
    recoverPendingCandidatesForPeer(peer);
    return;
  }
  const existing = peerRevocationProbeInFlight.get(peer);
  if (existing) {
    existing.dirty = true;
    return;
  }
  const flight: PeerRevocationProbeFlight = { dirty: false };
  peerRevocationProbeInFlight.set(peer, flight);
  const ownerAtStart = getDataOwnerGeneration();
  const peerRevAtStart = getPeerRevocationRevision(peer);
  const statusRevAtStart = statusRevision;
  const controlRevAtStart = controlRevision;
  void probeDeviceLinkState(dl)
    .then((probed) => {
      if (peerRevocationProbeInFlight.get(peer) !== flight) return;
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      syncTransportOwner();
      if (installedDeviceLink !== dl) return;
      if (!probed || !probed.ok || !probed.state) return;
      if (controlRevision === controlRevAtStart && Array.isArray(probed.state.disabledControlDeviceIds)) {
        disabledControlDeviceIds = new Set(probed.state.disabledControlDeviceIds);
      }
      if (statusRevision === statusRevAtStart && typeof probed.state.linkStatus === 'string') {
        relayStatus = probed.state.linkStatus;
        directDataDeviceIds = new Set(probed.state.directDataDeviceIds ?? []);
      }
      if (getPeerRevocationRevision(peer) !== peerRevAtStart) return;
      const hasRevokedList = Array.isArray(probed.state.revokedByRemoteDeviceIds);
      const stillRevoked = hasRevokedList && probed.state.revokedByRemoteDeviceIds!.includes(peer);
      if (stillRevoked) return;
      if (hasRevokedList && revokedDevicesStore.has(peer)) {
        revokedDevicesStore.clearRevoked(peer);
      }
      if (revokedDevicesStore.has(peer)) return;
      revokedByRemoteDeviceIds.delete(peer);
      recoverPendingCandidatesForPeer(peer);
    })
    .finally(() => {
      if (peerRevocationProbeInFlight.get(peer) !== flight) return;
      peerRevocationProbeInFlight.delete(peer);
      if (!flight.dirty || !isDataOwnerGenerationCurrent(ownerAtStart) || installedDeviceLink !== dl) {
        return;
      }
      if (revokedByRemoteDeviceIds.has(peer) || revokedDevicesStore.has(peer)) {
        probePeerRevocationRecovery(peer, dl);
      } else {
        recoverPendingCandidatesForPeer(peer);
      }
    });
}

function ensureRosterSource(key: string): void {
  if (key === '') {
    if (localRosterSourceInstalled) return;
    const api = getMakerApi();
    if (!api?.onAgentsChanged) return;
    localRosterSourceInstalled = true;
    api.onAgentsChanged(() => notifyRosterChanged());
    return;
  }
  const dl = getDeviceLink();
  if (!dl) return;
  if (installedDeviceLink === dl && detachRemoteRosterSource) return;
  detachRemoteRosterSource?.();
  detachRemoteRosterSource = null;
  installedDeviceLink = dl;
  const offPush = dl.onRemotePush?.((push) => {
    if (push.channel === 'maker:agents:changed' || push.channel === CONTROLLED_MODEL_CATALOG_CHANGED) notifyRosterChanged(push.deviceId);
  });
  const offPresence = dl.onPresenceChanged?.((snapshot) => {
    syncTransportOwner();
    const wasOnline = deviceOnline.get(snapshot.deviceId);
    deviceOnline.set(snapshot.deviceId, snapshot.online);
    if (snapshot.online && wasOnline !== true) {
      notifyRosterChanged(snapshot.deviceId, false, new Set<string>());
    }
  });
  const offStatus = dl.onStatusChanged?.(({ status, directDataDeviceIds: nextDirect }) => {
    syncTransportOwner();
    const prevStatus = relayStatus;
    const prevDirect = directDataDeviceIds;
    statusRevision += 1;
    relayStatus = status;
    directDataDeviceIds = new Set(nextDirect ?? []);
    if (status === 'stopped') {
      stoppedRevision += 1;
      invalidateModelCatalogTransportProbe();
      const peersToReset = new Set([
        ...revokedByRemoteDeviceIds,
        ...peerRevocationProbeInFlight.keys(),
      ]);
      for (const peer of peersToReset) {
        bumpPeerRevocationRevision(peer);
      }
      revokedByRemoteDeviceIds.clear();
      peerRevocationProbeInFlight.clear();
    }
    const becameOnline = status === 'online' && prevStatus !== 'online';
    const recovered = new Set<string>();
    for (const candidate of remoteRosterKeys()) {
      const target = modelCatalogTransportDeviceId(candidate);
      const gainedDirect = directDataDeviceIds.has(target) && !prevDirect.has(target);
      const readyForPending = pendingRecoveryKeys.has(candidate)
        && (status === 'online' || directDataDeviceIds.has(target));
      if (becameOnline || gainedDirect || readyForPending) {
        notifyRosterChanged(candidate, true, recovered, false);
      }
    }
  });
  const offControl = dl.onControlTargetChanged?.((event) => {
    syncTransportOwner();
    controlRevision += 1;
    disabledControlDeviceIds = new Set(event.disabledControlDeviceIds ?? []);
    if (event.enabled) {
      const recovered = new Set<string>();
      for (const candidate of remoteRosterKeys()) {
        if (modelCatalogTransportDeviceId(candidate) === event.deviceId) {
          notifyRosterChanged(candidate, true, recovered, false);
        }
      }
    }
  });
  const offAccessRevoked = dl.onAccessRevoked?.((event) => {
    syncTransportOwner();
    revokedByRemoteDeviceIds.add(event.deviceId);
    bumpPeerRevocationRevision(event.deviceId);
    peerRevocationProbeInFlight.delete(event.deviceId);
    evictPeerRosterForRevocation(event.deviceId);
  });
  const offReopened = dl.onPeerLinkReopened?.((event) => {
    syncTransportOwner();
    invalidateModelCatalogTransportProbe(event.deviceId);
    statusRevision += 1;
    controlRevision += 1;
    const existingFlight = peerRevocationProbeInFlight.get(event.deviceId);
    if (existingFlight) {
      existingFlight.dirty = true;
      return;
    }
    bumpPeerRevocationRevision(event.deviceId);
    if (revokedByRemoteDeviceIds.has(event.deviceId) || revokedDevicesStore.has(event.deviceId)) {
      probePeerRevocationRecovery(event.deviceId, dl);
      return;
    }
    recoverPendingCandidatesForPeer(event.deviceId);
  });
  let prevRevokedSnapshot = revokedDevicesStore.getSnapshot();
  const offRevokedStore = revokedDevicesStore.subscribe(() => {
    syncTransportOwner();
    const nextSnapshot = revokedDevicesStore.getSnapshot();
    const prevSnapshot = prevRevokedSnapshot;
    prevRevokedSnapshot = nextSnapshot;
    const recovered = new Set<string>();
    for (const peer of nextSnapshot) {
      if (prevSnapshot.has(peer)) continue;
      revokedByRemoteDeviceIds.add(peer);
      bumpPeerRevocationRevision(peer);
      peerRevocationProbeInFlight.delete(peer);
      evictPeerRosterForRevocation(peer);
    }
    for (const peer of prevSnapshot) {
      if (nextSnapshot.has(peer)) continue;
      revokedByRemoteDeviceIds.delete(peer);
      bumpPeerRevocationRevision(peer);
      peerRevocationProbeInFlight.delete(peer);
      recoverPendingCandidatesForPeer(peer, recovered);
    }
  });
  const offDisconnected = remoteProjectsStore.subscribe(() => {
    syncTransportOwner();
    const recovered = new Set<string>();
    for (const candidate of remoteRosterKeys()) {
      const disconnected = isModelCatalogTargetDisconnected(candidate);
      const prev = knownDisconnected.get(candidate) ?? false;
      if (disconnected === prev) continue;
      knownDisconnected.set(candidate, disconnected);
      if (!disconnected && pendingRecoveryKeys.has(candidate)) {
        notifyRosterChanged(candidate, true, recovered, false);
      }
    }
  });
  detachRemoteRosterSource = () => {
    offPush?.();
    offPresence?.();
    offStatus?.();
    offControl?.();
    offAccessRevoked?.();
    offReopened?.();
    offRevokedStore();
    offDisconnected();
    installedDeviceLink = null;
  };
}

function subscribeRosterChanges(key: string, listener: (refetch: boolean) => void): () => void {
  ensureOwnerSubscription();
  const bucket = rosterListeners.get(key) ?? new Set<(refetch: boolean) => void>();
  bucket.add(listener);
  rosterListeners.set(key, bucket);
  if (key !== '') {
    syncTransportOwner();
    knownDisconnected.set(key, isModelCatalogTargetDisconnected(key));
  }
  ensureRosterSource(key);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) {
      rosterListeners.delete(key);
      pendingRecoveryKeys.delete(key);
      knownDisconnected.delete(key);
    }
  };
}

function cacheKeyOf(deviceId?: string | null): string {
  return deviceId ?? '';
}

function loadAvailableAgents(deviceId?: string | null): Promise<ReadonlySet<MakerVendor>> {
  ensureOwnerSubscription();
  const key = cacheKeyOf(deviceId);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const owner = getDataOwnerGeneration();
  const requestGeneration = currentAgentsCacheGeneration(key);
  const promise = fetchAvailableAgents(deviceId, requestGeneration)
    .then((agents) => {
      const vendors: ReadonlySet<MakerVendor> = new Set(agents.map(toVendor));
      if (isDataOwnerGenerationCurrent(owner) && currentAgentsCacheGeneration(key) === requestGeneration) {
        agentsCache.set(key, { vendors, fetchedAt: Date.now() });
      }
      return vendors;
    })
    .finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
  inFlight.set(key, promise);
  return promise;
}

const EMPTY_VENDORS: ReadonlySet<MakerVendor> = new Set();

export interface UseAvailableAgentsResult {
  availableVendors: ReadonlySet<MakerVendor>;
  loaded: boolean;
  loading: boolean;
  retry?: () => void;
}

export function useAvailableAgents(deviceId?: string | null, requested = true): UseAvailableAgentsResult {
  const enabled = requested && !(deviceId && isSharedTaskPeer(modelCatalogTransportDeviceId(deviceId)));
  const key = cacheKeyOf(deviceId);
  const cached = enabled ? agentsCache.get(key) : undefined;
  const [ownerKey, setOwnerKey] = useState<string | null>(() => (enabled ? key : null));
  const [availableVendors, setAvailableVendors] = useState<ReadonlySet<MakerVendor>>(
    () => cached?.vendors ?? EMPTY_VENDORS,
  );
  const [loaded, setLoaded] = useState(() => cached !== undefined);
  const [loading, setLoading] = useState(() => enabled && cached === undefined);
  const [attempt, retry] = useReducer((value: number) => value + 1, 0);

  useEffect(() => {
    if (!enabled) {
      setOwnerKey(null);
      return;
    }
    let cancelled = false;
    const targetKey = cacheKeyOf(deviceId);
    const hit = agentsCache.get(targetKey);
    setOwnerKey(targetKey);
    setAvailableVendors(hit?.vendors ?? EMPTY_VENDORS);
    setLoaded(hit !== undefined);
    if (hit !== undefined) {
      setLoading(false);
    }
    const run = (): void => {
      if (deviceId && isKnownTargetReachable(deviceId) === false) {
        markPendingRecovery(targetKey);
        setLoading(false);
        return;
      }
      const owner = getDataOwnerGeneration();
      const requestGeneration = currentAgentsCacheGeneration(targetKey);
      setLoading(true);
      loadAvailableAgents(deviceId)
        .then((vendors) => {
          if (
            cancelled ||
            !isDataOwnerGenerationCurrent(owner) ||
            currentAgentsCacheGeneration(targetKey) !== requestGeneration
          ) {
            return;
          }
          setAvailableVendors(vendors);
          setLoaded(true);
        })
        .catch((err: unknown) => {
          if (cancelled || !isDataOwnerGenerationCurrent(owner) || err === MODEL_CATALOG_TRANSPORT_SKIPPED) return;
          log.warn('listAvailableAgents failed; not gating agent entries this cycle', {
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (
            cancelled ||
            !isDataOwnerGenerationCurrent(owner) ||
            currentAgentsCacheGeneration(targetKey) !== requestGeneration
          ) {
            return;
          }
          setLoading(false);
        });
    };
    const offRosterChanged = subscribeRosterChanges(targetKey, (refetch) => {
      setAvailableVendors(EMPTY_VENDORS);
      setLoaded(false);
      if (refetch) run();
      else setLoading(false);
    });
    if (hit === undefined) {
      run();
    }
    const onFocus = (): void => {
      const fresh = agentsCache.get(cacheKeyOf(deviceId));
      if (fresh && Date.now() - fresh.fetchedAt < REFETCH_MIN_INTERVAL_MS) return;
      run();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      offRosterChanged();
    };
  }, [deviceId, enabled, attempt]);

  if (!enabled) {
    return { availableVendors: EMPTY_VENDORS, loaded: false, loading: false };
  }
  const ownsSelection = ownerKey === key;
  const syncHit = ownsSelection ? undefined : agentsCache.get(key);
  return {
    availableVendors: ownsSelection ? availableVendors : (syncHit?.vendors ?? EMPTY_VENDORS),
    loaded: ownsSelection ? loaded : syncHit !== undefined,
    loading: ownsSelection ? loading : syncHit === undefined,
    ...(ownsSelection && !loaded && !loading ? { retry } : {}),
  };
}

export function __resetAvailableAgentsCacheForTest(): void {
  for (const key of new Set([
    ...agentsCache.keys(),
    ...inFlight.keys(),
    ...agentsCacheGeneration.keys(),
  ])) {
    invalidateAgentsCache(key);
  }
  agentsCache.clear();
  inFlight.clear();
  agentsCacheInvalidationScheduled.clear();
  detachRemoteRosterSource?.();
  detachRemoteRosterSource = null;
  installedDeviceLink = null;
  resetRemoteTransportState();
}

export function useModelPickerAgents(current: RuntimeAgentKind, deviceId?: string | null, enabled = true): readonly RuntimeAgentKind[] | undefined {
  const { availableVendors, loaded } = useAvailableAgents(deviceId, enabled);
  if (!loaded) return undefined;
  return (['claude-code', 'codex', 'pi'] as const).filter(
    (agent) => agent === current || availableVendors.has(toVendor(agent)),
  );
}

export function getCachedAvailableVendors(): ReadonlySet<MakerVendor> | null {
  return agentsCache.get('')?.vendors ?? null;
}
