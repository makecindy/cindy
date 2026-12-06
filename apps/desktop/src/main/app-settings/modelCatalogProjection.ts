import { isModelVisible, type ProviderView } from '@cindy/model-providers';

/**
 * What an Agent reads from `list_model_providers`: providers first, one provider's models on request.
 *
 * 2026-11-28: the tool returned the settings page's whole catalog (every provider × three engines ×
 * every model with routing, pricing and interface metadata), 320 KB in one call. That spends the
 * caller's context on fields it never uses, and an Agent running on another computer could not read
 * it at all: its harness spilled the result into a file on that computer, while the Agent's file and
 * shell tools run on the task's computer.
 *
 * The provider list carries what the next call needs (exact ids, state, counts). Models are read one
 * provider at a time, filtered and paged, with only the fields the model tools take or decide on.
 */
type CatalogState = {
  providers: ProviderView[];
  providerOrder: string[];
  modelVisibilityOverrides: Record<string, boolean>;
};
export interface ModelCatalogQuery {
  providerId?: string;
  agent?: string;
  query?: string;
  offset?: number;
  limit?: number;
}

const DEFAULT_PAGE = 60;
const MAX_PAGE = 200;
/** A page ends early at about this many characters of rows, well below any harness's result limit. */
const PAGE_CHAR_BUDGET = 24_000;
const MEDIA_LISTS = [
  ['image', 'imageModels'], ['video', 'videoModels'], ['audio', 'audioModels'],
  ['evaluation', 'evaluationModels'], ['embedding', 'embeddingModels'],
] as const;

function summarizeProvider(provider: ProviderView) {
  const models: Record<string, number> = {};
  for (const [agent, list] of Object.entries(provider.models ?? {})) if (list?.length) models[agent] = list.length;
  for (const [kind, field] of MEDIA_LISTS) if (provider[field]?.length) models[kind] = provider[field]!.length;
  return {
    id: provider.id, name: provider.name, source: provider.source, agents: provider.agents, connected: provider.connected,
    ...(provider.suspended ? { suspended: true } : {}),
    ...(provider.hidden ? { hidden: true } : {}),
    ...(provider.removed ? { removed: true } : {}),
    ...(provider.subscriptionAccountPool ? { subscriptionAccountPool: provider.subscriptionAccountPool } : {}),
    ...(provider.subscriptionPoolAlias ? { subscriptionPoolAlias: true } : {}),
    ...(provider.subscriptionPoolTarget ? { subscriptionPoolTarget: provider.subscriptionPoolTarget } : {}),
    ...(provider.remoteInvocationEnabled !== undefined ? { remoteInvocationEnabled: provider.remoteInvocationEnabled } : {}),
    ...(provider.disableOverrideCount ? { disableOverrideCount: provider.disableOverrideCount } : {}),
    ...(provider.modelDiscoveryFailure ? { modelDiscoveryFailure: provider.modelDiscoveryFailure.kind } : {}),
    models,
  };
}

function modelRows(provider: ProviderView, overrides: Record<string, boolean>, limits: Record<string, number>) {
  const rows: Array<Record<string, unknown> & { id: string; name: string; agent?: string; kind: string }> = [];
  for (const [agent, list] of Object.entries(provider.models ?? {})) {
    for (const model of list ?? []) {
      const key = `${agent}:${provider.id}:${model.id}`;
      const override = overrides[key];
      const contextLimitOverride = limits[key];
      rows.push({
        kind: 'chat', agent, id: model.id, name: model.name,
        ...(model.mode ? { mode: model.mode } : {}),
        ...(model.modalities ? { modalities: model.modalities } : {}),
        contextWindow: model.contextWindow,
        ...(contextLimitOverride !== undefined ? { contextLimitOverride } : {}),
        ...(model.efforts?.length ? { efforts: model.efforts, defaultEffort: model.defaultEffort } : {}),
        ...(model.supportsFastMode ? { supportsFastMode: true } : {}),
        ...(model.availability && model.availability !== 'available' ? { availability: model.availability } : {}),
        ...(model.disabled ? { disabled: true } : {}),
        visible: isModelVisible(override, model.defaultEnabled),
        ...(override !== undefined ? { visibilityCustomized: true } : {}),
      });
    }
  }
  for (const [kind, field] of MEDIA_LISTS) {
    for (const model of provider[field] ?? []) {
      rows.push({
        kind, id: model.id, name: model.name,
        ...(model.mode ? { mode: model.mode } : {}),
        ...(model.modalities ? { modalities: model.modalities } : {}),
        ...(model.sourceAgents?.length ? { agents: model.sourceAgents } : model.sourceAgent ? { agents: [model.sourceAgent] } : {}),
        ...(model.availability && model.availability !== 'available' ? { availability: model.availability } : {}),
        ...(model.disabled ? { disabled: true } : {}),
      });
    }
  }
  return rows;
}

export function projectModelCatalog(state: CatalogState, query: ModelCatalogQuery, readContextLimits: () => Record<string, number>): Record<string, unknown> {
  if (!query.providerId) {
    return {
      providers: state.providers.map(summarizeProvider), providerOrder: state.providerOrder,
      next: '型号按供应商读取：list_model_providers({providerId})，可加 agent、query、offset、limit。models 为各引擎与媒体类别的型号数量。',
    };
  }
  const provider = state.providers.find(entry => entry.id === query.providerId);
  if (!provider) {
    return { providers: [], models: [], total: 0, offset: 0, nextOffset: null,
      message: '没有这个供应商；省略 providerId 查看全部供应商的准确 ID。' };
  }
  const needle = query.query?.trim().toLowerCase();
  const matching = modelRows(provider, state.modelVisibilityOverrides, readContextLimits()).filter(row =>
    (!query.agent || row.agent === query.agent || (Array.isArray(row.agents) && row.agents.includes(query.agent))) &&
    (!needle || row.id.toLowerCase().includes(needle) || row.name.toLowerCase().includes(needle)));
  const offset = Math.min(Math.max(query.offset ?? 0, 0), matching.length);
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
  const page: typeof matching = [];
  let chars = 0;
  for (const row of matching.slice(offset, offset + limit)) {
    chars += JSON.stringify(row).length;
    if (page.length && chars > PAGE_CHAR_BUDGET) break;
    page.push(row);
  }
  const nextOffset = offset + page.length < matching.length ? offset + page.length : null;
  return {
    providers: [summarizeProvider(provider)], models: page, total: matching.length, offset, nextOffset,
    ...(nextOffset !== null ? { next: `还有型号未列出：用 offset=${nextOffset} 继续，或用 agent、query 缩小范围。` } : {}),
  };
}

/** The settings page's catalog as plugins have always received it, limited to one provider when asked. */
export function fullModelCatalog<T extends CatalogState>(state: T, providerId: string | undefined): T {
  return { ...state, providers: providerId ? state.providers.filter(provider => provider.id === providerId) : state.providers };
}
