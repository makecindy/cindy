import { EFFORT_VALUES, inheritSelectionAliasPreferences, type AgentKind, type CatalogModel } from '@cindy/model-providers';

import { modelBrand, type ModelBrand } from '@/lib/modelDisplayNames';
import type { UnionModelRow } from './UnifiedModelList';
export { modelBrand, type ModelBrand } from '@/lib/modelDisplayNames';

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
function normalizedName(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/([a-z])(?=\d)/gi, '$1 ')
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function compareModelNames(
  a: Pick<CatalogModel, 'id' | 'name'>,
  b: Pick<CatalogModel, 'id' | 'name'>,
): number {
  const an = normalizedName(a.name);
  const bn = normalizedName(b.name);
  const family = (name: string) => name.split(/\d/, 1)[0]!.trim();
  return (
    collator.compare(family(an), family(bn)) ||
    collator.compare(bn, an) ||
    collator.compare(a.id, b.id)
  );
}

export function sortModelsForManagement<T extends Pick<CatalogModel, 'id' | 'name' | 'sortOrder'>>(
  models: readonly T[],
): T[] {
  const fullyOrdered = models.every((model) => typeof model.sortOrder === 'number');
  return [...models].sort((a, b) =>
    fullyOrdered ? a.sortOrder! - b.sortOrder! || compareModelNames(a, b) : compareModelNames(a, b),
  );
}

export const MANAGEMENT_KIND_ORDER = [
  'chat',
  'image',
  'video',
  'audio',
  'tts',
  'stt',
  'realtime',
  'embedding',
  'decision',
  'rerank',
  'compression',
  'other',
] as const;
export type ManagementKind = (typeof MANAGEMENT_KIND_ORDER)[number];
export type ManagementView = 'brand' | 'model';

export function groupModelsForManagement<T extends Pick<CatalogModel, 'id' | 'name' | 'sortOrder'>>(
  models: readonly T[],
  view: ManagementView,
  kindOf: (model: T) => ManagementKind,
): Array<{ key: string; kind: ManagementKind; brand?: ModelBrand; models: T[] }> {
  const groups = new Map<
    string,
    { key: string; kind: ManagementKind; brand?: ModelBrand; models: T[] }
  >();
  for (const model of models) {
    const kind = kindOf(model);
    const brand = view === 'brand' && kind === 'chat' ? modelBrand(model) : undefined;
    const key = brand ? `${kind}:${brand.key}` : kind;
    let group = groups.get(key);
    if (!group) {
      group = { key, kind, ...(brand ? { brand } : {}), models: [] };
      groups.set(key, group);
    }
    group.models.push(model);
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        MANAGEMENT_KIND_ORDER.indexOf(a.kind) - MANAGEMENT_KIND_ORDER.indexOf(b.kind) ||
        (a.brand
          ? b.brand
            ? collator.compare(a.brand.label, b.brand.label)
            : -1
          : b.brand
            ? 1
            : 0),
    )
    .map((group) => ({ ...group, models: sortModelsForManagement(group.models) }));
}

export function primaryModelAgent(providerId: string, agents: readonly AgentKind[]) {
  const preferred = providerId === 'openai' ? 'codex' : providerId === 'anthropic' ? 'claude-code' : 'pi';
  return agents.find(agent => agent === preferred) ?? agents[0] ?? null;
}

export function rememberedModelEffort(
  aliasRows: UnionModelRow['aliasRows'],
  agent: AgentKind,
  modelId: string,
  read: (agent: AgentKind, modelId: string) => string | undefined,
) {
  if (!aliasRows) return read(agent, modelId);
  return inheritSelectionAliasPreferences(aliasRows.flatMap(({ byAgent }) => {
    const alias = byAgent[agent];
    return alias ? [{ modelId: alias.id, preferences: { effort: read(agent, alias.id) } }] : [];
  }))?.preferences.effort;
}

export function modelEffortSelection(providerId: string, entries: readonly {
  agent: AgentKind;
  model: CatalogModel;
  saved: string | undefined;
}[]) {
  const adjustable = entries.filter(({ model }) => model.efforts?.length).map(({ agent, model, saved }) => ({
    agent,
    model,
    value: model.efforts.find(level => level === saved) ?? model.defaultEffort,
  }));
  const efforts = EFFORT_VALUES.filter(level => adjustable.some(({ model }) => model.efforts.includes(level)));
  const primary = primaryModelAgent(providerId, adjustable.map(entry => entry.agent));
  const currentEffort = adjustable.find(entry => entry.agent === primary)?.value ?? null;
  const mixedEfforts = adjustable.some(({ value }) => value !== currentEffort) ? adjustable : [];
  return { efforts, currentEffort, mixedEfforts };
}
