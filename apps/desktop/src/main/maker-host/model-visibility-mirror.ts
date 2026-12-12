import type { ProviderPickerModel } from '@cindy/device-link';
import type { AgentKind, ProviderView } from '@cindy/model-providers';

import { createIpcError } from '../../shared/ipc-errors.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

type VisibilityMap = Record<string, boolean>;

export interface ProviderPickerVisibilityScope {
  deferredProviderIds: readonly string[];
  retainedModel?: ProviderPickerModel;
}

let mirror: VisibilityMap = {};
let strict = true;
let ready = false;
const readinessWaiters = new Set<(error?: Error) => void>();

function notReady(): Error {
  return createIpcError('MODEL_VISIBILITY_NOT_READY', 'current account model preferences have not synchronized');
}

export function waitForModelVisibilityMirror(timeoutMs = 5000): Promise<void> {
  if (ready) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      readinessWaiters.delete(finish);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(notReady()), timeoutMs);
    readinessWaiters.add(finish);
  });
}
let followCatalogKeys = new Set<string>();

function keyOf(agent: AgentKind, providerId: string, modelId: string): string {
  return `${agent}:${providerId}:${modelId}`;
}

export function setModelVisibilityMirror(raw: unknown, policy?: unknown): boolean {
  const candidate = policy as { fallback?: unknown; followCatalogKeys?: unknown; pending?: unknown } | undefined;
  if (candidate?.pending === true) {
    if (!ready) return false;
    clearModelVisibilityMirror();
    return true;
  }
  const wasReady = ready;
  const nextStrict = candidate?.fallback === false;
  const nextFollow = new Set<string>(nextStrict && Array.isArray(candidate?.followCatalogKeys)
    ? candidate.followCatalogKeys.filter((key): key is string => typeof key === 'string') : []);
  const policyChanged = strict !== nextStrict || followCatalogKeys.size !== nextFollow.size
    || [...followCatalogKeys].some((key) => !nextFollow.has(key));
  const next: VisibilityMap = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k && typeof v === 'boolean') next[k] = v;
    }
  }

  const currentKeys = Object.keys(mirror);
  const nextKeys = Object.keys(next);
  if (
    wasReady && !policyChanged && currentKeys.length === nextKeys.length
    && currentKeys.every((key) => mirror[key] === next[key])
  ) {
    return false;
  }

  mirror = next;
  ready = true;
  for (const finish of readinessWaiters) finish();
  strict = nextStrict;
  followCatalogKeys = nextFollow;
  return true;
}

export function syncModelVisibilityMirror(
  raw: unknown,
  onChanged: () => void,
  policy?: unknown,
): boolean {
  if (!setModelVisibilityMirror(raw, policy)) return false;
  onChanged();
  return true;
}

export function syncModelVisibilityMirrorForOwner(
  raw: unknown,
  requestedOwner: unknown,
  activeOwner: DataOwnerPushStamp,
  boundaryPending: boolean,
  onChanged: () => void,
  policy?: unknown,
): boolean {
  if (
    boundaryPending
    || !isDataOwnerPushStamp(requestedOwner)
    || requestedOwner.dataOwnerId !== activeOwner.dataOwnerId
    || requestedOwner.ownerGeneration !== activeOwner.ownerGeneration
  ) {
    return false;
  }
  return syncModelVisibilityMirror(raw, onChanged, policy);
}

export function getModelVisibilityOverride(
  agent: AgentKind,
  providerId: string,
  modelId: string,
): boolean | undefined {
  if (!ready) throw notReady();
  const key = keyOf(agent, providerId, modelId);
  return mirror[key] ?? (strict && !followCatalogKeys.has(key) ? false : undefined);
}

export function getModelVisibilityMirrorSnapshot(providers: readonly ProviderView[] = [], allowPending = false, pickerScope?: ProviderPickerVisibilityScope): Record<string, boolean> {
  if (!ready && allowPending) return {};
  if (!ready) throw notReady();
  if (pickerScope?.retainedModel) {
    const { agent, providerId, modelId } = pickerScope.retainedModel;
    const offered = new Set(providers.filter(p => p.models[agent]?.some(m => m.id === modelId)).map(p => p.id));
    const snapshot: VisibilityMap = {};
    for (const id of new Set([...pickerScope.deferredProviderIds, ...offered])) {
      if (providerId !== null && providerId !== id) continue;
      const key = keyOf(agent, id, modelId);
      const value = offered.has(id) ? getModelVisibilityOverride(agent, id, modelId) : mirror[key];
      if (value !== undefined) snapshot[key] = value;
    }
    return snapshot;
  }
  const snapshot: VisibilityMap = { ...mirror };
  if (pickerScope?.deferredProviderIds.length) {
    const deferred = new Set(pickerScope.deferredProviderIds);
    for (const key of Object.keys(snapshot)) {
      const start = key.indexOf(':') + 1;
      for (let end = key.indexOf(':', start); end !== -1; end = key.indexOf(':', end + 1)) {
        if (deferred.has(key.slice(start, end))) { delete snapshot[key]; break; }
      }
    }
  }
  for (const provider of providers) {
    for (const agent of provider.agents) {
      for (const model of provider.models[agent] ?? []) {
        const value = getModelVisibilityOverride(agent, provider.id, model.id);
        if (value !== undefined) snapshot[keyOf(agent, provider.id, model.id)] = value;
      }
    }
    const mediaAgent = provider.agents[0] ?? 'claude-code';
    for (const model of [...(provider.imageModels ?? []), ...(provider.videoModels ?? []),
      ...(pickerScope ? [...(provider.audioModels ?? []), ...(provider.embeddingModels ?? [])] : [])]) {
      const value = getModelVisibilityOverride(mediaAgent, provider.id, model.id);
      if (value !== undefined) snapshot[keyOf(mediaAgent, provider.id, model.id)] = value;
    }
  }
  return snapshot;
}

export function clearModelVisibilityMirror(): void {
  mirror = {};
  ready = false;
  for (const finish of readinessWaiters) finish(notReady());
  strict = true;
  followCatalogKeys = new Set();
}

export function __resetModelVisibilityMirrorForTest(): void {
  clearModelVisibilityMirror();
}
