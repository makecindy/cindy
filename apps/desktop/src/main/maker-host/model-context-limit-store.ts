import path from 'node:path';

import type { AgentKind, Catalog } from '@cindy/model-providers';
import {
  MAX_MODEL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
  modelCompactionTarget,
} from '../../shared/modelContextLimit.js';

import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import { inspectSettingsJson, isSettingsRecord } from './inspect-settings-json.js';

const log = desktopMakerLogger.child('model-context-limit');

const MIN_LIMIT_TOKENS = 1_000;
const MAX_LIMIT_TOKENS = 100_000_000;
const MAX_ENTRIES = 4096;

export interface ModelContextLimitPrefs {
  limits: Record<string, number>;
  compactionPcts?: Record<string, number>;
}

const DEFAULTS: ModelContextLimitPrefs = { limits: {} };

const REMOTE_SCOPE_PREFIX = 'remote:';

export function modelContextLimitKey(
  agent: AgentKind,
  providerId: string,
  modelId: string,
  agentDeviceId?: string | null,
): string {
  const scope = typeof agentDeviceId === 'string' && agentDeviceId.trim().length > 0
    ? agentDeviceId.trim()
    : null;
  return scope
    ? `${REMOTE_SCOPE_PREFIX}${encodeURIComponent(scope)}:${agent}:${providerId}:${modelId}`
    : `${agent}:${providerId}:${modelId}`;
}

function modelCompactionKey(
  providerId: string,
  modelId: string,
  agentDeviceId?: string | null,
): string {
  const scope = typeof agentDeviceId === 'string' && agentDeviceId.trim().length > 0
    ? agentDeviceId.trim()
    : null;
  return scope
    ? JSON.stringify([`${REMOTE_SCOPE_PREFIX}${scope}`, providerId, modelId])
    : JSON.stringify([providerId, modelId]);
}

function clampLimit(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_LIMIT_TOKENS) return null;
  return Math.min(MAX_LIMIT_TOKENS, rounded);
}

function sanitizeLimits(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    let kept = 0;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!key) continue;
      const limit = clampLimit(value);
      if (limit === null) continue;
      if (kept >= MAX_ENTRIES) {
        log.warn('model context limit prefs truncated at hard cap on read', { cap: MAX_ENTRIES });
        break;
      }
      out[key] = limit;
      kept += 1;
    }
  }
  return out;
}

function normalize(raw: unknown): ModelContextLimitPrefs {
  if (!raw || typeof raw !== 'object') return { limits: {} };
  const input = raw as ModelContextLimitPrefs;
  const compactionPcts = Object.fromEntries(
    Object.entries(input.compactionPcts ?? {})
      .filter(
        ([key, value]) =>
          key &&
          Number.isInteger(value) &&
          value >= MIN_MODEL_COMPACTION_PCT &&
          value <= MAX_MODEL_COMPACTION_PCT,
      )
      .slice(0, MAX_ENTRIES),
  );
  return {
    limits: sanitizeLimits(input.limits),
    ...(Object.keys(compactionPcts).length ? { compactionPcts } : {}),
  };
}

const createStore = (filePath: () => string) =>
  createOverrideSettingsFile<ModelContextLimitPrefs>({
    filePath,
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'model-context-limit',
    maxBytes: 1_048_576,
    preserveUnreadableFile: true,
  });

let store = createStore(() => ownerScopedUserDataPath('model-context-limit-prefs.json'));

function readPrefs(): ModelContextLimitPrefs {
  store.invalidateIfChanged();
  return store.read();
}

export function inspectModelContextLimits(ownerRoot: string) {
  return inspectSettingsJson(path.join(ownerRoot, 'model-context-limit-prefs.json'), (raw) => {
    if (raw.limits !== undefined && (!isSettingsRecord(raw.limits) || Object.keys(raw.limits).length > MAX_ENTRIES ||
      Object.entries(raw.limits).some(([key, value]) => !key || clampLimit(value) === null))) throw new Error('invalid limits');
    const value = normalize(raw);
    if (isSettingsRecord(raw.limits) && Object.keys(raw.limits).length !== Object.keys(value.limits).length) throw new Error('unrepresentable context key');
    return value;
  });
}

export function isRemoteModelContextLimitKey(key: string): boolean {
  return key.startsWith(REMOTE_SCOPE_PREFIX);
}

export function readModelContextLimits(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(readPrefs().limits).filter(([key]) => !isRemoteModelContextLimitKey(key)),
  );
}

export function readModelCompactionPct(
  providerId: string,
  modelId: string,
  agentDeviceId?: string | null,
): number | null {
  return readPrefs().compactionPcts?.[modelCompactionKey(providerId, modelId, agentDeviceId)] ?? null;
}

export function clearRemoteModelContextPrefs(agentDeviceId: string): void {
  const scope = agentDeviceId.trim();
  if (!scope) return;
  store.invalidateIfChanged();
  const current = store.read();
  const limitPrefix = `${REMOTE_SCOPE_PREFIX}${encodeURIComponent(scope)}:`;
  const compactionPrefix = `[${JSON.stringify(`${REMOTE_SCOPE_PREFIX}${scope}`)},`;
  const nextLimits = Object.fromEntries(
    Object.entries(current.limits).filter(([key]) => !key.startsWith(limitPrefix)),
  );
  const previousCompaction = current.compactionPcts ?? {};
  const nextCompaction = Object.fromEntries(
    Object.entries(previousCompaction).filter(([key]) => !key.startsWith(compactionPrefix)),
  );
  if (
    Object.keys(nextLimits).length === Object.keys(current.limits).length &&
    Object.keys(nextCompaction).length === Object.keys(previousCompaction).length
  ) {
    return;
  }
  store.writePatch({ limits: nextLimits, compactionPcts: nextCompaction });
}

function dropCachedStore(): void {
  store = createStore(() => ownerScopedUserDataPath('model-context-limit-prefs.json'));
}

export function stageProviderContextLimitsClear(providerId: string, remainingProviderIds: readonly string[]): () => boolean {
  const otherPrefixes = remainingProviderIds.filter(id => id !== providerId).map(id => id + ':');
  const file = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const pinned = createStore(() => file);
  const limits = { ...pinned.readStrict().limits };
  const prefixes = (['claude-code', 'codex', 'pi'] as const).map(agent => modelContextLimitKey(agent, providerId, ''));
  const removed: Record<string, number> = {};
  for (const [key, value] of Object.entries(limits)) {
    if (!prefixes.some(prefix => key.startsWith(prefix))) continue;
    const localId = key.slice(key.indexOf(':') + 1);
    if (otherPrefixes.some(prefix => localId.startsWith(prefix))) continue;
    removed[key] = value;
    delete limits[key];
  }
  if (!Object.keys(removed).length) return () => true;
  pinned.writePatch({ limits });
  dropCachedStore();
  return () => {
    try {
      pinned.writePatch({ limits: { ...removed, ...pinned.readStrict().limits } });
      dropCachedStore();
      return true;
    } catch {
      log.warn('restore provider context limits failed');
      return false;
    }
  };
}

export function stageProviderModelCompactionClear(providerId: string): () => boolean {
  const filePath = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const ownerStore = createStore(() => filePath);
  const previous = ownerStore.read().compactionPcts ?? {};
  const prefix = `[${JSON.stringify(providerId)},`;
  const removed = Object.fromEntries(Object.entries(previous).filter(([key]) => key.startsWith(prefix)));
  if (Object.keys(removed).length === 0) return () => true;
  ownerStore.writePatch({
    compactionPcts: Object.fromEntries(Object.entries(previous).filter(([key]) => !key.startsWith(prefix))),
  });
  dropCachedStore();
  return () => {
    try {
      const rollbackStore = createStore(() => filePath);
      const current = { ...rollbackStore.read().compactionPcts };
      for (const [key, value] of Object.entries(removed)) current[key] ??= value;
      rollbackStore.writePatch({ compactionPcts: current });
      dropCachedStore();
      return true;
    } catch (error) {
      log.warn('restore provider model compaction failed', {
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
}

export function resolveModelCompactionPct(
  catalog: Pick<Catalog, 'providers'>,
  agent: AgentKind,
  providerId: string | null | undefined,
  modelId: string,
  agentDeviceId?: string | null,
): number | null {
  if (typeof agentDeviceId === 'string' && agentDeviceId.trim().length > 0) {
    if (!providerId || !modelId) return null;
    return readModelCompactionPct(providerId, modelId, agentDeviceId);
  }
  const provider = catalog.providers.find((entry) => entry.id === providerId);
  const target = provider ? modelCompactionTarget(provider, agent, modelId) : null;
  return target ? readModelCompactionPct(target.providerId, target.modelId) : null;
}

export async function writeModelCompactionWithRefresh(
  targets: readonly { providerId: string; modelId: string; agentDeviceId?: string | null }[],
  pct: number | null,
  refresh: () => Promise<void>,
  refreshAfterRollback: () => Promise<void>,
): Promise<void> {
  if (
    pct !== null &&
    (!Number.isInteger(pct) ||
      pct < MIN_MODEL_COMPACTION_PCT ||
      pct > MAX_MODEL_COMPACTION_PCT)
  )
    throw new Error('invalid compaction percentage');
  const filePath = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const desired = pct;
  const previous = { ...readPrefs().compactionPcts };
  const next = { ...previous };
  for (const target of targets) {
    if (!target.providerId || !target.modelId) throw new Error('invalid compaction target');
    const key = modelCompactionKey(target.providerId, target.modelId, target.agentDeviceId);
    if (desired === null) delete next[key];
    else next[key] = desired;
  }
  if (Object.keys(next).length > MAX_ENTRIES)
    throw new Error('compaction preference capacity exceeded');
  store.writePatch({ compactionPcts: next });
  try {
    await refresh();
  } catch (error) {
    const originalStore = createStore(() => filePath);
    const restored = { ...originalStore.read().compactionPcts };
    for (const target of targets) {
      const key = modelCompactionKey(target.providerId, target.modelId, target.agentDeviceId);
      if ((restored[key] ?? null) !== desired) continue;
      if (previous[key] === undefined) delete restored[key];
      else restored[key] = previous[key];
    }
    originalStore.writePatch({ compactionPcts: restored });
    store = createStore(() => ownerScopedUserDataPath('model-context-limit-prefs.json'));
    if (ownerScopedUserDataPath('model-context-limit-prefs.json') === filePath) {
      try {
        await refreshAfterRollback();
      } catch {
      }
    }
    throw error;
  }
}

export function readModelContextLimit(
  agent: AgentKind,
  providerId: string,
  modelId: string,
  agentDeviceId?: string | null,
): number | null {
  if (!providerId || !modelId) return null;
  return readPrefs().limits[modelContextLimitKey(agent, providerId, modelId, agentDeviceId)] ?? null;
}

export function isModelContextLimitCustomized(
  agent: AgentKind,
  providerId: string,
  modelId: string,
  agentDeviceId?: string | null,
): boolean {
  if (!providerId || !modelId) return false;
  return modelContextLimitKey(agent, providerId, modelId, agentDeviceId) in readPrefs().limits;
}

export function writeModelContextLimit(
  agent: AgentKind,
  providerId: string,
  modelId: string,
  limit: number | null,
  agentDeviceId?: string | null,
): number | null {
  return writeModelContextLimits([{ agent, providerId, modelId, agentDeviceId }], limit);
}

export function exceedsModelContextLimitCapacity(limits: Record<string, number>): boolean {
  return Object.keys(limits).length > MAX_ENTRIES;
}

export function writeModelContextLimits(
  targets: readonly { agent: AgentKind; providerId: string; modelId: string; agentDeviceId?: string | null }[],
  limit: number | null,
): number | null {
  const next = limit === null ? null : clampLimit(limit);
  if (limit !== null && next === null) throw new Error('invalid context limit');
  store.invalidateIfChanged();
  const limits = { ...store.read().limits };
  for (const target of targets) {
    if (!target.providerId || !target.modelId) throw new Error('invalid context target');
    const key = modelContextLimitKey(target.agent, target.providerId, target.modelId, target.agentDeviceId);
    if (next === null) delete limits[key];
    else limits[key] = next;
  }
  if (exceedsModelContextLimitCapacity(limits)) throw new Error('context limit capacity exceeded');
  store.writePatch({ limits });
  return next;
}

export async function writeModelContextLimitsWithRefresh(
  targets: readonly { agent: AgentKind; providerId: string; modelId: string; agentDeviceId?: string | null }[],
  limit: number | null,
  refresh: () => Promise<void>,
  refreshAfterRollback?: () => Promise<void>,
): Promise<void> {
  const filePath = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const previous = { ...readPrefs().limits };
  const written = writeModelContextLimits(targets, limit);
  try {
    await refresh();
  } catch (error) {
    const originalStore = createStore(() => filePath);
    const limits = { ...originalStore.read().limits };
    for (const target of targets) {
      const key = modelContextLimitKey(target.agent, target.providerId, target.modelId, target.agentDeviceId);
      if ((limits[key] ?? null) !== written) continue;
      if (previous[key] === undefined) delete limits[key];
      else limits[key] = previous[key];
    }
    try {
      originalStore.writePatch({ limits });
    } finally {
      store = createStore(() => ownerScopedUserDataPath('model-context-limit-prefs.json'));
    }
    if (
      refreshAfterRollback &&
      ownerScopedUserDataPath('model-context-limit-prefs.json') === filePath
    ) {
      try {
        await refreshAfterRollback();
      } catch (refreshError) {
        log.warn('context limit rollback refresh failed', {
          error: refreshError instanceof Error ? refreshError.message : String(refreshError),
        });
      }
    }
    throw error;
  }
}

export function resetModelContextLimits(): void {
  store.invalidateIfChanged();
  store.writePatch({ limits: {} });
}

export const __testing = {
  MIN_LIMIT_TOKENS,
  MAX_LIMIT_TOKENS,
  MAX_ENTRIES,
  invalidate(): void {
    store.invalidateIfChanged();
    dropCachedStore();
  },
};

export function getHostModelContextStore() { return store; }
