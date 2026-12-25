import {
  actualSourceIdForModel,
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  getModel,
  modelSupportsFastMode,
  providerForSelectionPass,
  providerOffersModel,
  providersForAgent,
  type ProviderView,
} from './registry.js';
import { deriveModelList } from './modelList.js';
import { modelProtocolComparison } from './modelProtocol.js';
import { orderEffortsForDisplay } from './effortResolution.js';
import { markedSelectionAliasGroups, type SelectionAliasPreferences } from './selectionAliasGroups.js';
import {
  CHATGPT_MODEL_PREFIX,
  XAI_MODEL_PREFIX,
  groupOf,
  isBudgetModel,
} from './classification.js';
import type { AgentKind, CatalogModel, Effort, PiModelApi, Provider } from './types.js';

export const UNIFIED_AGENT_PRIORITY: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

const FALLBACK_LAST_AGENT: AgentKind = 'pi';

const BRIDGE_NAMESPACE_PREFIXES: readonly string[] = [CHATGPT_MODEL_PREFIX, XAI_MODEL_PREFIX];

const BUILTIN_ROOT_PREFERENCE: ReadonlyMap<string, AgentKind> = new Map([
  ['openai', 'codex'],
  ['anthropic', 'claude-code'],
]);

export function unifiedModelKeyId(modelId: string): string {
  for (const prefix of BRIDGE_NAMESPACE_PREFIXES) {
    if (modelId.startsWith(prefix)) return modelId.slice(prefix.length);
  }
  return modelId;
}

export function normalizeModelIdForClassification(modelId: string): string {
  return unifiedModelKeyId(modelId).replace(/\[1m\]$/, '');
}

export function catalogModelIdCandidates(
  modelId: string,
  stripPrefix?: string,
  opts: { exact?: boolean } = {},
): string[] {
  const out = new Set<string>([modelId]);
  const key = unifiedModelKeyId(modelId);
  out.add(key);
  for (const prefix of BRIDGE_NAMESPACE_PREFIXES) out.add(`${prefix}${key}`);
  if (opts.exact !== true) out.add(modelId.replace(/\[1m\]$/, ''));
  if (stripPrefix && modelId.startsWith(stripPrefix)) {
    const stripped = modelId.slice(stripPrefix.length);
    out.add(stripped);
    if (opts.exact !== true) out.add(stripped.replace(/\[1m\]$/, ''));
  }
  return [...out];
}

export function findCatalogModel(
  provider: Provider | ProviderView | undefined,
  modelId: string,
  agent: AgentKind,
  opts: { exact?: boolean } = {},
): CatalogModel | undefined {
  if (!provider) return undefined;
  const stripPrefix = provider.routing?.[agent]?.modelIdRewrite?.stripPrefix;
  for (const candidate of catalogModelIdCandidates(modelId, stripPrefix, opts)) {
    const found = getModel(provider, candidate, agent);
    if (found) return found;
  }
  return undefined;
}

const MULTI_SEGMENT_MODEL_ID_RE = /[-./:]/;

function matchesCustomChannelPrefixRename(baseId: string, candidateId: string): boolean {
  if (!baseId || candidateId.length <= baseId.length || !candidateId.endsWith(baseId)) return false;
  const prefix = candidateId.slice(0, candidateId.length - baseId.length);
  const sep = prefix.at(-1);
  const label = prefix.slice(0, -1);
  if (!label) return false;
  if (sep === '/' || sep === ':') return true;
  return sep === '-' && !label.includes('-') && MULTI_SEGMENT_MODEL_ID_RE.test(baseId);
}

export function uniqueRenamedSessionModelId(
  provider: Provider | ProviderView | undefined,
  savedModelId: string,
  agent: AgentKind,
): string | null {
  if (!provider || getModel(provider, savedModelId, agent)) return null;
  const models = provider.models[agent] ?? [];
  const bridgeMatches = models.filter(candidate =>
    candidate.id !== savedModelId && unifiedModelKeyId(candidate.id) === savedModelId);
  if (bridgeMatches.length === 1) return bridgeMatches[0]!.id;
  if (bridgeMatches.length > 1 || !('source' in provider) || provider.source !== 'user') return null;
  const customMatches = models.filter(candidate =>
    candidate.id !== savedModelId && (
      matchesCustomChannelPrefixRename(savedModelId, candidate.id) ||
      matchesCustomChannelPrefixRename(candidate.id, savedModelId)
    ));
  return customMatches.length === 1 ? customMatches[0]!.id : null;
}

export function resolveWireModelId(
  provider: Provider | ProviderView | undefined,
  modelId: string,
  agent: AgentKind,
): string | null {
  return findCatalogModel(provider, modelId, agent, { exact: true })?.id ?? null;
}

export type SourceResolutionScope = 'draft' | 'session';

export interface CandidateAgentsOptions {
  scope?: SourceResolutionScope;
  agents?: readonly AgentKind[];
}

function resolveSourceId(
  providers: readonly ProviderView[],
  providerId: string | null | undefined,
  wireModelId: string,
  agent: AgentKind,
  scope: SourceResolutionScope,
): string | null {
  const views = [...providers];
  return scope === 'session'
    ? actualSourceIdForModel(views, providerId, wireModelId, agent)
    : effectiveSourceIdForModel(views, providerId, wireModelId, agent);
}

export function candidateAgentsForModel(
  providers: readonly ProviderView[],
  providerId: string | null | undefined,
  modelId: string,
  opts: CandidateAgentsOptions = {},
): AgentKind[] {
  const scope = opts.scope ?? 'draft';
  const allowed = opts.agents;
  return UNIFIED_AGENT_PRIORITY.filter((agent) => {
    if (allowed && !allowed.includes(agent)) return false;
    const wireIds = providerId
      ? [
          resolveWireModelId(
            providers.find((p) => p.id === providerId),
            modelId,
            agent,
          ),
        ]
      : providers.map((provider) => resolveWireModelId(provider, modelId, agent));
    for (const wireId of wireIds) {
      if (!wireId) continue;
      const sourceId = resolveSourceId(providers, providerId, wireId, agent, scope);
      if (sourceId === null) continue;
      if (!providerId || sourceId === providerId) return true;
    }
    return false;
  });
}

export function nativeAgentForProviderModel(
  provider: Provider | ProviderView | undefined,
  modelId: string,
): AgentKind | null {
  if (!provider) return null;
  const builtin = BUILTIN_ROOT_PREFERENCE.get(provider.id);
  if (builtin) return builtin;
  const probe =
    findCatalogModel(provider, modelId, 'codex') ??
    findCatalogModel(provider, modelId, 'claude-code') ??
    findCatalogModel(provider, modelId, 'pi');
  const normalizedId = normalizeModelIdForClassification(modelId);
  const budget = probe
    ? isBudgetModel({
        id: normalizedId,
        ...(probe.group !== undefined ? { group: probe.group } : {}),
      })
    : isBudgetModel({ id: normalizedId });
  if (budget) return 'codex';
  const family = groupOf({
    id: normalizedId,
    ...(probe?.group !== undefined ? { group: probe.group } : {}),
  });
  if (family === 'anthropic') return 'claude-code';
  if (family === 'gpt' || family === 'gpt-budget') return 'codex';
  return null;
}

export function pickRecommendedAgent(
  provider: Provider | ProviderView | undefined,
  modelId: string,
  candidates: readonly AgentKind[],
): AgentKind | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const models: Partial<Record<AgentKind, CatalogModel>> = {};
  for (const agent of candidates) {
    const model = findCatalogModel(provider, modelId, agent, { exact: true });
    if (model) models[agent] = model;
  }
  const comparison = provider ? modelProtocolComparison(provider, models) : null;
  const declared = Object.values(models).map(model => model.recommendedAgent).find(Boolean);
  if (declared && candidates.includes(declared) &&
      comparison?.forAgent(declared)?.mode !== 'compatibility') return declared;
  if (candidates.includes('pi') && models.pi && groupOf({
    id: normalizeModelIdForClassification(modelId),
    ...(models.pi.group !== undefined ? { group: models.pi.group } : {}),
  }) === 'grok') return 'pi';
  const canonical = comparison?.reference;
  if (canonical) {
    const preferred =
      canonical === 'anthropic-messages'
        ? 'claude-code'
        : canonical === 'openai-responses'
          ? 'codex'
          : 'pi';
    if (comparison?.forAgent(preferred)?.mode === 'matching') return preferred;
    if (comparison?.forAgent('pi')?.mode === 'matching') return 'pi';
  }
  if (
    candidates.includes('pi') &&
    findCatalogModel(provider, modelId, 'pi', { exact: true })?.piApi === 'google-generative-ai'
  ) {
    return 'pi';
  }
  const native = nativeAgentForProviderModel(provider, modelId);
  if (native && candidates.includes(native)) return native;
  if (!canonical && !native && candidates.includes('pi')) return 'pi';
  const fallback = UNIFIED_AGENT_PRIORITY.find(
    (agent) => agent !== FALLBACK_LAST_AGENT && candidates.includes(agent),
  );
  return fallback ?? (candidates.includes(FALLBACK_LAST_AGENT) ? 'pi' : null);
}

export function recommendedAgentForModel(
  providers: readonly ProviderView[],
  providerId: string | null | undefined,
  modelId: string,
  opts: CandidateAgentsOptions = {},
): AgentKind | null {
  const candidates = candidateAgentsForModel(providers, providerId, modelId, opts);
  if (candidates.length === 0) return null;
  const provider = providerId
    ? providers.find((entry) => entry.id === providerId)
    :
      providers.find((candidateProvider) => {
        const wireId = resolveWireModelId(candidateProvider, modelId, candidates[0]);
        if (!wireId) return false;
        return (
          resolveSourceId(providers, null, wireId, candidates[0], opts.scope ?? 'draft') ===
          candidateProvider.id
        );
      });
  return pickRecommendedAgent(provider, modelId, candidates);
}

export interface UnifiedAgentCapability extends Pick<CatalogModel, 'displayPricing' | 'currency' | 'costDiscount' | 'thinkingToggle' | 'contextWindowOverride' | 'effortsUnknown'> {
  agent: AgentKind;
  wireModelId: string;
  discoveredSource?: import("./modelSource.js").DiscoveredModelSource;
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  defaultEffortSource: 'catalog' | 'fallback-high' | 'fallback-medium' | 'none';
  supportsFastMode: boolean;
  supportsUltrafastMode?: boolean;
  contextWindow: number;
  contextWindowVerified: boolean;
  protocolMode?: 'matching' | 'compatibility' | 'unknown';
  nativeApi?: PiModelApi | null;
  outboundApi?: PiModelApi | null;
}

function resolveDefaultEffort(model: CatalogModel): {
  defaultEffort: Effort | null;
  defaultEffortSource: UnifiedAgentCapability['defaultEffortSource'];
} {
  const declared = model.defaultEffort;
  if (declared !== null && declared !== undefined && model.efforts.includes(declared)) {
    return { defaultEffort: declared, defaultEffortSource: 'catalog' };
  }
  if (model.efforts.includes('high')) {
    return { defaultEffort: 'high', defaultEffortSource: 'fallback-high' };
  }
  if (model.efforts.includes('medium')) {
    return { defaultEffort: 'medium', defaultEffortSource: 'fallback-medium' };
  }
  return { defaultEffort: null, defaultEffortSource: 'none' };
}

function capabilityOf(
  provider: ProviderView,
  modelId: string,
  agent: AgentKind,
): UnifiedAgentCapability | null {
  const model = findCatalogModel(provider, modelId, agent);
  if (!model) return null;
  const models: Partial<Record<AgentKind, CatalogModel>> = {};
  for (const candidate of UNIFIED_AGENT_PRIORITY) {
    const sibling = findCatalogModel(provider, model.id, candidate, { exact: true });
    if (sibling) models[candidate] = sibling;
  }
  const comparison = modelProtocolComparison(provider, models);
  const protocol = comparison.forAgent(agent);
  return {
    agent,
    wireModelId: model.id,
    ...(model.discoveredSource ? { discoveredSource: model.discoveredSource } : {}),
    ...(model.displayPricing && model.currency ? {
      displayPricing: model.displayPricing, currency: model.currency, costDiscount: model.costDiscount,
    } : {}),
    protocolMode: protocol?.mode ?? 'unknown',
    nativeApi: comparison.reference,
    outboundApi: protocol?.outbound ?? null,
    efforts: orderEffortsForDisplay(model.efforts),
    ...(model.effortsUnknown !== undefined ? { effortsUnknown: model.effortsUnknown } : {}),
    ...resolveDefaultEffort(model),
    supportsFastMode: modelSupportsFastMode(provider, model.id, agent),
    supportsUltrafastMode: agent === 'codex' && model.supportsUltrafastMode === true,
    ...(agent === 'pi' && model.thinkingToggle !== undefined ? { thinkingToggle: model.thinkingToggle } : {}),
    contextWindow: model.contextWindow,
    ...(model.contextWindowOverride !== undefined ? { contextWindowOverride: model.contextWindowOverride } : {}),
    contextWindowVerified: model.contextWindowVerified === true,
  };
}

export function resolveAgentCapability(
  providers: readonly ProviderView[],
  providerId: string,
  modelId: string,
  agent: AgentKind,
): UnifiedAgentCapability | null {
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) return null;
  return capabilityOf(provider, modelId, agent);
}

export interface UnifiedModelEntry {
  enginePreferenceId?: string;
  legacyEnginePreferenceId?: string;
  aliasEntries?: readonly UnifiedModelEntry[];
  providerId: string;
  modelId: string;
  displayName: string;
  description?: string;
  group?: string;
  sortOrder?: number;
  icon?: string;
  availability?: CatalogModel['availability'];
  upstreamAccess?: CatalogModel['upstreamAccess'];
  upstreamGuide?: CatalogModel['upstreamGuide'];
  candidates: AgentKind[];
  recommended: AgentKind;
  nativeAgent: AgentKind | null;
  capabilities: Partial<Record<AgentKind, UnifiedAgentCapability>>;
}

export interface UnifiedModelEntriesOptions {
  aliasPreferences?: (providerId: string, agent: AgentKind, modelId: string) => SelectionAliasPreferences;
  providers: readonly ProviderView[];
  agents?: readonly AgentKind[];
  isVisible?: (providerId: string, model: CatalogModel, agent: AgentKind) => boolean;
  includeHiddenProviders?: boolean;
  excludeProvider?: (provider: ProviderView, agent: AgentKind) => boolean;
  excludeModel?: (model: CatalogModel, provider: ProviderView, agent: AgentKind) => boolean;
  includePaymentRequired?: boolean;
  scope?: SourceResolutionScope;
  keepModel?: { providerId: string | null; modelId: string; agent: AgentKind };
}

function entryKey(providerId: string, keyModelId: string): string {
  return `${providerId} ${keyModelId}`;
}

export function unifiedModelEntries(opts: UnifiedModelEntriesOptions): UnifiedModelEntry[] {
  const {
    providers,
    agents,
    isVisible,
    excludeProvider,
    excludeModel,
    includePaymentRequired = false,
    scope = 'draft',
    keepModel,
  } = opts;

  const activeAgents = UNIFIED_AGENT_PRIORITY.filter(
    (agent) => agents === undefined || agents.includes(agent),
  );

  interface Draft {
    providerId: string;
    keyModelId: string;
    wireIds: Partial<Record<AgentKind, string>>;
    agents: AgentKind[];
    kept: boolean;
  }
  const magpieProviders = new Set<string>();
  const legacyMagpieIds = new Map<string, Map<string, Set<string>>>();
  for (const provider of providers) {
    const models = Object.values(provider.models).flatMap(models => models ?? []);
    if (!models.some(model => model.opaqueModelId || model.discoveredSource?.kind === 'magpie')) continue;
    magpieProviders.add(provider.id);
    const aliases = new Map<string, Set<string>>();
    for (const model of models) {
      const legacyId = unifiedModelKeyId(model.id);
      const ids = aliases.get(legacyId) ?? new Set<string>();
      ids.add(model.id);
      aliases.set(legacyId, ids);
    }
    legacyMagpieIds.set(provider.id, aliases);
  }
  const drafts = new Map<string, Draft>();
  const order: string[] = [];

  const isKeptRow = (agent: AgentKind, providerId: string, wireId: string): boolean =>
    keepModel !== undefined &&
    keepModel.agent === agent &&
    keepModel.modelId === wireId &&
    (keepModel.providerId === null || keepModel.providerId === providerId);

  for (const agent of activeAgents) {
    let keptRail: readonly ProviderView[] | null = null;
    let restrictRejoined: ((model: CatalogModel, provider: ProviderView) => boolean) | null = null;
    if (keepModel !== undefined && keepModel.agent === agent) {
      const connectedIds = new Set(
        connectedProvidersForAgent([...providers], agent).map((p) => p.id),
      );
      const rejoined = providersForAgent([...providers], agent).filter(
        (p) =>
          !connectedIds.has(p.id) &&
          (keepModel.providerId !== null
            ? p.id === keepModel.providerId
            : providerOffersModel(p, keepModel.modelId, agent) &&
              !providers.some(
                (c) => connectedIds.has(c.id) && providerOffersModel(c, keepModel.modelId, agent),
              )),
      );
      if (rejoined.length > 0) {
        const rejoinedIds = new Set(rejoined.map((p) => p.id));
        const keptWireId = keepModel.modelId;
        keptRail = providers.filter((p) => connectedIds.has(p.id) || rejoinedIds.has(p.id));
        restrictRejoined = (model, provider) =>
          rejoinedIds.has(provider.id) && model.id !== keptWireId;
      }
    }
    const rows = deriveModelList({
      providers: keptRail ?? providers,
      agent,
      providerScope: keptRail ? 'as-given' : 'connected-for-agent',
      dedupe: 'none',
      ...(isVisible ? { isVisible: (pid, model) => isVisible(pid, model, agent) } : {}),
      ...(excludeProvider
        ? { excludeProvider: (provider) => excludeProvider(provider, agent) }
        : {}),
      ...(excludeModel || restrictRejoined
        ? {
            excludeModel: (model: CatalogModel, provider: ProviderView) =>
              (restrictRejoined !== null && restrictRejoined(model, provider)) ||
              (excludeModel !== undefined && excludeModel(model, provider, agent)),
          }
        : {}),
      ...(keepModel && keepModel.agent === agent
        ? { keepSelected: { providerId: keepModel.providerId, modelId: keepModel.modelId } }
        : {}),
      includePaymentRequired,
      ...(opts.includeHiddenProviders ? { includeHiddenProviders: true } : {}),
    });
    for (const row of rows) {
      const keyModelId = magpieProviders.has(row.sourceProviderId) ? row.id : unifiedModelKeyId(row.id);
      const key = entryKey(row.sourceProviderId, keyModelId);
      const kept = isKeptRow(agent, row.sourceProviderId, row.id);
      const hit = drafts.get(key);
      if (hit) {
        if (!hit.agents.includes(agent)) hit.agents.push(agent);
        if (hit.wireIds[agent] === undefined) hit.wireIds[agent] = row.id;
        if (kept) hit.kept = true;
        continue;
      }
      drafts.set(key, {
        providerId: row.sourceProviderId,
        keyModelId,
        wireIds: { [agent]: row.id },
        agents: [agent],
        kept,
      });
      order.push(key);
    }
  }

  const indexedProviders = providers.map(providerForSelectionPass);
  const out: UnifiedModelEntry[] = [];
  for (const key of order) {
    const draft = drafts.get(key);
    if (!draft) continue;
    const provider = indexedProviders.find((entry) => entry.id === draft.providerId);
    if (!provider) continue;
    const candidates: AgentKind[] = [];
    const capabilities: Partial<Record<AgentKind, UnifiedAgentCapability>> = {};
    for (const agent of UNIFIED_AGENT_PRIORITY) {
      if (!draft.agents.includes(agent)) continue;
      const wireId = draft.wireIds[agent];
      if (wireId === undefined) continue;
      const keptAgent = draft.kept && keepModel?.agent === agent;
      const paymentRequired =
        includePaymentRequired &&
        findCatalogModel(provider, wireId, agent)?.availability === 'requires_payment';
      if (!keptAgent && !paymentRequired) {
        const sourceId = resolveSourceId(indexedProviders, draft.providerId, wireId, agent, scope);
        if (sourceId !== draft.providerId) continue;
      }
      const capability = capabilityOf(provider, wireId, agent);
      if (!capability) continue;
      candidates.push(agent);
      capabilities[agent] = capability;
    }
    if (candidates.length === 0) continue;
    const recommended = pickRecommendedAgent(provider, draft.keyModelId, candidates);
    if (recommended === null) continue;
    const display = findCatalogModel(provider, draft.wireIds[recommended]!, recommended);
    out.push({
      providerId: draft.providerId,
      modelId: draft.keyModelId,
      ...(magpieProviders.has(draft.providerId) ? {
        enginePreferenceId: JSON.stringify(['magpie-route', draft.keyModelId]),
        ...(legacyMagpieIds.get(draft.providerId)?.get(unifiedModelKeyId(draft.keyModelId))?.size === 1
          ? { legacyEnginePreferenceId: unifiedModelKeyId(draft.keyModelId) } : {}),
      } : {}),
      displayName: display?.name ?? draft.keyModelId,
      ...(display?.description !== undefined ? { description: display.description } : {}),
      ...(display?.group !== undefined ? { group: display.group } : {}),
      ...(display?.sortOrder !== undefined ? { sortOrder: display.sortOrder } : {}),
      ...(display?.icon !== undefined ? { icon: display.icon } : {}),
      ...(display?.availability !== undefined ? { availability: display.availability } : {}),
      ...(display?.upstreamAccess !== undefined ? { upstreamAccess: display.upstreamAccess } : {}),
      ...(display?.upstreamGuide !== undefined ? { upstreamGuide: display.upstreamGuide } : {}),
      candidates,
      recommended,
      nativeAgent: nativeAgentForProviderModel(provider, draft.keyModelId),
      capabilities,
    });
  }
  return mergeAliasEntries(out, opts);
}

function mergeAliasEntries(entries: UnifiedModelEntry[], options: UnifiedModelEntriesOptions): UnifiedModelEntry[] {
  if (!options.aliasPreferences) return entries;
  const groups = options.providers.flatMap((provider) => markedSelectionAliasGroups(provider,
    (agent, modelId) => options.aliasPreferences!(provider.id, agent, modelId)));
  const emitted = new Set<string>();
  return entries.flatMap((entry) => {
    const group = groups.find((g) => g.providerId === entry.providerId &&
      Object.values(g.members).some((models) => models?.some((m) => m.id === entry.modelId)));
    if (!group) return [entry];
    const key = `${group.providerId}:${group.keyModelId}`;
    if (emitted.has(key)) return [];
    emitted.add(key);
    const aliases = entries.filter((candidate) => candidate.providerId === group.providerId &&
      Object.values(group.members).some((models) => models?.some((m) => m.id === candidate.modelId)));
    if (aliases.length < 2) return aliases;
    const preferred = aliases.find((a) => a.modelId === group.keyModelId) ?? aliases[0];
    const capabilities: UnifiedModelEntry['capabilities'] = {};
    for (const agent of UNIFIED_AGENT_PRIORITY) {
      const kept = options.keepModel?.agent === agent && options.keepModel.providerId === group.providerId
        ? aliases.find((a) => a.capabilities[agent]?.wireModelId === options.keepModel!.modelId) : undefined;
      const source = kept ?? (preferred.capabilities[agent] ? preferred : aliases.find((a) => a.capabilities[agent]));
      if (source?.capabilities[agent]) capabilities[agent] = source.capabilities[agent];
    }
    const candidates = UNIFIED_AGENT_PRIORITY.filter((agent) => capabilities[agent]);
    return [{ ...preferred, modelId: group.keyModelId, candidates, capabilities, aliasEntries: aliases }];
  });
}

export function partitionEntriesByNativeAgent(
  entries: readonly UnifiedModelEntry[],
  targetAgent: AgentKind,
): { native: UnifiedModelEntry[]; compatible: UnifiedModelEntry[] } {
  const native: UnifiedModelEntry[] = [];
  const compatible: UnifiedModelEntry[] = [];
  for (const entry of entries) {
    const guestElsewhere = entry.nativeAgent !== null && entry.nativeAgent !== targetAgent;
    (guestElsewhere ? compatible : native).push(entry);
  }
  return { native, compatible };
}

export function sortEntriesForAgent(
  entries: readonly UnifiedModelEntry[],
  targetAgent: AgentKind,
): UnifiedModelEntry[] {
  const { native, compatible } = partitionEntriesByNativeAgent(entries, targetAgent);
  return [...native, ...compatible];
}

export function resolveStoredModelEntry(
  entries: readonly UnifiedModelEntry[], providerId: string, modelId: string,
): UnifiedModelEntry | undefined {
  const candidates = entries.filter(entry => entry.providerId === providerId);
  const explicit = candidates.find(entry => entry.enginePreferenceId === modelId);
  if (explicit) return explicit;
  const legacy = candidates.filter(entry => entry.enginePreferenceId
    && unifiedModelKeyId(entry.modelId) === modelId);
  if (legacy.length) return legacy.length === 1 && legacy[0].legacyEnginePreferenceId === modelId
    ? legacy[0] : undefined;
  return candidates.find(entry => entry.modelId === modelId)
    ?? candidates.find(entry => Object.values(entry.capabilities).some(capability => capability?.wireModelId === modelId))
    ?? candidates.find(entry => entry.aliasEntries &&
      resolveStoredModelEntry(entry.aliasEntries, providerId, modelId) !== undefined);
}

export function displayNameOfStoredModelId(modelId: string): string {
  try {
    const parts: unknown = JSON.parse(modelId);
    if (Array.isArray(parts) && parts.length === 2 && parts[0] === 'magpie-route'
      && typeof parts[1] === 'string' && parts[1]) return parts[1];
  } catch { }
  return modelId;
}
