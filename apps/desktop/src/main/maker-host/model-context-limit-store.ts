import path from 'node:path';

import type { AgentKind, Catalog } from '@cindy/model-providers';
import {
  DEFAULT_MODEL_COMPACTION_PCT,
  MAX_GLOBAL_COMPACTION_PCT,
  MAX_MODEL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
  modelCompactionTarget,
  type ModelContextLimitView,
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
  /** Marks explicit model 90% entries; unmarked legacy 90% meant inherit. */
  explicitDefaultCompaction?: Record<string, true>;
  globalCompactionPct?: number;
}

const DEFAULTS: ModelContextLimitPrefs = { limits: {} };

export function modelContextLimitKey(
  agent: AgentKind,
  providerId: string,
  modelId: string,
): string {
  return `${agent}:${providerId}:${modelId}`;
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
  const explicitDefaults = isSettingsRecord(input.explicitDefaultCompaction) ? input.explicitDefaultCompaction : {};
  const compactionPcts = Object.fromEntries(
    Object.entries(input.compactionPcts ?? {})
      .filter(
        ([key, value]) =>
          key &&
          Number.isInteger(value) &&
          value >= MIN_MODEL_COMPACTION_PCT &&
          value <= MAX_MODEL_COMPACTION_PCT &&
          (value !== DEFAULT_MODEL_COMPACTION_PCT || explicitDefaults[key] === true),
      )
      .slice(0, MAX_ENTRIES),
  );
  const explicitDefaultCompaction = markExplicitDefaultCompaction(compactionPcts);
  const global = input.globalCompactionPct;
  const hasGlobalOverride = typeof global === 'number'
    && Number.isInteger(global)
    && global >= MIN_MODEL_COMPACTION_PCT
    && global <= MAX_GLOBAL_COMPACTION_PCT
    && global !== DEFAULT_MODEL_COMPACTION_PCT;
  return {
    limits: sanitizeLimits(input.limits),
    ...(Object.keys(compactionPcts).length ? { compactionPcts } : {}),
    ...(Object.keys(explicitDefaultCompaction).length ? { explicitDefaultCompaction } : {}),
    ...(hasGlobalOverride ? { globalCompactionPct: global } : {}),
  };
}

function markExplicitDefaultCompaction(compactionPcts: Record<string, number>): Record<string, true> {
  return Object.fromEntries(
    Object.entries(compactionPcts)
      .filter(([, value]) => value === DEFAULT_MODEL_COMPACTION_PCT)
      .map(([key]) => [key, true as const]),
  );
}

/** Persist explicit 90 markers with their values in the same atomic patch. */
function compactionPatch(compactionPcts: Record<string, number>) {
  return { compactionPcts, explicitDefaultCompaction: markExplicitDefaultCompaction(compactionPcts) };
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

export function readModelContextLimits(): Record<string, number> {
  return readPrefs().limits;
}

export function readModelCompactionPct(providerId: string, modelId: string): number | null {
export function readModelCompactionPct(providerId: string, modelId: string): number | null {
  const pct = readPrefs().compactionPcts?.[JSON.stringify([providerId, modelId])] ?? null;
  return pct === DEFAULT_MODEL_COMPACTION_PCT ? null : pct;
}

export function readGlobalModelCompactionPct(): number | null {
  return readPrefs().globalCompactionPct ?? null;
}

function globalCompactionPolicy(pct: number | undefined): { pct: number; source: 'global' | 'default' } {
  return pct === undefined
    ? { pct: DEFAULT_MODEL_COMPACTION_PCT, source: 'default' }
    : { pct, source: 'global' };
}

export function readGlobalModelCompactionPolicy() {
  return globalCompactionPolicy(readPrefs().globalCompactionPct);
}

export function readModelCompactionPolicy(
  target: { providerId: string; modelId: string } | null,
): NonNullable<ModelContextLimitView['compaction']> {
  const prefs = readPrefs();
  const custom = target ? prefs.compactionPcts?.[JSON.stringify([target.providerId, target.modelId])] : undefined;
  return custom === undefined
    ? { ...globalCompactionPolicy(prefs.globalCompactionPct), isCustomized: false }
    : { pct: custom, source: 'custom', isCustomized: true };
}

function dropCachedStore(): void {
  store = createStore(() => ownerScopedUserDataPath('model-context-limit-prefs.json'));
}

export function stageProviderModelCompactionClear(providerId: string): () => boolean {
  const filePath = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const ownerStore = createStore(() => filePath);
  const previous = ownerStore.read().compactionPcts ?? {};
  const prefix = `[${JSON.stringify(providerId)},`;
  const removed = Object.fromEntries(Object.entries(previous).filter(([key]) => key.startsWith(prefix)));
  if (Object.keys(removed).length === 0) return () => true;
  ownerStore.writePatch(compactionPatch(
    Object.fromEntries(Object.entries(previous).filter(([key]) => !key.startsWith(prefix))),
  ));
  dropCachedStore();
  return () => {
    try {
      const rollbackStore = createStore(() => filePath);
      const current = { ...rollbackStore.read().compactionPcts };
      for (const [key, value] of Object.entries(removed)) current[key] ??= value;
      rollbackStore.writePatch(compactionPatch(current));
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
): number {
  const provider = catalog.providers.find((entry) => entry.id === providerId);
  const target = provider ? modelCompactionTarget(provider, agent, modelId) : null;
  return readModelCompactionPolicy(target).pct;
}

export async function writeGlobalModelCompactionWithRefresh(
  pct: number | null,
  refresh: () => Promise<void>,
  refreshAfterRollback: () => Promise<void>,
): Promise<void> {
  if (
    pct !== null &&
    (!Number.isInteger(pct) || pct < MIN_MODEL_COMPACTION_PCT || pct > MAX_GLOBAL_COMPACTION_PCT)
  ) throw new Error('invalid global compaction percentage');
  const filePath = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const previous = readGlobalModelCompactionPct();
  const desired = pct === DEFAULT_MODEL_COMPACTION_PCT ? null : pct;
  store.writePatch({ globalCompactionPct: desired ?? undefined });
  try {
    await refresh();
  } catch (error) {
    const originalStore = createStore(() => filePath);
    try {
      if ((originalStore.read().globalCompactionPct ?? null) === desired)
        originalStore.writePatch({ globalCompactionPct: previous ?? undefined });
    } finally {
      dropCachedStore();
    }
    if (ownerScopedUserDataPath('model-context-limit-prefs.json') === filePath) {
      try {
        await refreshAfterRollback();
      } catch {
        /* The saved policy is restored; surface the original failure. */
      }
    }
    throw error;
  }
}

export async function writeModelCompactionWithRefresh(
  targets: readonly { providerId: string; modelId: string }[],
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
    const key = JSON.stringify([target.providerId, target.modelId]);
    if (desired === null) delete next[key];
    else next[key] = desired;
  }
  if (Object.keys(next).length > MAX_ENTRIES)
    throw new Error('compaction preference capacity exceeded');
  store.writePatch(compactionPatch(next));
  try {
    await refresh();
  } catch (error) {
    const originalStore = createStore(() => filePath);
    const restored = { ...originalStore.read().compactionPcts };
    for (const target of targets) {
      const key = JSON.stringify([target.providerId, target.modelId]);
      if ((restored[key] ?? null) !== desired) continue;
      if (previous[key] === undefined) delete restored[key];
      else restored[key] = previous[key];
    }
    originalStore.writePatch(compactionPatch(restored));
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
): number | null {
  if (!providerId || !modelId) return null;
  return readPrefs().limits[modelContextLimitKey(agent, providerId, modelId)] ?? null;
}

export function isModelContextLimitCustomized(
  agent: AgentKind,
  providerId: string,
  modelId: string,
): boolean {
  if (!providerId || !modelId) return false;
  return modelContextLimitKey(agent, providerId, modelId) in readPrefs().limits;
}

export function writeModelContextLimit(
  agent: AgentKind,
  providerId: string,
  modelId: string,
  limit: number | null,
): number | null {
  return writeModelContextLimits([{ agent, providerId, modelId }], limit);
}

export function writeModelContextLimits(
  targets: readonly { agent: AgentKind; providerId: string; modelId: string }[],
  limit: number | null,
): number | null {
  const next = limit === null ? null : clampLimit(limit);
  if (limit !== null && next === null) throw new Error('invalid context limit');
  store.invalidateIfChanged();
  const limits = { ...store.read().limits };
  for (const target of targets) {
    if (!target.providerId || !target.modelId) throw new Error('invalid context target');
    const key = modelContextLimitKey(target.agent, target.providerId, target.modelId);
    if (next === null) delete limits[key];
    else limits[key] = next;
  }
  if (Object.keys(limits).length > MAX_ENTRIES) throw new Error('context limit capacity exceeded');
  store.writePatch({ limits });
  return next;
}

export async function writeModelContextLimitsWithRefresh(
  targets: readonly { agent: AgentKind; providerId: string; modelId: string }[],
  limit: number | null,
  refresh: () => Promise<void>,
  refreshAfterRollback?: () => Promise<void>,
): Promise<void> {
  const filePath = ownerScopedUserDataPath('model-context-limit-prefs.json');
  const previous = { ...readModelContextLimits() };
  const written = writeModelContextLimits(targets, limit);
  try {
    await refresh();
  } catch (error) {
    const originalStore = createStore(() => filePath);
    const limits = { ...originalStore.read().limits };
    for (const target of targets) {
      const key = modelContextLimitKey(target.agent, target.providerId, target.modelId);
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
