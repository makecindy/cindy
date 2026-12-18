import fs from 'node:fs';

import type { ReasoningOverride } from '../../shared/modelReasoningOverride.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';
import {
  EMPTY_MODEL_CATALOG_OVERRIDES,
  MAX_OVERRIDE_ENTRIES_PER_SECTION,
  sanitizeModelCatalogOverrides,
  type ModelCatalogOverrideEntry,
  type ModelCatalogOverrides,
} from './model-plane/localCatalogOverrides.js';
import {
  ownerGeneration,
  ownerScopedPath as ownerScopedUserDataPath,
} from '../ownerContext.js';
import type { AgentKind, Effort } from '@cindy/model-providers';
import type { ModelCatalogThinkingView } from '../../shared/modelCatalogThinking.js';
import type { ModelPriceOverrideTarget } from '../../shared/modelPriceOverride.js';

const log = desktopMakerLogger.child('model-catalog-overrides');

export const MAX_MODEL_CATALOG_OVERRIDE_FILE_BYTES = 1_048_576;

export class ModelCatalogOverrideLossError extends Error {
  override readonly name = 'ModelCatalogOverrideLossError';
}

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

export interface ModelCatalogThinkingStoreTarget {
  providerId: string;
  modelId: string;
  agent?: AgentKind;
}

function overrideFilePath(): string {
  return ownerScopedUserDataPath('model-catalog-overrides.json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function patchKey(providerId: string, modelId: string): string {
  return `${encodeURIComponent(providerId)}:${modelId}`;
}

function assertNoPatchEntriesWouldBeLost(): void {
  let rawText: string;
  try {
    rawText = fs.readFileSync(overrideFilePath(), 'utf-8');
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.patches)) return;
  const rawPatchKeys = Object.keys(parsed.patches);
  if (rawPatchKeys.length === 0) return;
  const { overrides, invalid } = sanitizeModelCatalogOverrides(parsed);
  const keptPatchKeys = new Set(Object.keys(overrides.patches));
  const lostKeys = rawPatchKeys.filter((key) => !keptPatchKeys.has(key));
  const patchSectionInvalid = invalid.filter(
    (entry) => entry === 'patches' || entry.startsWith('patches:'),
  );
  if (lostKeys.length > 0 || patchSectionInvalid.length > 0) {
    throw new ModelCatalogOverrideLossError(
      'model-catalog-overrides.json 里有本版本无法保留的 patches 条目' +
        `（${[...new Set([...lostKeys, ...patchSectionInvalid])].slice(0, 5).join(', ')}）；` +
        '请先修正该文件再在设置里改动这些 override，以免手改内容被静默丢弃。',
    );
  }
}

function widenAgentsForDeclaredTargets(
  entry: ModelCatalogOverrideEntry,
  agents: readonly AgentKind[],
): void {
  const declared = entry.agents;
  if (!declared || agents.length === 0) return;
  const missing = agents.filter((agent) => !declared.includes(agent));
  if (missing.length === 0) return;
  entry.agents = [...declared, ...missing];
}

function assertPatchCountWithinLimit(patches: Record<string, ModelCatalogOverrideEntry>): void {
  const count = Object.keys(patches).length;
  if (count <= MAX_OVERRIDE_ENTRIES_PER_SECTION) return;
  throw new ModelCatalogOverrideLossError(
    `model-catalog-overrides.json 的 patches 条目已达上限 ${MAX_OVERRIDE_ENTRIES_PER_SECTION}，` +
      `本次保存后将有 ${count} 条；超出上限的条目下次启动就会被丢弃。` +
      '请先在文件里删掉不再需要的条目再保存。',
  );
}

function effectiveThinking(
  entry: ModelCatalogOverrideEntry | undefined,
  agent: AgentKind | undefined,
): { efforts: Effort[]; defaultEffort: Effort | null } | undefined {
  const perAgent = agent ? entry?.perAgent?.[agent] : undefined;
  const fields = { ...entry?.base, ...perAgent };
  if (fields.efforts === undefined) return undefined;
  return { efforts: fields.efforts, defaultEffort: fields.defaultEffort ?? null };
}

export async function setModelCatalogThinking(
  target: ModelCatalogThinkingStoreTarget | readonly ModelCatalogThinkingStoreTarget[],
  value: readonly Effort[] | null,
  defaultEffort?: Effort | null,
): Promise<ModelCatalogOverrides> {
  const targets = Array.isArray(target) ? target : [target as ModelCatalogThinkingStoreTarget];
  const keys = [...new Set(targets.map((t) => patchKey(t.providerId, t.modelId)))];
  const agentsByKey = new Map<string, AgentKind[]>();
  for (const t of targets) {
    if (!t.agent) continue;
    const key = patchKey(t.providerId, t.modelId);
    agentsByKey.set(key, [...(agentsByKey.get(key) ?? []), t.agent]);
  }
  const agentsForKey = (key: string): AgentKind[] => agentsByKey.get(key) ?? [];
  if (value !== null) {
    if (value.length === 0 && defaultEffort) {
      throw new Error('thinking tiers cannot be empty while a default tier is set');
    }
    if (value.length > 0 && defaultEffort && !value.includes(defaultEffort)) {
      throw new Error(`default tier '${defaultEffort}' is not in the declared tiers`);
    }
  }
  return store.updateAtomic((current) => {
    assertNoPatchEntriesWouldBeLost();
    const patches: Record<string, ModelCatalogOverrideEntry> = { ...current.value.patches };
    for (const key of keys) {
      const entry: ModelCatalogOverrideEntry = { ...patches[key] };
      const base = { ...entry.base };
      if (value === null) {
        delete base.efforts;
        delete base.defaultEffort;
      } else {
        base.efforts = [...value];
        if (defaultEffort !== undefined) base.defaultEffort = defaultEffort;
        else delete base.defaultEffort;
      }
      if (Object.keys(base).length > 0) entry.base = base;
      else delete entry.base;
      widenAgentsForDeclaredTargets(entry, agentsForKey(key));
      if (entry.perAgent) {
        const perAgent = { ...entry.perAgent };
        for (const agent of Object.keys(perAgent) as AgentKind[]) {
          const fields = { ...perAgent[agent] };
          if (fields.efforts === undefined && fields.defaultEffort === undefined) continue;
          delete fields.efforts;
          delete fields.defaultEffort;
          if (Object.keys(fields).length > 0) perAgent[agent] = fields;
          else delete perAgent[agent];
        }
        if (Object.keys(perAgent).length > 0) entry.perAgent = perAgent;
        else delete entry.perAgent;
      }
      if (entry.base || entry.perAgent || entry.agents) patches[key] = entry;
      else delete patches[key];
    }
    assertPatchCountWithinLimit(patches);
    return { patches };
  });
}

export function readModelCatalogThinking(target: ModelCatalogThinkingStoreTarget): ModelCatalogThinkingView {
  const overrides = readModelCatalogOverrides();
  const entry = overrides.patches[patchKey(target.providerId, target.modelId)];
  const value = effectiveThinking(entry, target.agent);
  return value === undefined
    ? { value: null, isCustomized: false }
    : { value: value.efforts, defaultEffort: value.defaultEffort, isCustomized: true };
}

export function readModelCatalogThinkingDivergence(
  targets: readonly ModelCatalogThinkingStoreTarget[],
): { diverged: boolean } {
  const overrides = readModelCatalogOverrides();
  const views = targets.map((target) => {
    const declared = effectiveThinking(
      overrides.patches[patchKey(target.providerId, target.modelId)],
      target.agent,
    );
    return {
      tiers: declared ? JSON.stringify(declared.efforts) : null,
      customized: declared !== undefined,
    };
  });
  if (views.length <= 1) return { diverged: false };
  const head = views[0]!;
  return {
    diverged: views.some(
      (view) => view.tiers !== head.tiers || view.customized !== head.customized,
    ),
  };
}
const keyOf = (target: ModelPriceOverrideTarget) =>
  `${encodeURIComponent(target.providerId)}:${target.modelId}`;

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
