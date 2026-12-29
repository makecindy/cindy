import { GHOST_HARNESS_MODEL_ID_MAX, GHOST_HARNESS_MODELS_MAX } from '@cindy/plugin-protocol';
import { normalizeModelSpeeds, type ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import { getDataOwnerLifetime, ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import {
  PLUGIN_ENGINE_EFFORTS,
  isPluginEngineEffort,
  pluginEngineKeyFromProviderId,
  type PluginEngineEffort,
  type PluginEngineReportedModelDetails,
} from '../../shared/pluginEngines.js';

export interface CachedPluginEngineModel {
  id: string;
  displayName: string;
  description?: string;
  group?: string;
  efforts?: PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
  speeds?: ModelSpeed[];
}

const MODELS_FILE = 'plugin-engine-models.json';
const MAX_HARNESSES = 32;
const MAX_TEXT = 200;
const MAX_REPORTED_CONTEXT_WINDOW = 4_000_000;

const harnessModels = new Map<string, CachedPluginEngineModel[]>();
const harnessResumeSupport = new Map<string, boolean>();
let harnessModelsFile: string | null = null;
const listeners = new Set<() => void>();
const detailsListeners = new Set<() => void>();
const liveDetails = new Map<string, Map<symbol, PluginEngineReportedModelDetails>>();
const handoffWindows = new Map<string, Map<string, number>>();
let reportedModelsOwner = -1;

function ensureReportedModelsOwner(owner = getDataOwnerLifetime()): void {
  if (owner !== reportedModelsOwner) {
    liveDetails.clear();
    handoffWindows.clear();
    reportedModelsOwner = owner;
  }
}

export function observePluginEngineContextWindow(providerId: string) {
  const owner = getDataOwnerLifetime();
  return (modelId: string, size: number): void => {
    if (getDataOwnerLifetime() !== owner || !modelId || modelId.length > GHOST_HARNESS_MODEL_ID_MAX
      || !Number.isSafeInteger(size) || size <= 0 || size > MAX_REPORTED_CONTEXT_WINDOW) return;
    ensureReportedModelsOwner(owner);
    const models = handoffWindows.get(providerId) ?? new Map<string, number>();
    if (models.get(modelId) === size) return;
    models.delete(modelId);
    models.set(modelId, size);
    if (models.size > GHOST_HARNESS_MODELS_MAX) models.delete(models.keys().next().value!);
    handoffWindows.delete(providerId);
    handoffWindows.set(providerId, models);
    if (handoffWindows.size > MAX_HARNESSES) handoffWindows.delete(handoffWindows.keys().next().value!);
  };
}

export function getPluginEngineHandoffWindow(providerId: string, modelId: string): number | null {
  ensureReportedModelsOwner();
  return handoffWindows.get(providerId)?.get(modelId) ?? null;
}

export function observePluginEngineModelDetails(providerId: string) {
  const owner = getDataOwnerLifetime();
  const session = Symbol();
  return (details: PluginEngineReportedModelDetails | undefined): void => {
    if (getDataOwnerLifetime() !== owner) return;
    if (details && details.modelId.length > GHOST_HARNESS_MODEL_ID_MAX) details = undefined;
    ensureReportedModelsOwner(owner);
    const reports = liveDetails.get(providerId);
    if (details) {
      const next = reports ?? new Map();
      next.delete(session);
      next.set(session, details);
      liveDetails.set(providerId, next);
    } else {
      if (!reports?.delete(session)) return;
      if (!reports.size) liveDetails.delete(providerId);
    }
    for (const listener of [...detailsListeners]) listener();
  };
}

export function onReportedPluginEngineModelDetailsChanged(listener: () => void): () => void {
  detailsListeners.add(listener);
  return () => detailsListeners.delete(listener);
}

export function getReportedPluginEngineModelDetails(providerId: string): PluginEngineReportedModelDetails[] {
  ensureReportedModelsOwner();
  const reports = liveDetails.get(providerId);
  if (!reports) return [];
  const byModel = new Map<string, PluginEngineReportedModelDetails>();
  for (const report of reports.values()) byModel.set(report.modelId, report);
  return [...byModel.values()];
}

function boundedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.slice(0, MAX_TEXT) : undefined;
}

export function toCachedModels(raw: unknown): CachedPluginEngineModel[] {
  if (!Array.isArray(raw)) return [];
  const models: CachedPluginEngineModel[] = [];
  for (const item of raw.slice(0, GHOST_HARNESS_MODELS_MAX)) {
    const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const { id } = record;
    if (typeof id !== 'string' || id.length > GHOST_HARNESS_MODEL_ID_MAX || !id.trim()) continue;
    const description = boundedText(record.description);
    const group = boundedText(record.group);
    const efforts = Array.isArray(record.efforts)
      ? PLUGIN_ENGINE_EFFORTS.filter((level) => (record.efforts as unknown[]).includes(level))
      : [];
    const defaultEffort = record.effortsUnknown !== true
      && record.defaultEffortUnknown !== true
      && isPluginEngineEffort(record.defaultEffort)
      && efforts.includes(record.defaultEffort)
      ? record.defaultEffort
      : undefined;
    const speeds = normalizeModelSpeeds(record.speeds);
    models.push({
      id,
      displayName: boundedText(record.displayName) ?? id.slice(0, MAX_TEXT),
      ...(description ? { description } : {}),
      ...(group ? { group } : {}),
      ...(efforts.length ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(speeds ? { speeds } : {}),
    });
  }
  return models;
}

function normalizeHarnessResumeKey(keyOrProviderId: string): string | null {
  const raw = keyOrProviderId.startsWith('acp-plugin:')
    ? pluginEngineKeyFromProviderId(keyOrProviderId)
    : keyOrProviderId.trim();
  if (!raw) return null;
  const normalized = raw.replace(/~[a-z0-9]{8}$/, '');
  return normalized.length > 0 && normalized.length <= MAX_TEXT ? normalized : null;
}

function load(): void {
  const file = ownerScopedUserDataPath(MODELS_FILE);
  if (harnessModelsFile === file) return;
  harnessModelsFile = file;
  harnessModels.clear();
  harnessResumeSupport.clear();
  try {
    const text = readAtomicFileSync(file);
    const parsed = text ? (JSON.parse(text) as { harnesses?: unknown; resumeSupport?: unknown }) : null;
    const entries = parsed?.harnesses && typeof parsed.harnesses === 'object' ? Object.entries(parsed.harnesses) : [];
    for (const [key, models] of entries.slice(0, MAX_HARNESSES)) {
      const list = toCachedModels(models);
      if (list.length) harnessModels.set(key, list);
    }
    const resumeEntries = parsed?.resumeSupport && typeof parsed.resumeSupport === 'object'
      ? Object.entries(parsed.resumeSupport as Record<string, unknown>)
      : [];
    for (const [key, supported] of resumeEntries.slice(0, MAX_HARNESSES)) {
      const normalized = normalizeHarnessResumeKey(key);
      if (normalized && typeof supported === 'boolean') harnessResumeSupport.set(normalized, supported);
    }
  } catch {
    harnessModels.clear();
    harnessResumeSupport.clear();
  }
}

function save(): void {
  if (!harnessModelsFile) return;
  try {
    const harnesses = Object.fromEntries([...harnessModels].slice(-MAX_HARNESSES));
    const resumeSupport = Object.fromEntries([...harnessResumeSupport].slice(-MAX_HARNESSES));
    atomicWriteFileSync(
      harnessModelsFile,
      JSON.stringify({
        version: 1,
        harnesses,
        ...(Object.keys(resumeSupport).length ? { resumeSupport } : {}),
      }),
    );
  } catch {
  }
}

export function rememberPluginHarnessResumeSupport(key: string, supported: boolean): void {
  const normalized = normalizeHarnessResumeKey(key);
  if (!normalized) return;
  load();
  if (harnessResumeSupport.get(normalized) === supported) return;
  harnessResumeSupport.delete(normalized);
  harnessResumeSupport.set(normalized, supported);
  if (harnessResumeSupport.size > MAX_HARNESSES) {
    harnessResumeSupport.delete(harnessResumeSupport.keys().next().value!);
  }
  save();
}

export function getPluginEngineResumeSupport(providerId: string): boolean | null {
  const normalized = normalizeHarnessResumeKey(providerId);
  if (!normalized) return null;
  load();
  const cached = harnessResumeSupport.get(normalized);
  return typeof cached === 'boolean' ? cached : null;
}

export function getCachedPluginHarnessModels(key: string): CachedPluginEngineModel[] {
  load();
  return harnessModels.get(key) ?? [];
}

export function hasCachedPluginAccountModels(accountKey: string): boolean {
  load();
  for (const key of harnessModels.keys()) {
    if (key.startsWith(`${accountKey}|`)) return true;
  }
  return false;
}

export function forgetPluginAccountModels(accountKey: string, keepKey?: string): void {
  load();
  let changed = false;
  for (const key of harnessModels.keys()) {
    if (key === keepKey || !key.startsWith(`${accountKey}|`)) continue;
    harnessModels.delete(key);
    changed = true;
  }
  if (changed) saveAndNotifyModelsChanged();
}

export function resetPluginHarnessModelCacheForTests(): void {
  harnessModels.clear();
  harnessResumeSupport.clear();
  harnessModelsFile = null;
  liveDetails.clear();
  handoffWindows.clear();
  reportedModelsOwner = -1;
  detailsListeners.clear();
  listeners.clear();
}

export function onPluginHarnessModelsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function withLastSeenSpeeds(
  next: CachedPluginEngineModel[],
  offered: unknown,
  previous: readonly CachedPluginEngineModel[] | undefined,
): CachedPluginEngineModel[] {
  if (!previous?.length || !Array.isArray(offered)) return next;
  const unknown = new Set(offered.flatMap((item) => item?.speedsUnknown === true ? [item.id] : []));
  return next.map((model) => {
    const speeds = unknown.has(model.id) ? previous.find((item) => item.id === model.id)?.speeds : undefined;
    return speeds ? { ...model, speeds: [...speeds] } : model;
  });
}

function withLastSeenEfforts(
  next: CachedPluginEngineModel[],
  offered: unknown,
  previous: readonly CachedPluginEngineModel[] | undefined,
): CachedPluginEngineModel[] {
  if (!previous?.length || !Array.isArray(offered)) return next;
  const unknownEfforts = new Set<string>();
  const unknownDefaults = new Set<string>();
  for (const item of offered) {
    const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    if (typeof record.id !== 'string') continue;
    if (record.effortsUnknown === true) unknownEfforts.add(record.id);
    if (record.defaultEffortUnknown === true) unknownDefaults.add(record.id);
  }
  return next.map((model) => {
    const seen = previous.find((item) => item.id === model.id);
    if (unknownEfforts.has(model.id)) {
      if (!seen?.efforts?.length) return model;
      const { efforts } = seen;
      const defaultEffort = isPluginEngineEffort(seen.defaultEffort) && efforts.includes(seen.defaultEffort)
        ? seen.defaultEffort
        : undefined;
      const { defaultEffort: _ignoredDefault, ...base } = model;
      return {
        ...base,
        efforts: [...efforts],
        ...(defaultEffort ? { defaultEffort } : {}),
      };
    }
    if (unknownDefaults.has(model.id)) {
      const defaultEffort = model.efforts?.length
        && isPluginEngineEffort(seen?.defaultEffort)
        && model.efforts.includes(seen.defaultEffort)
        ? seen.defaultEffort
        : undefined;
      const { defaultEffort: _ignoredDefault, ...base } = model;
      return {
        ...base,
        ...(defaultEffort ? { defaultEffort } : {}),
      };
    }
    return model;
  });
}

export function observePluginHarnessModels(key: string) {
  const owner = getDataOwnerLifetime();
  return (offered: unknown): void => {
    if (owner === getDataOwnerLifetime()) rememberPluginHarnessModels(key, offered);
  };
}

export function observePluginHarnessCapabilities(key: string) {
  const owner = getDataOwnerLifetime();
  const observeModels = observePluginHarnessModels(key);
  return (capabilities: { availableModels: unknown; availableModelsOmitted?: boolean }): void => {
    if (owner !== getDataOwnerLifetime() || capabilities.availableModelsOmitted === true) return;
    observeModels(capabilities.availableModels);
  };
}

export function rememberPluginHarnessModels(key: string, offered: unknown): void {
  load();
  const previous = harnessModels.get(key);
  const next = withLastSeenSpeeds(withLastSeenEfforts(toCachedModels(offered), offered, previous), offered, previous);
  if (JSON.stringify(previous ?? []) === JSON.stringify(next)) return;
  harnessModels.delete(key);
  if (next.length) harnessModels.set(key, next);
  saveAndNotifyModelsChanged();
}

function saveAndNotifyModelsChanged(): void {
  save();
  for (const listener of listeners) {
    try { listener(); } catch { }
  }
}
