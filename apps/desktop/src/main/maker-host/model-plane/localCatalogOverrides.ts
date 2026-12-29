import { applyReasoningOverride, isReasoningOverride, type ReasoningOverride } from '../../../shared/modelReasoningOverride.js';
import type { ModelImageInputCatalogModel } from '../../../shared/modelImageInputOverride.js';
import {
  BUILTIN_PROVIDERS,
  validModelMetadata,
  type ModelMetadata,
  type BaseModel,
  parseLocalModelCatalog,
  type LocalModelCatalog,
  type LocalCatalogModel,
  type AgentKind,
} from '@cindy/model-providers';

import type { CatalogModel } from '@cindy/model-providers';

import {
  MODEL_PLANE_POLICIES,
  type ModelPlaneWarning,
  type RootAgentKind,
} from './modelPlanePolicy.js';

type Effort = CatalogModel['efforts'][number];

const VALID_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);
const OVERRIDE_STATUSES: ReadonlySet<string> = new Set(['active', 'preview', 'deprecated']);

export interface ModelCatalogOverrideFields {
  mode?: ModelMetadata['mode'];
  modalities?: ModelMetadata['modalities'];
  officialDocs?: ModelMetadata['officialDocs'];
  name?: string;
  group?: string;
  description?: string;
  sortOrder?: number;
  contextWindow?: number;
  maxOutput?: number;
  efforts?: Effort[];
  reasoningOverride?: ReasoningOverride;
  defaultEffort?: Effort | null;
  supportsFastMode?: boolean;
  supportsImageInput?: boolean;
  supportsStore?: boolean;
  supportsLongCacheRetention?: false;
  maxToolCallIdLength?: 64 | null;
  thinkingTokenBudget?: number;
  status?: 'active' | 'preview' | 'deprecated';
}

export type ModelCatalogPerAgentOverrideFields = Pick<
  ModelCatalogOverrideFields,
  | 'contextWindow'
  | 'maxOutput'
  | 'efforts'
  | 'reasoningOverride'
  | 'defaultEffort'
  | 'supportsFastMode'
  | 'supportsImageInput'
  | 'supportsLongCacheRetention'
  | 'supportsStore'
  | 'maxToolCallIdLength'
  | 'thinkingTokenBudget'
>;

export interface ModelCatalogOverrideEntry {
  agents?: AgentKind[];
  base?: ModelCatalogOverrideFields;
  perAgent?: Partial<Record<AgentKind, ModelCatalogPerAgentOverrideFields>>;
}

export interface LocalModelCatalogOverrides {
  featuredIds?: string[];
  patches?: Record<string, Partial<LocalCatalogModel>>;
  additions?: LocalCatalogModel[];
  removedIds?: string[];
}
export interface ModelCatalogOverrides {
  baseModels?: Record<string, ModelMetadata>;
  localModels?: LocalModelCatalogOverrides;
  version: 1;
  additions: Record<string, ModelCatalogOverrideEntry>;
  patches: Record<string, ModelCatalogOverrideEntry>;
}

export const EMPTY_MODEL_CATALOG_OVERRIDES: ModelCatalogOverrides = {
  version: 1,
  additions: {},
  patches: {},
};

export const MAX_OVERRIDE_ENTRIES_PER_SECTION = 1024;

export interface SanitizeResult {
  overrides: ModelCatalogOverrides;
  invalid: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseKey(key: string): { providerId: string; modelId: string } | null {
  const sep = key.indexOf(':');
  if (sep <= 0 || sep === key.length - 1) return null;
  let providerId: string;
  try {
    providerId = decodeURIComponent(key.slice(0, sep));
  } catch {
    return null;
  }
  const modelId = key.slice(sep + 1);
  if (encodeURIComponent(providerId) !== key.slice(0, sep)) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(providerId)) return null;
  if (modelId.length > 256) return null;
  return { providerId, modelId };
}

function sanitizeFields(
  raw: unknown,
  scope: 'base' | 'perAgent' = 'base',
): ModelCatalogOverrideFields | null {
  if (!isPlainObject(raw)) return null;
  const out: ModelCatalogOverrideFields = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      scope === 'perAgent' &&
      k !== 'contextWindow' &&
      k !== 'maxOutput' &&
      k !== 'efforts' &&
      k !== 'reasoningOverride' &&
      k !== 'defaultEffort' &&
      k !== 'supportsFastMode' &&
      k !== 'supportsImageInput' &&
      k !== 'supportsLongCacheRetention' &&
      k !== 'supportsStore' &&
      k !== 'maxToolCallIdLength' &&
      k !== 'thinkingTokenBudget'
    ) {
      return null;
    }
    switch (k) {
      case 'mode':
      case 'modalities':
      case 'officialDocs':
        if (!validModelMetadata({ [k]: v })) return null;
        Object.assign(out, { [k]: v });
        break;
      case 'name':
        if (typeof v !== 'string' || v.length === 0 || v.length > 256) return null;
        out.name = v;
        break;
      case 'group':
        if (typeof v !== 'string' || v.length === 0 || v.length > 128) return null;
        out.group = v;
        break;
      case 'description':
        if (typeof v !== 'string' || v.length === 0 || v.length > 2_000) return null;
        out.description = v;
        break;
      case 'sortOrder':
        if (typeof v !== 'number' || !Number.isFinite(v)) return null;
        out.sortOrder = v;
        break;
      case 'contextWindow':
      case 'maxOutput':
        if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) return null;
        out[k] = v;
        break;
      case 'thinkingTokenBudget':
        if (scope !== 'perAgent' || typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) return null;
        out.thinkingTokenBudget = v;
        break;
      case 'reasoningOverride':
        if (scope !== 'perAgent' || !isReasoningOverride(v)) return null;
        out.reasoningOverride = v;
        break;
      case 'efforts':
        if (
          !Array.isArray(v) ||
          v.some((e) => typeof e !== 'string' || !VALID_EFFORTS.has(e)) ||
          new Set(v).size !== v.length
        )
          return null;
        out.efforts = v as Effort[];
        break;
      case 'defaultEffort':
        if (v !== null && (typeof v !== 'string' || !VALID_EFFORTS.has(v))) return null;
        out.defaultEffort = v as Effort | null;
        break;
      case 'supportsLongCacheRetention':
        if (scope !== 'perAgent' || v !== false) return null;
        out.supportsLongCacheRetention = false;
        break;
      case 'supportsStore':
        if (scope !== 'perAgent' || typeof v !== 'boolean') return null;
        out.supportsStore = v;
        break;
      case 'maxToolCallIdLength':
        if (scope !== 'perAgent' || (v !== 64 && v !== null)) return null;
        out.maxToolCallIdLength = v;
        break;
      case 'supportsImageInput':
      case 'supportsFastMode':
        if (typeof v !== 'boolean') return null;
        out[k] = v;
        break;
      case 'status':
        if (typeof v !== 'string' || !OVERRIDE_STATUSES.has(v)) return null;
        out.status = v as ModelCatalogOverrideFields['status'];
        break;
      default:
        return null;
    }
  }
  if (out.efforts !== undefined && out.defaultEffort !== undefined) {
    if (out.efforts.length === 0) {
      if (out.defaultEffort !== null) return null;
    } else if (out.defaultEffort !== null && !out.efforts.includes(out.defaultEffort)) {
      return null;
    }
  }
  return out;
}

function sanitizeEntry(raw: unknown): ModelCatalogOverrideEntry | null {
  if (!isPlainObject(raw)) return null;
  const out: ModelCatalogOverrideEntry = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'agents') {
      if (
        !Array.isArray(v) ||
        v.length === 0 ||
        v.some((a) => a !== 'claude-code' && a !== 'codex' && a !== 'pi') ||
        new Set(v).size !== v.length
      )
        return null;
      out.agents = v as AgentKind[];
    } else if (k === 'base') {
      const fields = sanitizeFields(v);
      if (!fields) return null;
      out.base = fields;
    } else if (k === 'perAgent') {
      if (!isPlainObject(v)) return null;
      const perAgent: ModelCatalogOverrideEntry['perAgent'] = {};
      for (const [agent, fields] of Object.entries(v)) {
        if (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi') return null;
        const sanitized = sanitizeFields(fields, 'perAgent');
        if (!sanitized) return null;
        if (agent !== 'pi' && (sanitized.thinkingTokenBudget !== undefined || sanitized.supportsLongCacheRetention !== undefined ||
          sanitized.supportsStore !== undefined || sanitized.maxToolCallIdLength !== undefined)) return null;
        perAgent[agent] = sanitized;
      }
      out.perAgent = perAgent;
    } else {
      return null;
    }
  }
  const perAgentKeys = Object.keys(out.perAgent ?? {}) as AgentKind[];
  if (out.agents && perAgentKeys.some((agent) => !out.agents!.includes(agent))) return null;
  if (out.agents === undefined && out.base === undefined && perAgentKeys.length === 0) return null;
  return out;
}

function effectiveFields(
  entry: ModelCatalogOverrideEntry,
  agent: AgentKind,
): ModelCatalogOverrideFields {
  return { ...entry.base, ...entry.perAgent?.[agent] };
}

function additionModelFor(
  modelId: string,
  entry: ModelCatalogOverrideEntry,
  agent: AgentKind,
): CatalogModel | null {
  const f = effectiveFields(entry, agent);
  if (!f.name || f.contextWindow === undefined || f.efforts === undefined) return null;
  let defaultEffort: Effort | null;
  if (f.efforts.length === 0) {
    if (f.defaultEffort !== undefined && f.defaultEffort !== null) return null;
    defaultEffort = null;
  } else if (f.defaultEffort != null && f.efforts.includes(f.defaultEffort)) {
    defaultEffort = f.defaultEffort;
  } else return null;
  return {
    id: modelId,
    name: f.name,
    ...(f.group !== undefined ? { group: f.group } : {}),
    ...(f.description !== undefined ? { description: f.description } : {}),
    ...(f.sortOrder !== undefined ? { sortOrder: f.sortOrder } : {}),
    contextWindow: f.contextWindow,
    contextWindowVerified: true,
    ...(f.maxOutput !== undefined ? { maxOutput: f.maxOutput } : {}),
    efforts: f.efforts,
    defaultEffort,
    ...(f.supportsFastMode !== undefined ? { supportsFastMode: f.supportsFastMode } : {}),
    ...(f.supportsLongCacheRetention === false ? { supportsLongCacheRetention: f.supportsLongCacheRetention } : {}),
    ...(f.supportsStore !== undefined ? { supportsStore: f.supportsStore } : {}),
    ...(f.maxToolCallIdLength !== undefined ? { maxToolCallIdLength: f.maxToolCallIdLength } : {}),
    ...(f.supportsImageInput !== undefined ? { supportsImageInput: f.supportsImageInput } : {}),
    ...(f.status !== undefined
      ? { status: f.status === 'preview' ? ('alpha' as const) : f.status }
      : {}),
  };
}

export function sanitizeModelCatalogOverrides(raw: unknown): SanitizeResult {
  const invalid: string[] = [];
  const out: ModelCatalogOverrides = { version: 1, additions: {}, patches: {} };
  if (!isPlainObject(raw)) return { overrides: out, invalid };
  if (raw.version !== undefined && raw.version !== 1) {
    return { overrides: out, invalid: ['version'] };
  }
  for (const key of Object.keys(raw)) {
    if (
      key !== 'version' &&
      key !== 'additions' &&
      key !== 'patches' &&
      key !== 'localModels' &&
      key !== 'baseModels'
    ) {
      invalid.push(`root:${key}`);
    }
  }
  if (raw.baseModels !== undefined) {
    if (!isPlainObject(raw.baseModels)) invalid.push('baseModels');
    else {
      out.baseModels = {};
      for (const [key, value] of Object.entries(raw.baseModels).slice(
        0,
        MAX_OVERRIDE_ENTRIES_PER_SECTION,
      )) {
        if (key && key.length <= 256 && validModelMetadata(value)) out.baseModels[key] = value;
        else invalid.push(`baseModels:${key}`);
      }
    }
  }
  for (const section of ['additions', 'patches'] as const) {
    const rawSection = raw[section];
    if (rawSection === undefined) continue;
    if (!isPlainObject(rawSection)) {
      invalid.push(section);
      continue;
    }
    let kept = 0;
    for (const key of Object.keys(rawSection).sort()) {
      const parsed = parseKey(key);
      const entry = parsed ? sanitizeEntry(rawSection[key]) : null;
      if (!parsed || !entry) {
        invalid.push(`${section}:${key}`);
        continue;
      }
      let agents: AgentKind[] = entryRootAgents(entry, parsed.providerId);
      if (section === 'additions' && !BUILTIN_PROVIDERS.some(p => p.id === parsed.providerId)) {
        const candidates: RootAgentKind[] = ['codex', 'claude-code'];
        agents = candidates.filter(agent =>
          (!entry.agents || entry.agents.includes(agent)) &&
          additionModelFor(parsed.modelId, entry, agent) !== null,
        );
      }
      if (section === 'additions' &&
        (MODEL_PLANE_POLICIES.has(parsed.providerId) || !BUILTIN_PROVIDERS.some(p => p.id === parsed.providerId)) &&
        (entry.agents?.includes('pi') || (!entry.agents && additionModelFor(parsed.modelId, entry, 'pi')))) {
        agents.push('pi');
      }
      if (section === 'additions' && agents.length === 0) {
        invalid.push(`${section}:${key}`);
        continue;
      }
      if (section === 'additions') {
        if (agents.some((agent) => additionModelFor(parsed.modelId, entry, agent) === null)) {
          invalid.push(`${section}:${key}`);
          continue;
        }
      }
      if (kept >= MAX_OVERRIDE_ENTRIES_PER_SECTION) {
        invalid.push(`${section}:${key}`);
        continue;
      }
      out[section][key] = entry;
      kept += 1;
    }
  }
  if (raw.localModels !== undefined) {
    if (
      isPlainObject(raw.localModels) &&
      Object.keys(raw.localModels).every((k) =>
        ['featuredIds', 'patches', 'additions', 'removedIds'].includes(k),
      )
    )
      out.localModels = raw.localModels as LocalModelCatalogOverrides;
    else invalid.push('localModels');
  }
  return { overrides: out, invalid };
}

function entryMembershipAgents(
  entry: ModelCatalogOverrideEntry,
  providerId: string,
): RootAgentKind[] {
  const policy = MODEL_PLANE_POLICIES.get(providerId);
  if (!policy) return [];
  return (
    entry.agents?.filter((agent): agent is RootAgentKind => agent !== 'pi') ?? [
      ...new Set([...policy.roots, ...policy.membershipGatedBridges]),
    ]
  );
}

function entryRootAgents(entry: ModelCatalogOverrideEntry, providerId: string): RootAgentKind[] {
  const policy = MODEL_PLANE_POLICIES.get(providerId);
  if (!policy) return [];
  const membership = entryMembershipAgents(entry, providerId);
  return policy.roots.filter((agent) => membership.includes(agent));
}

function imageInputModalities(modalities: CatalogModel['modalities'], supported: boolean): CatalogModel['modalities'] {
  if (!modalities) return modalities;
  const input = modalities.input.filter(modality => modality !== 'image');
  return { ...modalities, input: supported ? [...input, 'image'] : input };
}

function overlayFields(model: ModelImageInputCatalogModel, f: ModelCatalogOverrideFields, imageInputPatch = true): ModelImageInputCatalogModel | string {
  if (f.efforts?.length === 0 && f.defaultEffort !== undefined && f.defaultEffort !== null) {
    return 'local patch sets a defaultEffort for a fixed-effort model';
  }
  const source = model.imageInputDefault ?? model;
  const defaultModalities = f.modalities ?? source.modalities;
  const keepDefault = model.imageInputDefault !== undefined || (imageInputPatch && f.supportsImageInput !== undefined);
  let next: ModelImageInputCatalogModel = {
    ...model,
    ...(f.name !== undefined ? { name: f.name } : {}),
    ...(f.group !== undefined ? { group: f.group } : {}),
    ...(f.description !== undefined ? { description: f.description } : {}),
    ...(f.sortOrder !== undefined ? { sortOrder: f.sortOrder } : {}),
    ...(f.mode !== undefined ? { mode: f.mode } : {}),
    ...(f.modalities !== undefined ? { modalities: f.modalities } : {}),
    ...(f.officialDocs !== undefined ? { officialDocs: f.officialDocs } : {}),
    ...(f.contextWindow !== undefined
      ? { contextWindow: f.contextWindow, contextWindowVerified: true }
      : {}),
    ...(f.maxOutput !== undefined ? { maxOutput: f.maxOutput } : {}),
    ...(f.efforts !== undefined ? { efforts: f.efforts } : {}),
    ...(f.defaultEffort !== undefined ? { defaultEffort: f.defaultEffort } : {}),
    ...(f.supportsFastMode !== undefined ? { supportsFastMode: f.supportsFastMode } : {}),
    ...(f.supportsLongCacheRetention === false ? { supportsLongCacheRetention: f.supportsLongCacheRetention } : {}),
    ...(f.supportsStore !== undefined ? { supportsStore: f.supportsStore } : {}),
    ...(f.maxToolCallIdLength !== undefined ? { maxToolCallIdLength: f.maxToolCallIdLength } : {}),
    ...(keepDefault ? { imageInputDefault: {
      supportsImageInput: !imageInputPatch
        ? (f.supportsImageInput ?? (f.modalities !== undefined ? f.modalities.input.includes('image') : source.supportsImageInput))
        : source.supportsImageInput,
      modalities: !imageInputPatch && f.supportsImageInput !== undefined
        ? imageInputModalities(defaultModalities, f.supportsImageInput) : defaultModalities,
    } } : {}),
    ...(f.supportsImageInput !== undefined ? { supportsImageInput: f.supportsImageInput } : {}),
    ...(f.status !== undefined
      ? { status: f.status === 'preview' ? ('alpha' as const) : f.status }
      : {}),
  };
  if (f.supportsImageInput !== undefined && next.modalities) {
    next = { ...next, modalities: imageInputModalities(next.modalities, f.supportsImageInput) };
  } else if (f.modalities !== undefined && f.supportsImageInput === undefined) {
    next = { ...next, supportsImageInput: f.modalities.input.includes('image') };
  }
  if (f.modalities !== undefined && next.supportsAudioInput !== undefined) {
    next = { ...next, supportsAudioInput: f.modalities.input.includes('audio') };
  }
  if (next.efforts.length === 0) next = { ...next, defaultEffort: null };
  else if (next.defaultEffort !== null && !next.efforts.includes(next.defaultEffort)) {
    return 'local patch leaves defaultEffort outside effective efforts';
  }
  return next;
}

export function applyLocalOverridesToRoot(
  providerId: string,
  agent: RootAgentKind,
  models: readonly CatalogModel[],
  overrides: ModelCatalogOverrides,
  warnings: ModelPlaneWarning[] = [],
  policyProviderId = providerId,
): CatalogModel[] {
  let out = [...models];
  for (const [key, entry] of Object.entries(overrides.additions)) {
    const parsed = parseKey(key);
    if (!parsed || parsed.providerId !== providerId) continue;
    if (!entryRootAgents(entry, policyProviderId).includes(agent)) continue;
    const model = additionModelFor(parsed.modelId, entry, agent);
    if (!model) continue;
    const index = out.findIndex((m) => m.id === parsed.modelId);
    if (index >= 0)
      out[index] = model;
    else out.push(model);
  }
  for (const [key, entry] of Object.entries(overrides.patches)) {
    const parsed = parseKey(key);
    if (!parsed || parsed.providerId !== providerId) continue;
    if (!entryRootAgents(entry, policyProviderId).includes(agent)) continue;
    const index = out.findIndex((m) => m.id === parsed.modelId);
    if (index < 0) continue;
    const patched = overlayFields(out[index], effectiveFields(entry, agent));
    if (typeof patched === 'string') {
      warnings.push({
        source: 'local',
        providerId,
        agent,
        modelId: parsed.modelId,
        reason: patched,
      });
      continue;
    }
    out[index] = patched;
  }
  return out;
}

export function applyLocalConsumerOverrides(
  providerId: string,
  consumer: RootAgentKind,
  rootModelId: string,
  model: CatalogModel,
  overrides: ModelCatalogOverrides,
  warnings: ModelPlaneWarning[] = [],
  policyProviderId = providerId,
): CatalogModel {
  let out = model;
  for (const section of ['additions', 'patches'] as const) {
    const entry = overrides[section][`${encodeURIComponent(providerId)}:${rootModelId}`];
    if (!entry || !entryMembershipAgents(entry, policyProviderId).includes(consumer)) continue;
    const patched = overlayFields(out, effectiveFields(entry, consumer), section === 'patches');
    if (typeof patched === 'string') {
      warnings.push({
        source: 'local',
        providerId,
        agent: consumer,
        modelId: rootModelId,
        reason: patched,
      });
      continue;
    }
    out = patched;
  }
  return out;
}

export function resolveLocalBridgeExclusions(
  providerId: string,
  bridgeAgent: RootAgentKind,
  remoteExcluded: ReadonlySet<string>,
  overrides: ModelCatalogOverrides,
  policyProviderId = providerId,
): Set<string> {
  const out = new Set(remoteExcluded);
  for (const section of ['additions', 'patches'] as const) {
    for (const [key, entry] of Object.entries(overrides[section])) {
      const parsed = parseKey(key);
      if (!parsed || parsed.providerId !== providerId) continue;
      if (entryRootAgents(entry, policyProviderId).length === 0) continue;
      if (section === 'patches' && entry.agents === undefined) continue;
      if (entryMembershipAgents(entry, policyProviderId).includes(bridgeAgent)) {
        out.delete(parsed.modelId);
      } else {
        out.add(parsed.modelId);
      }
    }
  }
  return out;
}

export function hasLocalAddition(
  overrides: ModelCatalogOverrides,
  providerId: string,
  modelId: string,
  agent: RootAgentKind,
  policyProviderId = providerId,
): boolean {
  const entry = overrides.additions[`${encodeURIComponent(providerId)}:${modelId}`];
  if (!entry) return false;
  return entryRootAgents(entry, policyProviderId).includes(agent) &&
    additionModelFor(modelId, entry, agent) !== null;
}

export function hasLocalContextWindowOverride(
  overrides: ModelCatalogOverrides,
  providerId: string,
  modelId: string,
  agent: AgentKind,
  policyProviderId = providerId,
): boolean {
  return (['additions', 'patches'] as const).some((section) => {
    const entry = overrides[section][`${encodeURIComponent(providerId)}:${modelId}`];
    return (
      entry &&
      (section === 'patches' || agent === 'pi'
        ? (!entry.agents || entry.agents.includes(agent))
        : entryMembershipAgents(entry, policyProviderId).includes(agent)) &&
      effectiveFields(entry, agent).contextWindow !== undefined
    );
  });
}

export function localPiAdditionModels(
  providerId: string,
  overrides: ModelCatalogOverrides,
  policyProviderId = providerId,
): CatalogModel[] {
  if (!MODEL_PLANE_POLICIES.has(policyProviderId)) return [];
  return Object.entries(overrides.additions).flatMap(([key, entry]) => {
    const parsed = parseKey(key);
    if (!parsed || parsed.providerId !== providerId || (entry.agents && !entry.agents.includes('pi'))) return [];
    const model = additionModelFor(parsed.modelId, entry, 'pi');
    return model ? [model] : [];
  });
}

export function applyExistingModelLocalPatch(
  providerId: string,
  agent: AgentKind,
  model: CatalogModel,
  overrides: ModelCatalogOverrides,
): CatalogModel {
  const patch = overrides.patches[`${encodeURIComponent(providerId)}:${model.id}`];
  if (!patch || (patch.agents && !patch.agents.includes(agent))) return model;
  const fields = { ...patch.base, ...patch.perAgent?.[agent] };
  const source = agent === 'pi' && fields.contextWindow !== undefined
    ? { ...model, contextWindowMax: model.contextWindowMax ?? model.contextWindow }
    : model;
  const patched = overlayFields(source, fields);
  const result = fields.reasoningOverride && typeof patched !== 'string'
    ? applyReasoningOverride(patched, fields.reasoningOverride)
    : patched;
  return typeof result === 'string'
    ? model
    : model.status === 'retired'
      ? { ...result, status: 'retired' }
      : result;
}
export function applyLocalModelCatalogOverrides(
  base: LocalModelCatalog | undefined,
  override: LocalModelCatalogOverrides | undefined,
  baseModels?: readonly BaseModel[],
): LocalModelCatalog | undefined {
  if (!base || !override) return base;
  const validRef = (model: LocalCatalogModel) =>
    isPlainObject(model) &&
    (model.modelRef === undefined ||
      baseModels?.some((base) => base.id === model.modelRef) === true);
  let models = base.models;
  if (
    Array.isArray(override.removedIds) &&
    override.removedIds.every((id) => typeof id === 'string')
  )
    models = models.filter((model) => !override.removedIds!.includes(model.id));
  if (isPlainObject(override.patches))
    for (const [index, model] of models.entries()) {
      const patch = override.patches?.[model.id];
      if (!isPlainObject(patch)) continue;
      const next = { ...model, ...patch, id: model.id };
      const candidate = models.map((current, i) => (i === index ? next : current));
      if (
        validRef(next) &&
        parseLocalModelCatalog({ version: 1, models: candidate, featuredIds: [] })
      )
        models = candidate;
    }
  if (Array.isArray(override.additions))
    for (const model of override.additions) {
      if (
        !validRef(model) ||
        !parseLocalModelCatalog({ version: 1, models: [model], featuredIds: [] })
      )
        continue;
      const candidate = [...models.filter((m) => m.id !== model.id), model];
      if (parseLocalModelCatalog({ version: 1, models: candidate, featuredIds: [] }))
        models = candidate;
    }
  const ids = new Set(models.map((model) => model.id));
  const featuredIds =
    Array.isArray(override.featuredIds) &&
    override.featuredIds.every((id) => typeof id === 'string' && ids.has(id))
      ? override.featuredIds
      : base.featuredIds.filter((id) => ids.has(id));
  return (
    parseLocalModelCatalog({ version: 1, models, featuredIds }) ?? {
      version: 1,
      models,
      featuredIds: base.featuredIds.filter((id) => ids.has(id)),
    }
  );
}
