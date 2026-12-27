import { isDeepStrictEqual } from 'node:util';
import type { ReasoningOverride } from '../../shared/modelReasoningOverride.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';
import {
  EMPTY_MODEL_CATALOG_OVERRIDES,
  sanitizeModelCatalogOverrides,
  type ModelCatalogOverrides,
} from './model-plane/localCatalogOverrides.js';
import {
  ownerGeneration,
  ownerScopedPath as ownerScopedUserDataPath,
} from '../ownerContext.js';
import type { ModelPriceOverrideTarget } from '../../shared/modelPriceOverride.js';

const log = desktopMakerLogger.child('model-catalog-overrides');

export const MAX_MODEL_CATALOG_OVERRIDE_FILE_BYTES = 1_048_576;

function normalize(raw: unknown): ModelCatalogOverrides {
  const { overrides, invalid } = sanitizeModelCatalogOverrides(raw);
  if (invalid.length > 0) {
    log.warn('model catalog override entries quarantined', {
      invalid: invalid.slice(0, 20),
      count: invalid.length,
    });
  }
  return overrides;
}

function createStore(filePath: () => string, scopeKey?: () => string) {
  return createOverrideSettingsFile<ModelCatalogOverrides>({
    filePath,
    scopeKey,
    defaults: EMPTY_MODEL_CATALOG_OVERRIDES,
    normalize,
    log,
    label: 'model-catalog-overrides',
    maxBytes: MAX_MODEL_CATALOG_OVERRIDE_FILE_BYTES,
    preserveUnreadableFile: true,
    mergeOverrides: ({ patch, next, overrides }) => {
      if (overrides.version !== undefined && overrides.version !== 1) {
        throw new Error('Unsupported model catalog override version');
      }
      const previous = sanitizeModelCatalogOverrides(overrides).overrides.patches;
      const raw = overrides.patches;
      if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) {
        throw new Error('Invalid model catalog patches');
      }
      const quarantined = Object.fromEntries(
        Object.entries(raw ?? {}).filter(([key]) => !Object.hasOwn(previous, key)),
      );
      for (const key of Object.keys(next.patches)) {
        if (Object.hasOwn(quarantined, key))
          throw new Error('Model override needs repair before editing');
      }
      const sections = Object.fromEntries(
        Object.keys(patch)
          .filter((key) => key !== 'version' && key !== 'patches' && !Object.hasOwn(overrides, key))
          .map((key) => [key, next[key as keyof ModelCatalogOverrides]] as const)
          .filter(([, value]) => value !== undefined),
      );
      return { ...overrides, ...sections, version: 1, patches: { ...quarantined, ...next.patches } };
    },
  });
}

const store = createStore(
  () => ownerScopedUserDataPath('model-catalog-overrides.json'),
  () => String(ownerGeneration()),
);

export function readModelCatalogOverrides(): ModelCatalogOverrides {
  store.invalidateIfChanged();
  return store.read();
}

export function readCatalogOverridesAfterProviderDeletion(deletedId: string | null, current: ModelCatalogOverrides): ModelCatalogOverrides {
  try {
    return store.readStrict();
  } catch {
    log.warn('provider deletion catalog read failed', { stage: 'read-overrides', code: 'CATALOG_OVERRIDES_UNAVAILABLE' });
    if (deletedId === null) return current;
    return { ...current, patches: clearProviderCapabilities(current.patches, deletedId).patches };
  }
}

const keyOf = (target: ModelPriceOverrideTarget) =>
  `${encodeURIComponent(target.providerId)}:${target.modelId}`;

function clearProviderCapabilities(previous: ModelCatalogOverrides['patches'], providerId: string) {
  const patches = { ...previous };
  const prefix = `${encodeURIComponent(providerId)}:`;
  const changed: string[] = [];
  for (const [key, original] of Object.entries(previous)) {
    if (!key.startsWith(prefix)) continue;
    const entry = structuredClone(original);
    const fields = [entry.base, ...Object.values(entry.perAgent ?? {})];
    if (!fields.some(f => f?.supportsImageInput !== undefined || f?.reasoningOverride !== undefined)) continue;
    for (const field of fields) {
      delete field?.supportsImageInput;
      delete field?.reasoningOverride;
    }
    if (entry.base && !Object.keys(entry.base).length) delete entry.base;
    if (entry.perAgent) {
      entry.perAgent = Object.fromEntries(Object.entries(entry.perAgent).filter(([, f]) => Object.keys(f).length));
      if (!Object.keys(entry.perAgent).length) delete entry.perAgent;
    }
    if (entry.agents || entry.base || entry.perAgent) patches[key] = entry;
    else delete patches[key];
    changed.push(key);
  }
  return { patches, changed };
}

export function stageProviderModelCapabilitiesClear(providerId: string): () => boolean {
  const file = ownerScopedUserDataPath('model-catalog-overrides.json');
  const pinned = createStore(() => file);
  const previous = pinned.readStrict().patches;
  const { patches, changed } = clearProviderCapabilities(previous, providerId);
  if (!changed.length) return () => true;
  pinned.writePatch({ patches });
  return () => {
    try {
      const current = { ...pinned.readStrict().patches };
      for (const key of changed) {
        if (isDeepStrictEqual(current[key], patches[key])) current[key] = previous[key]!;
      }
      pinned.writePatch({ patches: current });
      return true;
    } catch {
      log.warn('restore provider model capabilities failed');
      return false;
    }
  };
}

export function readModelImageInputOverride(target: ModelPriceOverrideTarget): boolean | null {
  const patch = readModelCatalogOverrides().patches[keyOf(target)];
  if (patch?.agents && !patch.agents.includes(target.agent)) return null;
  return (
    patch?.perAgent?.[target.agent]?.supportsImageInput ?? patch?.base?.supportsImageInput ?? null
  );
}

export async function writeModelImageInputOverride(
  targets: readonly ModelPriceOverrideTarget[],
  value: boolean | null,
  refresh: () => Promise<void>,
  options?: { assertWritable?: () => void },
): Promise<void> {
  return writeModelCapability(targets, 'supportsImageInput', value, refresh, options);
}

export function writeModelReasoningOverride(
  targets: readonly ModelPriceOverrideTarget[],
  value: ReasoningOverride | null,
  refresh: () => Promise<void>,
  options?: { assertWritable?: () => void },
): Promise<void> {
  return writeModelCapability(targets, 'reasoningOverride', value, refresh, options);
}

async function writeModelCapability(
  targets: readonly ModelPriceOverrideTarget[],
  field: 'supportsImageInput' | 'reasoningOverride',
  value: boolean | ReasoningOverride | null,
  refresh: () => Promise<void>,
  options?: { assertWritable?: () => void },
): Promise<void> {
  const file = ownerScopedUserDataPath('model-catalog-overrides.json');
  const generation = ownerGeneration();
  const keys = new Set(targets.map(keyOf));
  let previous: ModelCatalogOverrides['patches'] = {};
  let written: ModelCatalogOverrides['patches'] = {};
  await store.updateAtomic((current) => {
    options?.assertWritable?.();
    previous = current.value.patches;
    const patches = structuredClone(previous);
    for (const target of targets) {
      const key = keyOf(target);
      const entry = (patches[key] ??= {});
      if (entry.agents && !entry.agents.includes(target.agent)) {
        throw new Error('Model override excludes this engine');
      }
      if (value === null) {
        if (entry.base) {
          delete entry.base[field];
          if (!Object.keys(entry.base).length) delete entry.base;
        }
        const fields = entry.perAgent?.[target.agent];
        if (fields) {
          delete fields[field];
          if (!Object.keys(fields).length) delete entry.perAgent![target.agent];
        }
        if (entry.perAgent && !Object.keys(entry.perAgent).length) delete entry.perAgent;
        if (!entry.base && !entry.perAgent && !entry.agents) delete patches[key];
      } else {
        entry.perAgent ??= {};
        entry.perAgent[target.agent] = {
          ...entry.perAgent[target.agent],
          [field]: value,
        };
      }
    }
    const checked = sanitizeModelCatalogOverrides({ ...current.value, patches });
    if (checked.invalid.length) throw new Error('Invalid model capability override');
    written = patches;
    return { patches };
  });
  try {
    await refresh();
  } catch (error) {
    try {
      await createStore(() => file).updateAtomic((current) => {
        options?.assertWritable?.();
        const patches = { ...current.value.patches };
        for (const key of keys) {
          if (JSON.stringify(patches[key]) !== JSON.stringify(written[key])) continue;
          if (previous[key]) patches[key] = previous[key];
          else delete patches[key];
        }
        return { patches };
      });
    } catch (rollbackError) {
      log.warn('model capability rollback failed', {
        error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      });
      throw error;
    }
    if (ownerGeneration() === generation) {
      try {
        await refresh();
      } catch {
        log.warn('model capability rollback refresh failed');
      }
    }
    throw error;
  }
}

export const modelCatalogOverridePortableSettings = portableOverrideSettings(store, {
  optionalKeys: ['baseModels', 'localModels'],
});
