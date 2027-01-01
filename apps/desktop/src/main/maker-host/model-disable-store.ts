import path from 'node:path';

import {
  isModelDisabled,
  modelDisableKey,
  type ModelDisableOverrides,
} from '@cindy/model-providers';

import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';
import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import { inspectSettingsJson, isSettingsRecord } from './inspect-settings-json.js';

const log = desktopMakerLogger.child('model-disable-store');

const providerDisableListeners = new Set<(providerId: string) => void>();

export function onProviderDisableChange(listener: (providerId: string) => void): () => void {
  providerDisableListeners.add(listener);
  return () => { providerDisableListeners.delete(listener); };
}

function notifyProviderDisableChange(providerId: string): void {
  for (const listener of providerDisableListeners) {
    try {
      listener(providerId);
    } catch {
      log.warn('provider disable observer failed', { providerId });
    }
  }
}

interface ModelAccessPrefs {
  disabledModels: Record<string, true>;
  disabledProviders: Record<string, true>;
  hiddenProviders: Record<string, true>;
}

const DEFAULTS: ModelAccessPrefs = { disabledModels: {}, disabledProviders: {}, hiddenProviders: {} };

const MAX_ENTRIES_PER_SECTION = 4096;

function sanitizeSection(raw: unknown): Record<string, true> {
  const out: Record<string, true> = {};
  if (raw && typeof raw === 'object') {
    let kept = 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!k || v !== true) continue;
      if (kept >= MAX_ENTRIES_PER_SECTION) {
        log.warn('model disable prefs section truncated at hard cap on read', {
          cap: MAX_ENTRIES_PER_SECTION,
        });
        break;
      }
      out[k] = true;
      kept += 1;
    }
  }
  return out;
}

function normalize(raw: unknown): ModelAccessPrefs {
  if (!raw || typeof raw !== 'object') return { disabledModels: {}, disabledProviders: {}, hiddenProviders: {} };
  return {
    disabledModels: sanitizeSection((raw as { disabledModels?: unknown }).disabledModels),
    disabledProviders: sanitizeSection((raw as { disabledProviders?: unknown }).disabledProviders),
    hiddenProviders: sanitizeSection((raw as { hiddenProviders?: unknown }).hiddenProviders),
  };
}

const store = createOverrideSettingsFile<ModelAccessPrefs>({
  filePath: () => ownerScopedUserDataPath('model-disable-prefs.json'),
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'model-disable',
});

export function inspectModelDisableOverrides(ownerRoot: string) {
  return inspectSettingsJson(path.join(ownerRoot, 'model-disable-prefs.json'), (raw) => {
    for (const key of ['disabledModels', 'disabledProviders']) {
      const section = raw[key];
      if (section === undefined) continue;
      if (!isSettingsRecord(section) || Object.keys(section).length > MAX_ENTRIES_PER_SECTION ||
        Object.entries(section).some(([id, value]) => !id || value !== true)) throw new Error('invalid disable overrides');
    }
    const value = normalize(raw);
    for (const key of ['disabledModels', 'disabledProviders'] as const) {
      if (isSettingsRecord(raw[key]) && Object.keys(raw[key]).length !== Object.keys(value[key]).length) throw new Error('unrepresentable disable key');
    }
    return value;
  });
}

export function readModelDisableOverrides(): ModelDisableOverrides {
  store.invalidateIfChanged();
  return store.read();
}

export function copyProviderDisableOverrides(
  sourceId: string,
  targetId: string,
  remappedModel?: { source: string; target: string },
): void {
  if (!sourceId || !targetId || sourceId === targetId) return;
  store.invalidateIfChanged();
  const current = store.read();
  const disabledModels = { ...current.disabledModels };
  const disabledProviders = { ...current.disabledProviders };
  const prefix = `${sourceId}:`;
  for (const key of Object.keys(current.disabledModels)) {
    if (!key.startsWith(prefix)) continue;
    const modelId = key.slice(prefix.length);
    const targetModelId = modelId === remappedModel?.source ? remappedModel.target : modelId;
    disabledModels[modelDisableKey(targetId, targetModelId)] = true;
  }
  if (current.disabledProviders[sourceId]) disabledProviders[targetId] = true;
  const hiddenProviders = { ...current.hiddenProviders };
  if (current.hiddenProviders[sourceId]) hiddenProviders[targetId] = true;
  if (Object.keys(disabledModels).length > MAX_ENTRIES_PER_SECTION
    || Object.keys(disabledProviders).length > MAX_ENTRIES_PER_SECTION
    || Object.keys(hiddenProviders).length > MAX_ENTRIES_PER_SECTION)
    throw new Error('Too many model access overrides');
  store.writePatch({ disabledModels, disabledProviders, hiddenProviders });
}

export function setModelsDisabled(
  providerId: string,
  modelIds: readonly string[],
  disabled: boolean,
): void {
  if (!providerId || modelIds.length === 0) return;
  store.invalidateIfChanged();
  const disabledModels = { ...store.read().disabledModels };
  let entryCount = Object.keys(disabledModels).length;
  let changed = false;
  let dropped = 0;
  for (const modelId of modelIds) {
    if (!modelId) continue;
    const key = modelDisableKey(providerId, modelId);
    if (disabled && disabledModels[key] !== true) {
      if (entryCount >= MAX_ENTRIES_PER_SECTION) {
        dropped += 1;
        continue;
      }
      disabledModels[key] = true;
      entryCount += 1;
      changed = true;
    } else if (!disabled && key in disabledModels) {
      delete disabledModels[key];
      entryCount -= 1;
      changed = true;
    }
  }
  if (dropped > 0) {
    log.warn('model disable entries dropped: section at hard cap', {
      providerId,
      dropped,
      cap: MAX_ENTRIES_PER_SECTION,
    });
  }
  if (!changed) return;
  store.writePatch({ disabledModels });
  log.info('model access override written', { providerId, count: modelIds.length, disabled });
}

export function migrateLegacyNamespacedModelDisableOverrides(
  providerId: string,
  modelIds: readonly string[],
): boolean {
  if (!providerId || modelIds.length === 0) return false;
  store.invalidateIfChanged();
  const current = store.read();
  const disabledModels = { ...current.disabledModels };
  let migrated = 0;
  const uniqueModelIds = [...new Set(modelIds)];
  for (const modelId of uniqueModelIds) {
    const slash = modelId.lastIndexOf('/');
    if (slash < 0 || slash === modelId.length - 1) continue;
    const basename = modelId.slice(slash + 1);
    if (!isModelDisabled(current, providerId, basename)) continue;
    const basenameMatches = uniqueModelIds.filter(
      (candidate) => candidate.slice(candidate.lastIndexOf('/') + 1) === basename,
    );
    if (basenameMatches.length !== 1 || basenameMatches[0] !== modelId) continue;
    disabledModels[modelDisableKey(providerId, modelId)] = true;
    delete disabledModels[modelDisableKey(providerId, basename)];
    migrated += 1;
  }
  if (migrated === 0) return false;
  store.writePatch({ disabledModels });
  log.info('legacy namespaced model disable overrides migrated', { providerId, migrated });
  return true;
}

export const __testing = { normalize };

export function setProviderDisabled(providerId: string, disabled: boolean): void {
  if (!providerId) return;
  store.invalidateIfChanged();
  const disabledProviders = { ...store.read().disabledProviders };
  if (disabled && disabledProviders[providerId] !== true) {
    if (Object.keys(disabledProviders).length >= MAX_ENTRIES_PER_SECTION) {
      log.warn('provider disable entry dropped: section at hard cap', {
        providerId,
        cap: MAX_ENTRIES_PER_SECTION,
      });
      return;
    }
    disabledProviders[providerId] = true;
  } else if (!disabled && providerId in disabledProviders) {
    delete disabledProviders[providerId];
  } else {
    return;
  }
  store.writePatch({ disabledProviders });
  log.info('provider access override written', { providerId, disabled });
  notifyProviderDisableChange(providerId);
}

export function setProviderHidden(providerId: string, hidden: boolean): void {
  if (!providerId) return;
  store.invalidateIfChanged();
  const hiddenProviders = { ...store.read().hiddenProviders };
  if (hidden && hiddenProviders[providerId] !== true) {
    if (Object.keys(hiddenProviders).length >= MAX_ENTRIES_PER_SECTION) {
      log.warn('provider hidden entry dropped: section at hard cap', {
        providerId,
        cap: MAX_ENTRIES_PER_SECTION,
      });
      return;
    }
    hiddenProviders[providerId] = true;
  } else if (!hidden && providerId in hiddenProviders) {
    delete hiddenProviders[providerId];
  } else {
    return;
  }
  store.writePatch({ hiddenProviders });
  log.info('provider picker visibility override written', { providerId, hidden });
}

export function stageProviderDisableOverridesClear(providerId: string): () => boolean {
  if (!providerId) return () => true;
  store.invalidateIfChanged();
  const current = store.read();
  const hadProviderEntry = current.disabledProviders[providerId] === true;
  const prefix = `${providerId}:`;
  const modelIds = Object.keys(current.disabledModels)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
  const hadHiddenEntry = current.hiddenProviders[providerId] === true;
  if (!hadProviderEntry && !hadHiddenEntry && modelIds.length === 0) return () => true;
  clearProviderDisableOverrides(providerId);
  if (hadHiddenEntry) setProviderHidden(providerId, false);
  return () => {
    try {
      if (hadHiddenEntry) setProviderHidden(providerId, true);
      if (hadProviderEntry) setProviderDisabled(providerId, true);
      if (modelIds.length > 0) setModelsDisabled(providerId, modelIds, true);
      return true;
    } catch (err) {
      log.warn('restore provider disable overrides failed', {
        providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };
}

export function clearProviderDisableOverrides(providerId: string): void {
  if (!providerId) return;
  store.invalidateIfChanged();
  const current = store.read();
  const disabledProviders = { ...current.disabledProviders };
  const disabledModels = { ...current.disabledModels };
  let changed = false;
  if (providerId in disabledProviders) {
    delete disabledProviders[providerId];
    changed = true;
  }
  const prefix = `${providerId}:`;
  for (const key of Object.keys(disabledModels)) {
    if (key.startsWith(prefix)) {
      delete disabledModels[key];
      changed = true;
    }
  }
  if (!changed) return;
  store.writePatch({ disabledProviders, disabledModels });
  log.info('provider disable overrides cleared on delete', { providerId });
  if (current.disabledProviders[providerId]) notifyProviderDisableChange(providerId);
}

export const modelDisablePortableSettings = portableOverrideSettings(store);
export function getHostModelAccessStore() { return store; }
