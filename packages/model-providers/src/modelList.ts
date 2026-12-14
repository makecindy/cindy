import type { AgentKind, CatalogModel, ProviderAccess } from './types.js';
import {
  connectedProvidersForAgent,
  providersForAgent,
  type ProviderView,
} from './registry.js';
import {
  isAgentSelectableModel,
  isModelSelectableForNewRoute,
} from './classification.js';

export interface ModelSourceMeta {
  sourceProviderId: string;
  sourceAccess?: ProviderAccess;
  sourceConnected: boolean;
}

export interface ModelListEntry extends CatalogModel, ModelSourceMeta {}

export type ProviderScope = 'all-for-agent' | 'connected-for-agent' | 'as-given';

export interface DeriveModelListOptions {
  providers: readonly ProviderView[];
  agent: AgentKind;
  providerScope?: ProviderScope;
  isVisible?: (providerId: string, model: CatalogModel) => boolean;
  includeHiddenProviders?: boolean;
  dedupe?: 'first-wins' | 'none';
  excludeProvider?: (provider: ProviderView) => boolean;
  excludeModel?: (model: CatalogModel, provider: ProviderView) => boolean;
  keepSelected?: { providerId: string | null; modelId: string };
  includePaymentRequired?: boolean;
}

function resolveRail(
  providers: readonly ProviderView[],
  agent: AgentKind,
  scope: ProviderScope,
): readonly ProviderView[] {
  switch (scope) {
    case 'connected-for-agent':
      return connectedProvidersForAgent([...providers], agent);
    case 'as-given':
      return providers;
    default:
      return providersForAgent([...providers], agent);
  }
}

function matchesSelected(
  keep: DeriveModelListOptions['keepSelected'],
  providerId: string,
  modelId: string,
): boolean {
  if (!keep) return false;
  if (keep.modelId !== modelId) return false;
  return keep.providerId === null || keep.providerId === providerId;
}

export function deriveModelList(opts: DeriveModelListOptions): ModelListEntry[] {
  const {
    providers,
    agent,
    providerScope = 'all-for-agent',
    isVisible,
    dedupe = 'first-wins',
    excludeProvider,
    excludeModel,
    keepSelected,
    includePaymentRequired = false,
    includeHiddenProviders = false,
  } = opts;

  const seenIndex = new Map<string, number>();
  const out: ModelListEntry[] = [];
  for (const provider of resolveRail(providers, agent, providerScope)) {
    if (excludeProvider?.(provider)) continue;
    for (const m of provider.models[agent] ?? []) {
      if (excludeModel?.(m, provider)) continue;
      const selected = matchesSelected(keepSelected, provider.id, m.id);
      if (provider.subscriptionPoolAlias && !(selected && keepSelected?.providerId === provider.id)) continue;
      const makeEntry = (): ModelListEntry => {
        const entry: ModelListEntry = {
          ...m,
          sourceProviderId: provider.id,
          sourceConnected: provider.connected,
        };
        if (provider.access !== undefined) entry.sourceAccess = provider.access;
        return entry;
      };
      const userProvider = provider.source === 'user';
      const selectable = selected || (includePaymentRequired && m.availability === 'requires_payment')
        ? isAgentSelectableModel(m, { userProvider })
        : isModelSelectableForNewRoute(m, { userProvider });
      if (!selectable) continue;
      if (dedupe === 'first-wins' && seenIndex.has(m.id)) {
        if (selected) {
          const i = seenIndex.get(m.id)!;
          if (!matchesSelected(keepSelected, out[i].sourceProviderId, out[i].id)) {
            out[i] = makeEntry();
          }
        }
        continue;
      }
      if (!selected && isVisible && ((provider.hidden === true && !includeHiddenProviders) || !isVisible(provider.id, m))) continue;
      if (dedupe === 'first-wins') seenIndex.set(m.id, out.length);
      out.push(makeEntry());
    }
  }
  return out;
}

export interface ModelListSection {
  provider: ProviderView;
  models: ModelListEntry[];
}

export function deriveModelSections(
  opts: Omit<DeriveModelListOptions, 'dedupe'> & { query?: string },
): ModelListSection[] {
  const {
    providers,
    agent,
    providerScope = 'all-for-agent',
    isVisible,
    excludeProvider,
    excludeModel,
    keepSelected,
    includePaymentRequired = false,
    includeHiddenProviders = false,
  } = opts;
  const q = (opts.query ?? '').trim().toLowerCase();

  const sections: ModelListSection[] = [];
  for (const provider of resolveRail(providers, agent, providerScope)) {
    if (excludeProvider?.(provider)) continue;
    const models: ModelListEntry[] = [];
    for (const m of provider.models[agent] ?? []) {
      if (excludeModel?.(m, provider)) continue;
      const selected = matchesSelected(keepSelected, provider.id, m.id);
      const userProvider = provider.source === 'user';
      const selectable = selected || (includePaymentRequired && m.availability === 'requires_payment')
        ? isAgentSelectableModel(m, { userProvider })
        : isModelSelectableForNewRoute(m, { userProvider });
      if (!selectable) continue;
      if (!selected && isVisible && ((provider.hidden === true && !includeHiddenProviders) || !isVisible(provider.id, m))) continue;
      if (q && !m.name.toLowerCase().includes(q) && !m.id.toLowerCase().includes(q)) continue;
      const entry: ModelListEntry = {
        ...m,
        sourceProviderId: provider.id,
        sourceConnected: provider.connected,
      };
      if (provider.access !== undefined) entry.sourceAccess = provider.access;
      models.push(entry);
    }
    if (models.length > 0) sections.push({ provider, models });
  }
  return sections;
}
