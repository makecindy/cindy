import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  canProbeModelCatalogTransport,
  invokeModelCatalog,
  isModelCatalogTargetDisconnected,
  isModelCatalogTargetRevoked,
  MODEL_CATALOG_TARGET_ACCESS_REVOKED,
  MODEL_CATALOG_TARGET_OFFLINE,
  modelCatalogTransportErrorMessage,
  probeModelCatalogTransportReady,
  captureModelCatalogTransportProbeStamp,
  isModelCatalogTransportProbeStampCurrent,
  type ModelCatalogLinkShape,
} from '@/lib/invokeModelCatalog';
import { isRemoteAgentDeviceSource } from '../../shared/providerShare';
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog';

import { MetadataSnapshotExpiry, readProviderMetadataContinuity } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cancelCatalogRecovery, trackCatalogRecovery } from '@/lib/catalogRecovery';
import {
  capabilitiesCatalogResource,
  captureRoutedCatalogReadTicket,
  getRoutedCatalogReadRefusal,
  noteRoutedCatalogSuccess,
  retainRoutedCatalogConsumer,
  type RoutedCatalogReadTicket,
} from '@/lib/routedCatalogAvailability';
import { isTemporaryCatalogFailure } from '@/lib/temporaryCatalogFailure';
import { createLogger } from '@/lib/logger';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';

const log = createLogger('useAgentCapabilities');

export type AgentKind = 'claude-code' | 'codex' | 'pi';

const ALL_AGENT_KINDS = ['claude-code', 'codex', 'pi'] as const;

export interface ModelDescriptor {
  id: string;
  displayName: string;
  group?: string;
  mode?: string;
  description?: string;
  contextWindow: number;
  efforts: readonly Effort[];
  effortsUnknown?: boolean;
  effortDisplayNames?: Partial<Record<Effort, string>>;
  defaultEffort: Effort | null;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
  sortOrder?: number;
  defaultEnabled?: boolean;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
}

export interface EffortDescriptor {
  id: Effort;
  displayName: string;
  description?: string;
}

export interface PermissionModeDescriptor {
  id: PermissionMode;
  displayName: string;
  description?: string;
}

export type CapabilityStatus =
  | { supported: true }
  | {
      supported: false;
      reason?: 'sdk-missing' | 'not-implemented' | 'platform-limited';
      upstreamRef?: string;
      message?: string;
    };

export interface AgentCapabilities {
  availableModels: ModelDescriptor[];
  hasFastMode: boolean;
  effortLevels: EffortDescriptor[];
  permissionModes: PermissionModeDescriptor[];
  planMode?: CapabilityStatus;
  writableDirs?: CapabilityStatus;
  fork?: CapabilityStatus;
  rewind?: CapabilityStatus;
  supportsSessionAgentSwitch?: boolean;
  supportsSessionAgentSwitchCas?: boolean;
  supportsRemoteModelWindowRebuild?: boolean;
  supportsQueueHeadRetry?: boolean;
  supportsOrcaWorkerPermissionMode?: boolean;
  supportsOrcaWorkerUpdate?: boolean;
  supportsDeferredOrcaUiAssignment?: boolean;
  supportsOrcaWorkerAgentDevice?: boolean;
  supportsOrcaWorkerModelGroup?: boolean;
  supportsOrcaWorkerProject?: boolean;
  supportsOrcaWorkerDialogue?: boolean;
  supportsOrcaAgentRelocation?: boolean;
  supportsOrcaRemoteWorkerAgentRelocation?: boolean;
  supportsNewMakerAgentDevicePref?: boolean;
  manualCompact?: CapabilityStatus;
  turnPermissionPolicy?: {
    supported: CapabilityStatus;
    unsupportedPermissionModes: string[];
  };
}

export function canExposeWritableDirsChange(options: {
  capabilities: Pick<AgentCapabilities, 'writableDirs'> | null | undefined;
  deviceId: string | null | undefined;
  remoteHostId: string | null | undefined;
}): boolean {
  if (options.remoteHostId != null) return false;
  return options.deviceId == null || options.capabilities?.writableDirs?.supported === true;
}

export type CompactChannel = 'claude-input' | 'compact-session';

export function resolveManualCompactChannel(
  agentKind: AgentKind | 'acp' | null | undefined,
  capabilities: Pick<AgentCapabilities, 'manualCompact'> | null | undefined,
  pluginSource?: { remoteHostId?: string | null; agentDeviceId?: string | null },
): CompactChannel | null {
  if (pluginSource) {
    const { remoteHostId, agentDeviceId } = pluginSource;
    return !remoteHostId && (!agentDeviceId || isRemoteAgentDeviceSource(agentDeviceId)) ? 'compact-session' : null;
  }
  if (agentKind === 'claude-code') return 'claude-input';
  if (capabilities?.manualCompact?.supported) return 'compact-session';
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isCapabilityStatus(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.supported !== 'boolean') return false;
  return (
    (value.reason === undefined || typeof value.reason === 'string') &&
    (value.upstreamRef === undefined || typeof value.upstreamRef === 'string') &&
    (value.message === undefined || typeof value.message === 'string')
  );
}

function isOptionalCapabilityStatus(value: unknown): boolean {
  return value === undefined || isCapabilityStatus(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function isOptionalStringRecord(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) && Object.values(value).every((label) => typeof label === 'string'))
  );
}

function isOptionalNewSessionDefault(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length === 0) return false;
  if (
    value.some(
      (agent) => agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi',
    )
  ) {
    return false;
  }
  return new Set(value).size === value.length;
}

function isModelDescriptor(value: unknown): value is ModelDescriptor {
  if (!isRecord(value)) return false;
  const efforts = value.efforts;
  const defaultEffort = value.defaultEffort;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.displayName === 'string' &&
    value.displayName.length > 0 &&
    typeof value.contextWindow === 'number' &&
    Number.isFinite(value.contextWindow) &&
    value.contextWindow > 0 &&
    isStringArray(efforts) &&
    (defaultEffort === null ||
      (typeof defaultEffort === 'string' && efforts.includes(defaultEffort))) &&
    isOptionalBoolean(value.effortsUnknown) &&
    isOptionalString(value.group) &&
    isOptionalString(value.mode) &&
    isOptionalString(value.description) &&
    isOptionalStringRecord(value.effortDisplayNames) &&
    isOptionalBoolean(value.supportsFastMode) &&
    isOptionalFiniteNumber(value.sortOrder) &&
    isOptionalBoolean(value.defaultEnabled) &&
    isOptionalNewSessionDefault(value.newSessionDefault)
  );
}

function isNamedDescriptor(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.displayName === 'string' &&
    value.displayName.length > 0 &&
    isOptionalString(value.description)
  );
}

export function parseAgentCapabilities(value: unknown): AgentCapabilities {
  if (!isRecord(value)) {
    throw new Error('Invalid agent capabilities response');
  }
  if (!Array.isArray(value.availableModels)) {
    throw new Error('Invalid agent capabilities response');
  }
  value.availableModels = value.availableModels.filter(isModelDescriptor);
  if (
    typeof value.hasFastMode !== 'boolean' ||
    !Array.isArray(value.effortLevels) ||
    !value.effortLevels.every(isNamedDescriptor) ||
    !Array.isArray(value.permissionModes) ||
    !value.permissionModes.every(isNamedDescriptor) ||
    !isOptionalBoolean(value.supportsSessionAgentSwitch) ||
    !isOptionalBoolean(value.supportsSessionAgentSwitchCas) ||
    !isOptionalBoolean(value.supportsRemoteModelWindowRebuild) ||
    !isOptionalBoolean(value.supportsQueueHeadRetry) ||
    !isOptionalBoolean(value.supportsOrcaWorkerPermissionMode) ||
    !isOptionalBoolean(value.supportsOrcaWorkerUpdate) ||
    !isOptionalBoolean(value.supportsDeferredOrcaUiAssignment) ||
    !isOptionalBoolean(value.supportsOrcaWorkerAgentDevice) ||
    !isOptionalBoolean(value.supportsOrcaWorkerModelGroup) ||
    !isOptionalBoolean(value.supportsOrcaWorkerProject) ||
    !isOptionalBoolean(value.supportsOrcaWorkerDialogue) ||
    !isOptionalBoolean(value.supportsOrcaAgentRelocation) ||
    !isOptionalBoolean(value.supportsOrcaRemoteWorkerAgentRelocation) ||
    !isOptionalBoolean(value.supportsNewMakerAgentDevicePref) ||
    !isOptionalCapabilityStatus(value.writableDirs) ||
    !isOptionalCapabilityStatus(value.manualCompact)
  ) {
    throw new Error('Invalid agent capabilities response');
  }
  return value as unknown as AgentCapabilities;
}

interface MakerApiShape {
  getCapabilities: (agentKind: AgentKind) => Promise<AgentCapabilities>;
  listAvailableAgents: () => Promise<readonly AgentKind[]>;
}

type DeviceLinkShape = ModelCatalogLinkShape;

function getMakerApi(): MakerApiShape | null {
  const api = (
    window as unknown as {
      electronAPI?: { maker?: MakerApiShape };
    }
  ).electronAPI?.maker;
  return api ?? null;
}

function getDeviceLink(): DeviceLinkShape | null {
  const dl = (
    window as unknown as {
      electronAPI?: { deviceLink?: DeviceLinkShape };
    }
  ).electronAPI?.deviceLink;
  return dl ?? null;
}

type CacheKey = string;
function cacheKey(agentKind: AgentKind, deviceId?: string): CacheKey {
  return `${deviceId ?? 'local'}:${agentKind}`;
}

const cache = new Map<CacheKey, AgentCapabilities>();
const displayCache = new Map<CacheKey, AgentCapabilities>();
const unchecked = new WeakSet<AgentCapabilities>();
const expiry = new MetadataSnapshotExpiry({ boundUnstampedRetention: true });
const inflight = new Map<CacheKey, Promise<AgentCapabilities | null>>();
let localGen = 0;
let localSnapshotRevision = 0;
const localListeners = new Set<(agent: AgentKind, caps: AgentCapabilities | null) => void>();

function notifyLocalCapabilities(agent: AgentKind, capabilities: AgentCapabilities | null): void {
  for (const listener of localListeners) listener(agent, capabilities);
}

function subscribeLocalCapabilities(listener: () => void): () => void {
  localListeners.add(listener);
  return () => { localListeners.delete(listener); };
}

export type DeviceCapabilitiesEvent =
  | { status: 'loading'; retainDisplaySnapshot?: boolean }
  | { status: 'stale' }
  | { status: 'ready'; capabilities: AgentCapabilities }
  | { status: 'error'; error: string; clearDisplay?: true };
const remoteListeners = new Map<CacheKey, Set<(event: DeviceCapabilitiesEvent) => void>>();
const EXPIRY_REREAD_MIN_INTERVAL_MS = 5_000;
const expiryRereadAt = new Map<CacheKey, number>();
const deviceGen = new Map<string, number>();

function retireDeviceCapabilityKey(deviceId: string, agentKind: AgentKind, deferNotify = false): void {
  const key = cacheKey(agentKind, deviceId);
  cache.delete(key);
  displayCache.delete(key);
  expiry.forget(key);
  inflight.delete(key);
  const event: DeviceCapabilitiesEvent = { status: 'error',
    error: '[MODEL_VISIBILITY_NOT_READY] Agent capabilities snapshot expired' };
  if (deferNotify) {
    queueMicrotask(() => {
      if (!cache.has(key)) notifyRemoteCapabilities(deviceId, agentKind, event);
    });
  } else notifyRemoteCapabilities(deviceId, agentKind, event);
}

function notifyRemoteCapabilities(
  deviceId: string,
  agentKind: AgentKind,
  event: DeviceCapabilitiesEvent,
): void {
  const bucket = remoteListeners.get(cacheKey(agentKind, deviceId));
  if (!bucket) return;
  const generation = getDeviceCapabilitiesGeneration(deviceId);
  trackCatalogRecovery(bucket, event, deviceId, capabilitiesCatalogResource(agentKind), () => getDeviceCapabilitiesGeneration(deviceId) === generation,
    () => fetchCapabilities(agentKind, deviceId));
  for (const listener of bucket) listener(event);
}

function recheckWhenRecovered(deviceId: string, agentKind: AgentKind): void {
  const bucket = remoteListeners.get(cacheKey(agentKind, deviceId));
  if (!bucket) return;
  const generation = getDeviceCapabilitiesGeneration(deviceId);
  trackCatalogRecovery(bucket, { status: 'stale' }, deviceId, capabilitiesCatalogResource(agentKind),
    () => getDeviceCapabilitiesGeneration(deviceId) === generation, () => fetchCapabilities(agentKind, deviceId));
}

export function hasDeviceCapabilitiesInterest(deviceId: string): boolean {
  return getInterestedDeviceCapabilityTargets(deviceId).length > 0;
}

export function getInterestedDeviceCapabilityTargets(deviceId: string): string[] {
  const devices = new Set([...inflight.keys(), ...remoteListeners.keys()]
    .map(key => key.slice(0, key.lastIndexOf(':'))));
  return [...devices].filter(key => {
    const route = parseModelCatalogKey(key);
    return key === deviceId || route?.taskDeviceId === deviceId || route?.agentDeviceId === deviceId;
  });
}

export function getDeviceCapabilitiesGeneration(deviceId: string): number {
  return deviceGen.get(deviceId) ?? 0;
}

export function subscribeDeviceCapabilities(
  deviceId: string,
  agentKind: AgentKind,
  listener: (event: DeviceCapabilitiesEvent) => void,
): () => void {
  const key = cacheKey(agentKind, deviceId);
  const bucket = remoteListeners.get(key) ?? new Set<(event: DeviceCapabilitiesEvent) => void>();
  bucket.add(listener);
  remoteListeners.set(key, bucket);
  const releaseConsumer = retainRoutedCatalogConsumer(deviceId);
  if (bucket.size === 1) {
    const cached = getCachedCapabilities(agentKind, deviceId);
    if (cached && unchecked.has(cached)) void fetchCapabilities(agentKind, deviceId).catch(() => undefined);
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    bucket.delete(listener);
    if (bucket.size === 0) {
      cancelCatalogRecovery(bucket);
      remoteListeners.delete(key);
    }
    releaseConsumer();
  };
}

async function fetchCapabilities(
  agentKind: AgentKind,
  deviceId?: string,
  background = false,
): Promise<AgentCapabilities | null> {
  const key = cacheKey(agentKind, deviceId);
  if (deviceId && isModelCatalogTargetRevoked(deviceId)) {
    cache.delete(key);
    displayCache.delete(key);
    expiry.forget(key);
    inflight.delete(key);
    notifyRemoteCapabilities(deviceId, agentKind, {
      status: 'error',
      error: MODEL_CATALOG_TARGET_ACCESS_REVOKED,
      clearDisplay: true,
    });
    throw new Error(MODEL_CATALOG_TARGET_ACCESS_REVOKED);
  }
  const cached = expiry.valid(key) ? cache.get(key) : undefined;
  if (cached && !unchecked.has(cached)) return cached;
  if (deviceId && isModelCatalogTargetDisconnected(deviceId)) {
    if (cached) return cached;
    notifyRemoteCapabilities(deviceId, agentKind, { status: 'error', error: MODEL_CATALOG_TARGET_OFFLINE });
    throw new Error(MODEL_CATALOG_TARGET_OFFLINE);
  }
  const ip = inflight.get(key);
  if (ip) return ip;
  const refusal = background && deviceId
    ? getRoutedCatalogReadRefusal(deviceId, capabilitiesCatalogResource(agentKind)) : null;
  if (deviceId && refusal) {
    if (cached) return cached;
    notifyRemoteCapabilities(deviceId, agentKind, { status: 'error', error: refusal.message });
    throw new Error(refusal.message);
  }

  const startGen = deviceId ? (deviceGen.get(deviceId) ?? 0) : localGen;
  const startLocalSnapshotRevision = localSnapshotRevision;
  const requestRef: { promise?: Promise<AgentCapabilities | null> } = {};
  const isCurrent = (): boolean =>
    deviceId
      ? (deviceGen.get(deviceId) ?? 0) === startGen && inflight.get(key) === requestRef.promise
      : localGen === startGen && localSnapshotRevision === startLocalSnapshotRevision;

  const requestedAt = deviceId ? { wall: Date.now(), mono: performance.now() } : null;
  let ticket: RoutedCatalogReadTicket | null = null;
  let raw: Promise<AgentCapabilities>;
  if (deviceId) {
    const dl = getDeviceLink();
    if (!dl) throw new Error('device-link IPC not available');
    if (canProbeModelCatalogTransport(dl, deviceId)) {
      const startOwner = getDataOwnerGeneration();
      const probeStamp = captureModelCatalogTransportProbeStamp(deviceId);
      const status = await probeModelCatalogTransportReady(dl, deviceId);
      if (!isDataOwnerGenerationCurrent(startOwner)) {
        return null;
      }
      if (status === 'access-revoked' && !isModelCatalogTargetRevoked(deviceId)
        && !isModelCatalogTransportProbeStampCurrent(probeStamp)) {
        return fetchCapabilities(agentKind, deviceId);
      }
      const refreshedCache = expiry.valid(key) ? cache.get(key) : undefined;
      if (status !== 'access-revoked' && refreshedCache && refreshedCache !== cached) return refreshedCache;
      const activeInflight = status === 'access-revoked' ? undefined : inflight.get(key);
      if (activeInflight) return activeInflight;
      if ((deviceGen.get(deviceId) ?? 0) !== startGen) {
        return null;
      }
      if (status !== 'ready') {
        if (refreshedCache && (status === 'unavailable' || status === 'not-connected')) {
          recheckWhenRecovered(deviceId, agentKind);
          return refreshedCache;
        }
        const message = modelCatalogTransportErrorMessage(status);
        if (status === 'access-revoked') {
          cache.delete(key);
          displayCache.delete(key);
          expiry.forget(key);
          inflight.delete(key);
        }
        notifyRemoteCapabilities(deviceId, agentKind, {
          status: 'error',
          error: message,
          ...(status === 'access-revoked' ? { clearDisplay: true as const } : {}),
        });
        throw new Error(message);
      }
    }
    ticket = captureRoutedCatalogReadTicket(deviceId, capabilitiesCatalogResource(agentKind));
    raw = invokeModelCatalog(dl, deviceId, 'maker:get-capabilities', [agentKind], ticket) as Promise<AgentCapabilities>;
  } else {
    const api = getMakerApi();
    if (!api) throw new Error('maker IPC not available');
    raw = api.getCapabilities(agentKind);
  }
  const p = raw
    .then((value) => {
      const caps = parseAgentCapabilities(value);
      if (isCurrent()) {
        if (deviceId && requestedAt && !expiry.remember(key, caps, requestedAt, () => {
          const now = performance.now();
          const last = expiryRereadAt.get(key);
          if ((remoteListeners.get(key)?.size ?? 0) === 0 || inflight.has(key)
            || isModelCatalogTargetDisconnected(deviceId)
            || isModelCatalogTargetRevoked(deviceId)
            || (last !== undefined && now - last < EXPIRY_REREAD_MIN_INTERVAL_MS)) {
            retireDeviceCapabilityKey(deviceId, agentKind, true);
            return;
          }
          if (expiryRereadAt.size >= 256) expiryRereadAt.clear();
          expiryRereadAt.set(key, now);
          cache.delete(key);
          displayCache.delete(key);
          expiry.forget(key);
          inflight.delete(key);
          const expiredGen = deviceGen.get(deviceId) ?? 0;
          queueMicrotask(() => {
            if (cache.has(key) || (deviceGen.get(deviceId) ?? 0) !== expiredGen) return;
            notifyRemoteCapabilities(deviceId, agentKind, { status: 'loading' });
            void fetchCapabilities(agentKind, deviceId).catch(() => undefined);
          });
        })) {
          cache.delete(key);
          displayCache.delete(key);
          throw new Error('[MODEL_VISIBILITY_NOT_READY] Agent capabilities snapshot expired');
        }
        noteRoutedCatalogSuccess(ticket);
        cache.set(key, caps);
        if (deviceId) displayCache.set(key, caps);
        inflight.delete(key);
        if (deviceId) {
          notifyRemoteCapabilities(deviceId, agentKind, { status: 'ready', capabilities: caps });
          if ((cached || parseModelCatalogKey(deviceId)) && readProviderMetadataContinuity(value)?.stale) {
            unchecked.add(caps);
            recheckWhenRecovered(deviceId, agentKind);
          } else unchecked.delete(caps);
        } else {
          notifyLocalCapabilities(agentKind, caps);
        }
      } else if (!deviceId) {
        const current = cache.get(key);
        if (current) return current;
        if (localSnapshotRevision !== startLocalSnapshotRevision) return null;
        const newer = inflight.get(key);
        if (newer) return newer;
        cache.set(key, caps);
        notifyLocalCapabilities(agentKind, caps);
        return caps;
      }
      return caps;
    })
    .catch((e) => {
      if (isCurrent()) {
        inflight.delete(key);
        if (deviceId) {
          const message = e instanceof Error ? e.message : String(e);
          if (!isTemporaryCatalogFailure(message)) {
            cache.delete(key);
            displayCache.delete(key);
          } else if (cached && getCachedCapabilities(agentKind, deviceId) === cached) {
            recheckWhenRecovered(deviceId, agentKind);
            return cached;
          }
          notifyRemoteCapabilities(deviceId, agentKind, {
            status: 'error',
            error: message,
          });
        }
        throw e;
      }
      if (deviceId) return null;
      throw e;
    });
  requestRef.promise = p;
  inflight.set(key, p);
  return p;
}

export interface UseAgentCapabilitiesResult {
  capabilities: AgentCapabilities | null;
  loading: boolean;
  error: string | null;
}

function getRetainedCapabilities(
  agentKind: AgentKind,
  deviceId?: string,
): AgentCapabilities | null {
  const key = cacheKey(agentKind, deviceId);
  if (!deviceId) return cache.get(key) ?? null;
  return expiry.valid(key) ? (cache.get(key) ?? displayCache.get(key) ?? null) : null;
}

export function useAgentCapabilities(
  agentKind: AgentKind | null | undefined,
  deviceId?: string,
): UseAgentCapabilitiesResult {
  const selectedKey = agentKind ? cacheKey(agentKind, deviceId) : null;
  const initialFresh = agentKind ? getCachedCapabilities(agentKind, deviceId) : null;
  const initialCapabilities = initialFresh ?? (
    agentKind ? getRetainedCapabilities(agentKind, deviceId) : null
  );
  const [ownerKey, setOwnerKey] = useState<CacheKey | null>(
    initialCapabilities ? selectedKey : null,
  );
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(
    initialCapabilities,
  );
  const [loading, setLoading] = useState(() => selectedKey !== null && !initialFresh);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!agentKind) return undefined;
    const key = cacheKey(agentKind, deviceId);
    let cancelled = false;
    const applyRemoteEvent = (event: DeviceCapabilitiesEvent): void => {
      if (cancelled) return;
      if (event.status === 'stale') {
        setOwnerKey(key);
        setLoading(false);
        setError(null);
        return;
      }
      if (event.status === 'loading') {
        if (!event.retainDisplaySnapshot) setCapabilities(null);
        setOwnerKey(key);
        setLoading(true);
        setError(null);
        return;
      }
      if (event.status === 'error') {
        const recoverable = isTemporaryCatalogFailure(event.error);
        setOwnerKey(key);
        if (event.clearDisplay || !recoverable) setCapabilities(null);
        setLoading(false);
        setError(event.error);
        return;
      }
      setOwnerKey(key);
      setCapabilities(event.capabilities);
      setLoading(false);
      setError(null);
    };
    if (deviceId) {
      const unsubscribe = subscribeDeviceCapabilities(deviceId, agentKind, applyRemoteEvent);
      return () => {
        cancelled = true;
        unsubscribe();
      };
    }
    const applySnapshot = (caps: AgentCapabilities | null): void => {
      setOwnerKey(key);
      setCapabilities(caps);
      setLoading(false);
      setError(null);
    };
    const onRefresh = (refreshedAgent: AgentKind, caps: AgentCapabilities | null): void => {
      if (refreshedAgent !== agentKind) return;
      applySnapshot(caps);
    };
    localListeners.add(onRefresh);
    return () => {
      localListeners.delete(onRefresh);
    };
  }, [agentKind, deviceId]);

  useEffect(() => {
    if (!agentKind) {
      setOwnerKey(null);
      setCapabilities(null);
      setLoading(false);
      setError(null);
      return;
    }
    const key = cacheKey(agentKind, deviceId);
    const cached = getCachedCapabilities(agentKind, deviceId);
    if (cached) {
      setOwnerKey(key);
      setCapabilities(cached);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    const retained = deviceId ? getRetainedCapabilities(agentKind, deviceId) : null;
    setOwnerKey(key);
    setCapabilities(retained);
    setLoading(true);
    setError(null);
    const remoteGeneration = deviceId ? (deviceGen.get(deviceId) ?? 0) : null;
    fetchCapabilities(agentKind, deviceId)
      .then((caps) => {
        if (cancelled || deviceId || caps === null) return;
        setCapabilities(caps);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        if (deviceId && (deviceGen.get(deviceId) ?? 0) !== remoteGeneration) return;
        const message = e instanceof Error ? e.message : String(e);
        if (deviceId && !isTemporaryCatalogFailure(message)) setCapabilities(null);
        setError(message);
      })
      .finally(() => {
        if (cancelled) return;
        if (deviceId && (deviceGen.get(deviceId) ?? 0) !== remoteGeneration) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agentKind, deviceId]);

  const ownsSelection = ownerKey === selectedKey;
  const syncCached = !ownsSelection && agentKind ? getCachedCapabilities(agentKind, deviceId) : null;
  const syncRetained =
    !ownsSelection && agentKind && !syncCached
      ? getRetainedCapabilities(agentKind, deviceId)
      : null;
  return {
    capabilities: ownsSelection ? capabilities : (syncCached ?? syncRetained),
    loading: selectedKey !== null && (ownsSelection ? loading : !syncCached),
    error: ownsSelection ? error : null,
  };
}

export function getCachedCapabilities(
  agentKind: AgentKind,
  deviceId?: string,
): AgentCapabilities | null {
  const key = cacheKey(agentKind, deviceId);
  return expiry.valid(key) ? cache.get(key) ?? null : null;
}

function getLocalWorkerHostCapabilities(): AgentCapabilities | null {
  for (const agent of ALL_AGENT_KINDS) {
    const capabilities = getCachedCapabilities(agent);
    if (capabilities?.supportsOrcaWorkerProject !== undefined) return capabilities;
  }
  return null;
}

export function useCachedLocalWorkerHostCapabilities(enabled: boolean): AgentCapabilities | null {
  const getSnapshot = () => enabled ? getLocalWorkerHostCapabilities() : null;
  return useSyncExternalStore(subscribeLocalCapabilities, getSnapshot, getSnapshot);
}

export async function prefetchDeviceCapabilities(
  deviceId: string,
  agents: readonly AgentKind[] = ALL_AGENT_KINDS,
  options?: { background?: boolean },
): Promise<void> {
  await Promise.allSettled(agents.map((agent) => fetchCapabilities(agent, deviceId, options?.background)));
}

export function evictControlledDeviceCapabilities(
  taskDeviceId: string,
  recovered?: ReadonlySet<string>,
  options?: { keepIdle?: boolean; error?: string },
): void {
  const devices = new Set([...cache.keys(), ...displayCache.keys(), ...inflight.keys(), ...remoteListeners.keys()]
    .map(key => key.slice(0, key.lastIndexOf(':'))));
  for (const key of devices) {
    if (parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId && !recovered?.has(key)) {
      evictDeviceCapabilities(key, options);
    }
  }
}

export function getMountedControlledDeviceCapabilityTargets(taskDeviceId: string): string[] {
  const devices = new Set([...remoteListeners.keys()].map(key => key.slice(0, key.lastIndexOf(':'))));
  return [...devices].filter(key => parseModelCatalogKey(key)?.taskDeviceId === taskDeviceId);
}

export function getCachedControlledDeviceCapabilityTargets(taskDeviceId: string): string[] {
  const devices = new Set<string>();
  for (const key of cache.keys()) {
    if (!expiry.valid(key)) continue;
    const deviceKey = key.slice(0, key.lastIndexOf(':'));
    if (parseModelCatalogKey(deviceKey)?.taskDeviceId === taskDeviceId) devices.add(deviceKey);
  }
  return [...devices];
}

export function hasDeviceCapabilitiesCachedOrInflight(deviceId: string): boolean {
  return ALL_AGENT_KINDS.some((agentKind) => {
    const k = cacheKey(agentKind, deviceId);
    return inflight.has(k) || cache.has(k) || displayCache.has(k);
  });
}

export function evictDeviceCapabilities(
  deviceId: string,
  options?: {
    retainDisplaySnapshot?: boolean;
    directOnly?: boolean;
    keepIdle?: boolean;
    keepCached?: ReadonlySet<string>;
    skipRoutedKeys?: ReadonlySet<string>;
    error?: string;
    routedScope?: 'all' | 'task';
  },
): void {
  const routedScope = options?.routedScope ?? 'all';
  if (!options?.directOnly) {
    if (!parseModelCatalogKey(deviceId)) {
      routedTaskCapabilityGenerations.set(deviceId, (routedTaskCapabilityGenerations.get(deviceId) ?? 0) + 1);
      if (routedScope === 'all') {
        routedAgentCapabilityGenerations.set(deviceId, (routedAgentCapabilityGenerations.get(deviceId) ?? 0) + 1);
      }
    }
    const scopedDevices = new Set([
      ...cache.keys(),
      ...displayCache.keys(),
      ...inflight.keys(),
      ...remoteListeners.keys(),
    ].map(key => key.slice(0, key.lastIndexOf(':'))));
    for (const key of scopedDevices) {
      const route = parseModelCatalogKey(key);
      if (
        route
        && (routedScope === 'task'
          ? route.taskDeviceId === deviceId
          : route.taskDeviceId === deviceId || route.agentDeviceId === deviceId)
      ) {
        if (options?.skipRoutedKeys?.has(key)) continue;
        evictDeviceCapabilities(key, options);
      }
    }
  }
  const retainedKinds = new Set<AgentKind>();
  const keptKinds = new Set<AgentKind>();
  for (const agentKind of ALL_AGENT_KINDS) {
    const k = cacheKey(agentKind, deviceId);
    const kept = options?.keepCached?.has(deviceId) ? getCachedCapabilities(agentKind, deviceId) : null;
    if (kept) {
      unchecked.add(kept);
      keptKinds.add(agentKind);
    } else cache.delete(k);
    inflight.delete(k);
    if (!options?.retainDisplaySnapshot) {
      displayCache.delete(k);
      expiry.forget(k);
    } else {
      expiry.retain(k);
      if (options.keepIdle && displayCache.has(k) && expiry.valid(k)) retainedKinds.add(agentKind);
    }
  }
  deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
  for (const agentKind of ALL_AGENT_KINDS) {
    if (keptKinds.has(agentKind)) continue;
    const event: DeviceCapabilitiesEvent = options?.keepIdle
      ? retainedKinds.has(agentKind)
        ? { status: 'stale' }
        : {
            status: 'error',
            error: options.error ?? MODEL_CATALOG_TARGET_OFFLINE,
            ...(!options.retainDisplaySnapshot ? { clearDisplay: true as const } : {}),
          }
      : {
          status: 'loading',
          ...(options?.retainDisplaySnapshot ? { retainDisplaySnapshot: true } : {}),
        };
    notifyRemoteCapabilities(deviceId, agentKind, event);
  }
}

const routedTaskCapabilityGenerations = new Map<string, number>();
const routedAgentCapabilityGenerations = new Map<string, number>();

export function getRoutedCapabilityGeneration(deviceId: string): number {
  return routedTaskCapabilityGenerations.get(deviceId) ?? 0;
}

export function getRoutedAgentCapabilityGeneration(deviceId: string): number {
  return routedAgentCapabilityGenerations.get(deviceId) ?? 0;
}

export function evictAllRemoteCapabilities(options?: { keepIdle?: boolean }): void {
  const devices = new Set(deviceGen.keys());
  for (const key of [...cache.keys(), ...displayCache.keys(), ...inflight.keys(), ...remoteListeners.keys()]) {
    const deviceId = key.slice(0, key.lastIndexOf(':'));
    if (deviceId !== 'local') devices.add(deviceId);
  }
  for (const deviceId of devices) evictDeviceCapabilities(deviceId, options);
}

export type LocalCapabilitiesSnapshot = ReadonlyArray<readonly [AgentKind, AgentCapabilities]>;

export function beginLocalCapabilitiesRefresh(): number {
  localGen += 1;
  for (const agent of ALL_AGENT_KINDS) {
    inflight.delete(cacheKey(agent));
  }
  return localGen;
}

export async function loadLocalCapabilitiesSnapshot(): Promise<LocalCapabilitiesSnapshot> {
  const api = getMakerApi();
  if (!api) throw new Error('maker IPC not available');
  const available = new Set(await api.listAvailableAgents());
  const agents = ALL_AGENT_KINDS.filter((agent) => available.has(agent));
  const results = await Promise.allSettled(
    agents.map(async (agent): Promise<readonly [AgentKind, AgentCapabilities] | null> => {
      try {
        return [agent, await api.getCapabilities(agent)] as const;
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : typeof error === 'object' && error !== null && 'message' in error
              ? String(error.message)
              : String(error);
        if (agent !== 'pi' || !message.includes("Agent 'pi' is not registered")) throw error;
        log.warn('optional Pi capabilities unavailable; continuing with core agents:', error);
        return null;
      }
    }),
  );
  const entries = results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  return entries.filter(
    (entry): entry is readonly [AgentKind, AgentCapabilities] => entry !== null,
  );
}

export function isLocalCapabilitiesRefreshCurrent(generation: number): boolean {
  return localGen === generation;
}

export function commitLocalCapabilitiesSnapshot(
  generation: number,
  entries: LocalCapabilitiesSnapshot,
): boolean {
  if (!isLocalCapabilitiesRefreshCurrent(generation)) return false;
  localSnapshotRevision += 1;
  const snapshot = new Map(entries);
  for (const agent of ALL_AGENT_KINDS) {
    const caps = snapshot.get(agent) ?? null;
    if (caps) cache.set(cacheKey(agent), caps);
    else cache.delete(cacheKey(agent));
  }
  for (const agent of ALL_AGENT_KINDS) notifyLocalCapabilities(agent, snapshot.get(agent) ?? null);
  return true;
}

export async function refreshLocalCapabilities(): Promise<void> {
  const generation = beginLocalCapabilitiesRefresh();
  try {
    commitLocalCapabilitiesSnapshot(generation, await loadLocalCapabilitiesSnapshot());
  } catch (err) {
    if (isLocalCapabilitiesRefreshCurrent(generation)) {
      log.warn('refreshLocalCapabilities failed:', err);
    }
  }
}

export async function preloadAllCapabilities(): Promise<void> {
  const load = () => Promise.all(ALL_AGENT_KINDS.map((agent) => fetchCapabilities(agent)));

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await load();
      return;
    } catch (err) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
      } else {
        log.warn('preloadAllCapabilities failed after 3 attempts:', err);
      }
    }
  }
}
