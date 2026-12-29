import { createHash } from 'node:crypto';
import { CATALOG_SOURCE_PUSH_CHANNELS, MetadataContinuityReader, PROVIDER_GROUP_REMOTE_CHANNEL, PROVIDER_SHARE_GROUP_STATUS_REQUEST, parseProviderSharePeer,
  readProviderMetadataContinuity,
  PROVIDER_METADATA_TRUST_MS, REMOTE_CATALOG_FRESH_MS,
  type Envelope, type InvokeResultPayload, type MetadataContinuityScope } from '@cindy/device-link';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createLogger } from '../logger.js';
import {
  isProviderMetadataCapabilityRefusal,
  isProviderMetadataDenial,
  isProviderMetadataNotReady,
  isTemporaryProviderMetadataFailure,
} from './providerMetadataFailureCore.js';

export { isTemporaryProviderMetadataFailure };
import {
  CONTROLLED_MODEL_CATALOG_CHANNEL,
  CONTROLLED_MODEL_CATALOG_CHANGED,
  MODEL_CATALOG_READ_CHANNELS,
  isLiveShareCatalogRead,
  modelCatalogKey,
  parseModelCatalogKey,
} from '../../shared/controlledModelCatalog.js';

import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

const log = createLogger('device-link:metadata');
const READ_CHANNELS = new Set<string>(MODEL_CATALOG_READ_CHANNELS);
const FRESH_WINDOW_CHANNELS = new Set<string>([
  'maker:provider:list', 'maker:get-capabilities', 'maker:list-available-agents',
]);

interface ResolvedMetadataRead {
  target: string;
  hostTarget?: string;
  channel: string;
  freshEligible: boolean;
  liveShareCatalog?: boolean;
}

function isShareGroupStatusRead(channel: string, args: unknown[]): boolean {
  if (channel !== 'maker:provider:list' || args.length !== 1) return false;
  const options = args[0];
  return !!options && typeof options === 'object' && !Array.isArray(options)
    && (options as Record<string, unknown>)[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true;
}

function resolveMetadataRead(target: string, channel: string, args: unknown[]): ResolvedMetadataRead | null {
  if (READ_CHANNELS.has(channel)) {
    return {
      target,
      channel,
      freshEligible: FRESH_WINDOW_CHANNELS.has(channel) && !isShareGroupStatusRead(channel, args),
    };
  }
  if (channel === PROVIDER_GROUP_REMOTE_CHANNEL && args.length === 1
    && !!args[0] && typeof args[0] === 'object' && (args[0] as { action?: unknown }).action === 'view') {
    return { target, channel, freshEligible: false };
  }
  if (channel === CONTROLLED_MODEL_CATALOG_CHANNEL && args.length === 1
    && !!args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    const request = args[0] as { op?: unknown; agentDeviceId?: unknown; channel?: unknown; args?: unknown };
    if (request.op !== 'read'
      || typeof request.agentDeviceId !== 'string' || request.agentDeviceId.length === 0
      || typeof request.channel !== 'string' || !READ_CHANNELS.has(request.channel)
      || !Array.isArray(request.args)) {
      return null;
    }
    const liveShareCatalog = isProviderShareAgentDeviceId(request.agentDeviceId)
      && isLiveShareCatalogRead(request.channel, request.args);
    const routedTarget = modelCatalogKey(request.agentDeviceId, target);
    if (!routedTarget || routedTarget === request.agentDeviceId) return null;
    return {
      target: routedTarget,
      hostTarget: target,
      channel: request.channel,
      freshEligible: !liveShareCatalog && FRESH_WINDOW_CHANNELS.has(request.channel)
        && !isShareGroupStatusRead(request.channel, request.args),
      liveShareCatalog,
    };
  }
  return null;
}

function sourceDeviceId(peer: string): string {
  const share = parseProviderSharePeer(peer);
  return share?.role === 'host' ? `share:${share.shareId}` : peer;
}

class ProviderMetadataFailureError extends Error {
  readonly code: string;
  readonly payload: Extract<InvokeResultPayload, { ok: false }>;
  constructor(payload: Extract<InvokeResultPayload, { ok: false }>) {
    super(payload.error.message);
    this.name = 'ProviderMetadataFailureError';
    this.code = payload.error.code;
    this.payload = payload;
  }
}

function retireAfterFailure(capturedScope: MetadataContinuityScope, error: unknown): void {
  if (isTemporaryProviderMetadataFailure(error)
    || isProviderMetadataCapabilityRefusal(error)
    || isProviderMetadataNotReady(error)) return;
  reader.invalidate(capturedScope);
}

const reader = new MetadataContinuityReader({
  retryable: error => error instanceof ProviderMetadataReconnectedError
    || (!isProviderMetadataBudgetExpired(error) && isTemporaryProviderMetadataFailure(error)),
});
const directoryDenialListeners = new Set<() => void>();
let directoryDenialGeneration = 0;
export function onProviderDirectoryDenied(listener: () => void): () => void {
  directoryDenialListeners.add(listener);
  return () => { directoryDenialListeners.delete(listener); };
}
const directoryReader = new MetadataContinuityReader({
  retryable: isTemporaryProviderMetadataFailure,
  onDenied: (_resource, error) => {
    if (!isProviderMetadataDenial(error)) return;
    directoryDenialGeneration += 1;
    directoryReader.clear();
    for (const listener of directoryDenialListeners) {
      try { listener(); } catch { }
    }
  },
});
let generation = 0;
const TARGET_GENERATION_CAP = 1024;
interface TargetGeneration { permission: number; denial: number; source: number; routedSource: number; connection: number }
const targetGenerations = new Map<string, TargetGeneration>();
function ensureTargetGeneration(target: string): TargetGeneration | undefined {
  const existing = targetGenerations.get(target);
  if (existing !== undefined) return existing;
  if (targetGenerations.size >= TARGET_GENERATION_CAP) return undefined;
  const initial = { permission: 0, denial: 0, source: 0, routedSource: 0, connection: 0 };
  targetGenerations.set(target, initial);
  return initial;
}
let directoryGeneration = 0;
const denialListeners = new Set<(target: string) => void>();
export function onProviderMetadataDenied(listener: (target: string) => void): () => void {
  denialListeners.add(listener);
  return () => { denialListeners.delete(listener); };
}

interface LiveFenceMeta {
  key: string;
  target: string;
  hostTarget?: string;
  owner: string;
  endpoint: string;
  generation: number;
}
interface LiveFence {
  meta: LiveFenceMeta;
  invalidated: boolean;
  active: number;
}
type LiveOnlyScope = MetadataContinuityScope & {
  liveOnly?: true;
  liveFence?: LiveFenceMeta;
};
const PROVIDER_METADATA_SOURCE_CHANGE_CHANNELS = CATALOG_SOURCE_PUSH_CHANNELS;

export function handleProviderMetadataSourcePush(env: Envelope): boolean {
  if (env.kind !== 'push' || !env.src) return false;
  const payload = env.payload as { channel?: unknown } | undefined;
  if (!payload || typeof payload.channel !== 'string' || !PROVIDER_METADATA_SOURCE_CHANGE_CHANNELS.has(payload.channel)) return false;
  if (readProviderMetadataContinuity((env.payload as { payload?: unknown }).payload)?.remainingMs === 0) {
    invalidateProviderMetadataContinuity(env.src);
    if (payload.channel !== CONTROLLED_MODEL_CATALOG_CHANGED) {
      const sourceId = sourceDeviceId(env.src);
      for (const target of [...targetGenerations.keys()]) {
        if (parseModelCatalogKey(target)?.agentDeviceId === sourceId) invalidateProviderMetadataContinuity(target);
      }
    }
    return true;
  }
  if (payload.channel === CONTROLLED_MODEL_CATALOG_CHANGED) {
    invalidateLiveFences(env.src, { routedOnly: true });
    const current = targetGenerations.get(env.src);
    if (current) targetGenerations.set(env.src, { ...current, routedSource: current.routedSource + 1 });
    clearRoutedDenialsForHost(env.src);
    return true;
  }
  invalidateLiveFences(env.src);
  const current = targetGenerations.get(env.src);
  if (current) targetGenerations.set(env.src, { ...current, source: current.source + 1 });
  clearTargetDenials(env.src);
  if (payload.channel === 'maker:provider:changed' || payload.channel === 'maker:agents:changed') {
    const sourceId = sourceDeviceId(env.src);
    for (const [target, gen] of [...targetGenerations.entries()]) {
      if (parseModelCatalogKey(target)?.agentDeviceId !== sourceId) continue;
      invalidateLiveFences(target);
      targetGenerations.set(target, { ...gen, source: gen.source + 1 });
      clearTargetDenials(target);
    }
  }
  return true;
}

export function expireProviderMetadataFreshness(deviceId?: string, uninterruptedDeviceIds: readonly string[] = []): void {
  const sourceId = deviceId === undefined ? undefined : sourceDeviceId(deviceId);
  for (const [target, current] of [...targetGenerations]) {
    const route = parseModelCatalogKey(target);
    if (deviceId !== undefined && target !== deviceId && route?.agentDeviceId !== sourceId) continue;
    if (uninterruptedDeviceIds.includes(route?.taskDeviceId ?? target)) continue;
    invalidateLiveFences(target);
    targetGenerations.set(target, { ...current, connection: current.connection + 1 });
  }
}

const LIVE_FENCE_LIMIT = 256;
const liveFences = new Map<string, LiveFence>();

function beginLiveFence(meta: LiveFenceMeta): LiveFence {
  let fence = liveFences.get(meta.key);
  if (fence?.invalidated) fence = undefined;
  if (!fence) {
    if (liveFences.size >= LIVE_FENCE_LIMIT) {
      throw Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] metadata live-read fence is full'),
        { code: 'REMOTE_AGENT_UNAVAILABLE' });
    }
    fence = { meta, invalidated: false, active: 0 };
    liveFences.set(meta.key, fence);
  }
  fence.active += 1;
  return fence;
}

function endLiveFence(fence: LiveFence): void {
  fence.active -= 1;
  if (fence.active === 0 && liveFences.get(fence.meta.key) === fence) liveFences.delete(fence.meta.key);
}

function invalidateLiveFences(target: string, options?: { routedOnly?: boolean }): void {
  const owner = activeOwnerScopeKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const epoch = generation;
  for (const fence of liveFences.values()) {
    const matchesTarget = options?.routedOnly
      ? fence.meta.hostTarget === target
      : fence.meta.target === target || fence.meta.hostTarget === target;
    if (matchesTarget && fence.meta.owner === owner
      && fence.meta.endpoint === endpoint && fence.meta.generation === epoch) fence.invalidated = true;
  }
}

function invalidateAllLiveFences(): void {
  for (const fence of liveFences.values()) fence.invalidated = true;
}

const DENIAL_RESOURCES_PER_TARGET = 64;
const DENIAL_REGISTERED_TARGET_LIMIT = TARGET_GENERATION_CAP;
const DENIAL_LIVE_TARGET_LIMIT = 256;
interface DenialEpisode { target: string; resources: Set<string>; overflow: boolean; rearmed: Map<string, true>; visible: boolean }
const deniedMetadataTargets = new Map<string, DenialEpisode>();
const deniedLiveMetadataTargets = new Map<string, DenialEpisode>();
function denialTargetKey(target: string): string {
  return JSON.stringify([activeOwnerScopeKey(), getClientEndpoint('deviceLinkApiBaseUrl'), generation, target]);
}
function denialMapFor(target: string): Map<string, DenialEpisode> {
  return targetGenerations.has(target) ? deniedMetadataTargets : deniedLiveMetadataTargets;
}
function denialMarked(target: string, resource: string): boolean {
  const state = denialMapFor(target).get(denialTargetKey(target));
  if (state === undefined) return false;
  if (state.visible) return false;
  return !state.rearmed.has(resource) && (state.overflow || state.resources.has(resource));
}
function liveFenceActive(state: DenialEpisode, owner: string, endpoint: string, epoch: number): boolean {
  for (const fence of liveFences.values()) {
    if (fence.meta.target === state.target && fence.meta.owner === owner
      && fence.meta.endpoint === endpoint && fence.meta.generation === epoch
      && !fence.invalidated) return true;
  }
  return false;
}
function evictOldestLiveTarget(): boolean {
  const owner = activeOwnerScopeKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const epoch = generation;
  for (const [key, state] of deniedLiveMetadataTargets) {
    if (!liveFenceActive(state, owner, endpoint, epoch)) {
      deniedLiveMetadataTargets.delete(key);
      return true;
    }
  }
  return false;
}
function markDenial(target: string, resource: string): boolean {
  const key = denialTargetKey(target);
  const registered = targetGenerations.has(target);
  const map = registered ? deniedMetadataTargets : deniedLiveMetadataTargets;
  let state = map.get(key);
  if (!state) {
    if (registered) {
      if (map.size >= DENIAL_REGISTERED_TARGET_LIMIT) return false;
    } else if (map.size >= DENIAL_LIVE_TARGET_LIMIT) {
      if (!evictOldestLiveTarget()) return false;
    }
    state = { target, resources: new Set(), overflow: false, rearmed: new Map(), visible: false };
    map.set(key, state);
  }
  if (state.visible) {
    state.visible = false;
    state.rearmed.delete(resource);
    if (!state.resources.has(resource)) {
      if (state.resources.size < DENIAL_RESOURCES_PER_TARGET) state.resources.add(resource);
      else state.overflow = true;
    }
    map.delete(key); map.set(key, state);
    return true;
  }
  if (state.rearmed.has(resource)) {
    state.rearmed.delete(resource);
    if (state.resources.size < DENIAL_RESOURCES_PER_TARGET) state.resources.add(resource);
    else state.overflow = true;
    map.delete(key); map.set(key, state);
    return true;
  }
  if (state.resources.has(resource) || state.overflow) {
    map.delete(key); map.set(key, state);
    return true;
  }
  if (state.resources.size >= DENIAL_RESOURCES_PER_TARGET) {
    state.overflow = true;
    map.delete(key); map.set(key, state);
    return true;
  }
  state.resources.add(resource);
  map.delete(key); map.set(key, state);
  return true;
}
function hasVisibleMetadataState(channel: string, value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as { providers?: unknown; members?: unknown; config?: unknown };
  if (channel === 'maker:provider:list') {
    return Array.isArray(row.providers) && row.providers.length > 0;
  }
  if (channel === PROVIDER_GROUP_REMOTE_CHANNEL) {
    return (Array.isArray(row.members) && row.members.length > 0)
      || (row.config !== undefined && row.config !== null);
  }
  if (channel === 'maker:get-capabilities' || channel === 'maker:agent:status') {
    return Object.keys(row).some(key => key !== 'providerContinuity');
  }
  return false;
}
function clearDenialMark(target: string, resource: string, channel: string, value: unknown): void {
  const key = denialTargetKey(target);
  for (const map of [deniedMetadataTargets, deniedLiveMetadataTargets]) {
    const state = map.get(key);
    if (!state) continue;
    state.resources.delete(resource);
    state.rearmed.delete(resource);
    if (hasVisibleMetadataState(channel, value)) state.visible = true;
    if (state.overflow) {
      state.rearmed.set(resource, true);
      while (state.rearmed.size > DENIAL_RESOURCES_PER_TARGET) {
        const oldest = state.rearmed.keys().next().value;
        if (oldest === undefined) break;
        state.rearmed.delete(oldest);
      }
    }
    if (!state.overflow && !state.visible && state.resources.size === 0) map.delete(key);
  }
}
function clearTargetDenials(target: string): void {
  const key = denialTargetKey(target);
  deniedMetadataTargets.delete(key);
  deniedLiveMetadataTargets.delete(key);
}
function clearRoutedDenialsForHost(hostTarget: string): void {
  for (const map of [deniedMetadataTargets, deniedLiveMetadataTargets]) {
    for (const [key, state] of [...map.entries()]) {
      if (parseModelCatalogKey(state.target)?.taskDeviceId === hostTarget && denialTargetKey(state.target) === key) {
        map.delete(key);
      }
    }
  }
}
function fenceTarget(target: string, denied = false): void {
  invalidateLiveFences(target);
  const current = targetGenerations.get(target);
  if (current !== undefined) targetGenerations.set(target, { ...current,
    permission: current.permission + 1, denial: current.denial + (denied ? 1 : 0) });
}


class ProviderMetadataBudgetExpiredError extends Error {
  readonly code = 'MODEL_VISIBILITY_NOT_READY';
  constructor() {
    super('[MODEL_VISIBILITY_NOT_READY] Provider directory snapshot expired');
    this.name = 'ProviderMetadataBudgetExpiredError';
  }
}
class ProviderMetadataReconnectedError extends Error {
  constructor() {
    super('Metadata scope changed');
    this.name = 'ProviderMetadataReconnectedError';
  }
}
function isProviderMetadataBudgetExpired(error: unknown): boolean {
  return error instanceof ProviderMetadataBudgetExpiredError;
}

function notifyTargetDenial(target: string, resource: string, crossedReconnect = false): void {
  const duplicate = denialMarked(target, resource);
  fenceTarget(target, true);
  const marked = markDenial(target, resource);
  if (!crossedReconnect && (!marked || duplicate)) return;
  for (const listener of denialListeners) {
    try { listener(target); } catch { }
  }
}

export function invalidateProviderMetadataContinuity(
  target?: string,
  options?: { keepDenialNotifications?: boolean },
): void {
  if (target !== undefined) {
    fenceTarget(target);
    if (!options?.keepDenialNotifications) {
      clearTargetDenials(target);
      clearRoutedDenialsForHost(target);
    }
    return;
  }
  generation++;
  targetGenerations.clear();
  deniedMetadataTargets.clear();
  deniedLiveMetadataTargets.clear();
  reader.clear();
  directoryReader.clear();
  invalidateAllLiveFences();
}

function scope(
  allowed: () => boolean = () => true,
  target?: string,
  options?: { liveFallback?: boolean; ignoreSourceChanges?: boolean; ignoreReconnects?: boolean; hostTarget?: string },
): LiveOnlyScope {
  const owner = activeOwnerScopeKey();
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  const epoch = generation;
  const hostTarget = options?.hostTarget;
  const scopeCurrent = (targetCurrent: boolean) => !isAppSessionBoundaryPending()
    && activeOwnerScopeKey() === owner
    && getClientEndpoint('deviceLinkApiBaseUrl') === endpoint && generation === epoch
    && targetCurrent && allowed();
  const hostEpoch = hostTarget === undefined ? undefined : ensureTargetGeneration(hostTarget);
  const targetEpoch = target === undefined ? undefined : ensureTargetGeneration(target);
  if ((hostTarget !== undefined && hostEpoch === undefined)
    || (target !== undefined && targetEpoch === undefined)) {
    if (options?.liveFallback) {
      const key = JSON.stringify([owner, endpoint, epoch, hostTarget ?? null, target, 'capacity-live']);
      return { key, current: () => scopeCurrent(true), signalingAvailable: () => true, validForMs: 0,
        liveOnly: true, liveFence: { key, target: target ?? hostTarget!, ...(hostTarget ? { hostTarget } : {}),
          owner, endpoint, generation: epoch } };
    }
    return { key: JSON.stringify([owner, endpoint, epoch, hostTarget ?? null, target, 'capacity']),
      current: () => false, signalingAvailable: () => true };
  }
  const connectionRevision = () => (target === undefined ? 0 : targetGenerations.get(target)?.connection ?? 0)
    + (hostTarget === undefined ? 0 : targetGenerations.get(hostTarget)?.connection ?? 0);
  const revision = connectionRevision();
  return {
    revision,
    key: hostTarget === undefined
      ? JSON.stringify([owner, endpoint, epoch, target, targetEpoch ? { permission: targetEpoch.permission, source: targetEpoch.source } : undefined])
      : JSON.stringify([owner, endpoint, epoch, hostTarget, hostEpoch?.permission, hostEpoch?.routedSource, target, targetEpoch ? { permission: targetEpoch.permission, source: targetEpoch.source } : undefined]),
    current: () => scopeCurrent(
      (hostTarget === undefined
        || (targetGenerations.get(hostTarget)?.permission === hostEpoch?.permission
          && (options?.ignoreSourceChanges || targetGenerations.get(hostTarget)?.routedSource === hostEpoch?.routedSource)))
      && (target === undefined
        || (targetGenerations.get(target)?.permission === targetEpoch?.permission
          && (options?.ignoreSourceChanges || targetGenerations.get(target)?.source === targetEpoch?.source)))
      && (options?.ignoreReconnects || connectionRevision() === revision),
    ),
    signalingAvailable: () => true,
  };
}

export async function readProviderDirectoryContinuity<T>(request: () => Promise<T>) {
  return directoryReader.read({ ...directoryScope(), joinPending: false }, 'device-directory', request);
}

export function invalidateProviderDirectoryContinuity(): void {
  directoryGeneration += 1;
  directoryReader.invalidate(scope(), 'device-directory');
}

export function providerDirectoryGeneration(): number { return directoryGeneration; }

function directoryRemainingTrustMs(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return PROVIDER_METADATA_TRUST_MS;
  const rememberedUntilMs = (value as { rememberedUntilMs?: unknown }).rememberedUntilMs;
  if (typeof rememberedUntilMs === 'number' && Number.isFinite(rememberedUntilMs)) {
    return Math.max(0, rememberedUntilMs - Date.now());
  }
  return PROVIDER_METADATA_TRUST_MS;
}

function directoryScope(): MetadataContinuityScope {
  const base = scope();
  const captured = directoryGeneration;
  const capturedDenial = directoryDenialGeneration;
  return { ...base, current: () => base.current() && captured === directoryGeneration
    && capturedDenial === directoryDenialGeneration,
  remainingTrustMs: directoryRemainingTrustMs };
}

export function captureProviderMetadataContinuityScope(target: string): () => boolean {
  return scope(() => true, target, { ignoreReconnects: true }).current;
}

export interface ProviderMetadataReadOptions {
  ownFreshness?: true;
  waitForRefresh?: true;
}

export async function invokeProviderMetadataContinuity(
  target: string, channel: string, args: unknown[], request: () => Promise<InvokeResultPayload>,
  allowed: () => boolean = () => true,
  options?: ProviderMetadataReadOptions,
): Promise<InvokeResultPayload> {
  const resolved = resolveMetadataRead(target, channel, args);
  if (!resolved) return request();
  const permissionScope = scope(allowed, resolved.target, {
    ignoreSourceChanges: true,
    ignoreReconnects: true,
    ...(resolved.hostTarget ? { hostTarget: resolved.hostTarget } : {}),
  });
  const sourceVersion = () => ({
    source: targetGenerations.get(resolved.target)?.source,
    hostRoutedSource: resolved.hostTarget ? targetGenerations.get(resolved.hostTarget)?.routedSource : undefined,
  });
  const connectionVersion = () => (targetGenerations.get(resolved.target)?.connection ?? 0)
    + (resolved.hostTarget ? targetGenerations.get(resolved.hostTarget)?.connection ?? 0 : 0);
  const captured = scopeFacts(resolved.target, resolved.hostTarget);
  let sourceReplaced = false;
  for (;;) {
    const originalSource = sourceVersion();
    const originalConnection = connectionVersion();
    try {
      return await readProviderMetadataOnce(target, channel, args, resolved, request, allowed, options);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Metadata scope changed') throw error;
      const latestSource = sourceVersion();
      const sourceChanged = latestSource.source !== originalSource.source
        || latestSource.hostRoutedSource !== originalSource.hostRoutedSource;
      const reconnected = connectionVersion() !== originalConnection;
      if (!permissionScope.current() || (sourceChanged ? sourceReplaced : !reconnected)) {
        logScopeChange(resolved.target, resolved.channel, captured, allowed, resolved.hostTarget);
        throw error;
      }
      sourceReplaced ||= sourceChanged;
    }
  }
}

interface ScopeFacts {
  owner: string;
  endpoint: unknown;
  generation: number;
  permission?: number;
  denial?: number;
  source?: number;
  hostPermission?: number;
  hostDenial?: number;
  hostRoutedSource?: number;
}
function scopeFacts(target: string, hostTarget?: string): ScopeFacts {
  const epoch = targetGenerations.get(target);
  const hostEpoch = hostTarget ? targetGenerations.get(hostTarget) : undefined;
  return {
    owner: activeOwnerScopeKey(),
    endpoint: getClientEndpoint('deviceLinkApiBaseUrl'),
    generation,
    permission: epoch?.permission,
    denial: epoch?.denial,
    source: epoch?.source,
    ...(hostTarget ? { hostPermission: hostEpoch?.permission, hostDenial: hostEpoch?.denial, hostRoutedSource: hostEpoch?.routedSource } : {}),
  };
}
export type MetadataScopeChangeCode =
  | 'METADATA_SCOPE_ACCOUNT'
  | 'METADATA_SCOPE_HOST_DENIED'
  | 'METADATA_SCOPE_TARGET_DENIED'
  | 'METADATA_SCOPE_HOST_FENCE'
  | 'METADATA_SCOPE_TARGET_FENCE'
  | 'METADATA_SCOPE_LOCAL_ACCESS'
  | 'METADATA_SCOPE_ROUTED_SOURCE'
  | 'METADATA_SCOPE_SOURCE'
  | 'METADATA_SCOPE_OTHER';
const scopeChangeCodes = new WeakMap<object, MetadataScopeChangeCode>();
export function metadataScopeChangeCode(error: unknown): MetadataScopeChangeCode | undefined {
  if (!(error instanceof Error) || error.message !== 'Metadata scope changed') return undefined;
  return scopeChangeCodes.get(error) ?? 'METADATA_SCOPE_OTHER';
}
function captureScopeFacts(target: string, hostTarget?: string): ScopeFacts | undefined {
  try { return scopeFacts(target, hostTarget); } catch { return undefined; }
}
function noteScopeChangeCode(
  error: unknown, before: ScopeFacts | undefined, target: string, allowed: () => boolean, hostTarget?: string,
): void {
  try {
    if (!before || !(error instanceof Error) || error.message !== 'Metadata scope changed' || scopeChangeCodes.has(error)) return;
    scopeChangeCodes.set(error, scopeChangeCodeSince(before, target, allowed, hostTarget));
  } catch { }
}
function scopeChangeCodeSince(
  before: ScopeFacts, target: string, allowed: () => boolean, hostTarget?: string,
): MetadataScopeChangeCode {
  const after = scopeFacts(target, hostTarget);
  const locallyAllowed = (): boolean => {
    try { return allowed(); } catch { return false; }
  };
  return isAppSessionBoundaryPending() || after.owner !== before.owner
    || after.endpoint !== before.endpoint || after.generation !== before.generation ? 'METADATA_SCOPE_ACCOUNT'
    : after.hostDenial !== before.hostDenial ? 'METADATA_SCOPE_HOST_DENIED'
    : after.denial !== before.denial ? 'METADATA_SCOPE_TARGET_DENIED'
    : after.hostPermission !== before.hostPermission ? 'METADATA_SCOPE_HOST_FENCE'
    : after.permission !== before.permission ? 'METADATA_SCOPE_TARGET_FENCE'
    : !locallyAllowed() ? 'METADATA_SCOPE_LOCAL_ACCESS'
    : after.hostRoutedSource !== before.hostRoutedSource ? 'METADATA_SCOPE_ROUTED_SOURCE'
    : after.source !== before.source ? 'METADATA_SCOPE_SOURCE'
    : 'METADATA_SCOPE_OTHER';
}
const scopeLogAt = new Map<string, number>();
function logScopeChange(...args: Parameters<typeof writeScopeChangeLog>): void {
  try { writeScopeChangeLog(...args); } catch { }
}
function writeScopeChangeLog(
  target: string,
  channel: string,
  before: ScopeFacts,
  allowed: () => boolean,
  hostTarget?: string,
): void {
  const now = Date.now();
  if (now - (scopeLogAt.get(target) ?? 0) < 60_000) return;
  if (scopeLogAt.size >= 256) scopeLogAt.clear();
  scopeLogAt.set(target, now);
  const after = scopeFacts(target, hostTarget);
  let allowedNow: boolean | 'threw';
  try { allowedNow = allowed(); } catch { allowedNow = 'threw'; }
  const changed = [
    isAppSessionBoundaryPending() && 'session-boundary',
    after.owner !== before.owner && 'owner',
    after.endpoint !== before.endpoint && 'endpoint',
    after.generation !== before.generation && 'all-targets',
    (after.permission !== before.permission || after.hostPermission !== before.hostPermission) && 'target-fence',
    (after.source !== before.source || after.hostRoutedSource !== before.hostRoutedSource) && 'source',
    allowedNow !== true && 'local-precondition',
  ].filter(Boolean);
  log.debug(`metadata read fenced target=${target.slice(0, 8)} channel=${channel} by=${changed.join(',') || 'unknown'}`);
}

async function readProviderMetadataOnce(
  wireTarget: string,
  wireChannel: string,
  args: unknown[],
  resolved: ResolvedMetadataRead,
  request: () => Promise<InvokeResultPayload>,
  allowed: () => boolean,
  options?: ProviderMetadataReadOptions,
): Promise<InvokeResultPayload> {
  const { target, hostTarget, channel, freshEligible } = resolved;
  const resource = createHash('sha256').update(JSON.stringify([wireTarget, wireChannel, args])).digest('hex');
  const capturedScope = scope(allowed, target, {
    liveFallback: true,
    ...(hostTarget ? { hostTarget } : {}),
  });
  if (capturedScope.liveOnly) {
    const meta = capturedScope.liveFence;
    if (!meta) throw new Error('Metadata scope changed');
    const fence = beginLiveFence(meta);
    try {
      if (!capturedScope.current()) throw new Error('Metadata scope changed');
      let result: InvokeResultPayload;
      const requestedAt = { wall: Date.now(), mono: performance.now() };
      try {
        result = await request();
      } catch (error) {
        if (!capturedScope.current() || fence.invalidated) throw new Error('Metadata scope changed');
        if (isProviderMetadataDenial(error)) notifyTargetDenial(target, resource);
        throw error;
      }
      if (!capturedScope.current() || fence.invalidated) throw new Error('Metadata scope changed');
      if (!result.ok) {
        if (isProviderMetadataDenial(result.error)) notifyTargetDenial(target, resource);
        return result;
      }
      const value = result.result;
      const forwarded = value && typeof value === 'object' && !Array.isArray(value)
        ? readProviderMetadataContinuity(value) : undefined;
      if (forwarded && value && typeof value === 'object' && !Array.isArray(value)) {
        const remainingMs = Math.min(
          requestedAt.wall + forwarded.remainingMs - Date.now(),
          requestedAt.mono + forwarded.remainingMs - performance.now(),
        );
        if (remainingMs <= 0) {
          invalidateLiveFences(target);
          throw new ProviderMetadataBudgetExpiredError();
        }
        if (!forwarded.stale) clearDenialMark(target, resource, channel, value);
        return { ...result, result: { ...value, providerContinuity: {
          stale: forwarded.stale, remainingMs,
        } } };
      }
      clearDenialMark(target, resource, channel, value);
      return result;
    } finally {
      endLiveFence(fence);
    }
  }
  const authorizationScope = scope(allowed, target, {
    ignoreReconnects: true,
    ...(hostTarget ? { hostTarget } : {}),
  });
  const capturedFacts = captureScopeFacts(target, hostTarget);
  capturedScope.remainingTrustMs = (value: unknown): number => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
    return resolved.liveShareCatalog ? 0 : (readProviderMetadataContinuity(value)?.remainingMs ?? 0);
  };
  if (options?.waitForRefresh) capturedScope.waitForRefresh = true;
  else if (freshEligible && !options?.ownFreshness) capturedScope.freshForMs = REMOTE_CATALOG_FRESH_MS;
  try {
    const result = await reader.read(capturedScope, resource, async () => {
      try {
        const result = await request();
        if (!result.ok) {
          throw new ProviderMetadataFailureError(result);
        }
        const forwarded = readProviderMetadataContinuity(result.result);
        if (forwarded && forwarded.remainingMs <= 0) {
          throw new ProviderMetadataBudgetExpiredError();
        }
        if (forwarded && authorizationScope.current() && !capturedScope.current()) {
          throw new ProviderMetadataReconnectedError();
        }
        return result.result;
      } catch (error) {
        if (isProviderMetadataDenial(error) && authorizationScope.current()) {
          notifyTargetDenial(target, resource, !capturedScope.current());
        }
        throw error;
      }
    });
    const value = result.value;
    const forwarded = value && typeof value === 'object' && !Array.isArray(value)
      ? readProviderMetadataContinuity(value) : undefined;
    if (!result.stale) {
      if (!forwarded && value && typeof value === 'object' && !Array.isArray(value)) {
        reader.invalidate(capturedScope, resource);
      }
      if (!forwarded?.stale) clearDenialMark(target, resource, channel, value);
    }
    return { ok: true, result: forwarded && value && typeof value === 'object' && !Array.isArray(value)
      ? { ...value, providerContinuity: { stale: result.stale
        || (value as { providerContinuity?: { stale?: unknown } }).providerContinuity?.stale === true,
      remainingMs: result.remainingMs } } : value };
  } catch (error) {
    noteScopeChangeCode(error, capturedFacts, target, allowed, hostTarget);
    if (capturedScope.current() && !isProviderMetadataBudgetExpired(error)) retireAfterFailure(capturedScope, error);
    if (error instanceof ProviderMetadataFailureError) return error.payload;
    throw error;
  }
}
