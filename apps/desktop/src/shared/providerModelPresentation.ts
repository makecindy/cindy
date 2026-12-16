import {
  modelSupplierLabel,
  type CatalogModel,
  type DiscoveredModelSource,
  type ProviderView,
} from '@cindy/model-providers';
import { isMagpieProviderView } from './magpieIdentity.js';

export const ROUTING_GROUP_KEY = 'routing';
export const OTHER_GROUP_KEY = 'other';

export interface ProviderModelPresentationPrefs {
  groupOrder?: string[];
  modelOrderByGroup?: Record<string, string[]>;
  hiddenGroups?: Record<string, true>;
}

export interface ModelGroupDescriptor {
  groupKey: string;
  groupLabel: string;
  isRouting: boolean;
}

export interface EffectiveModelGroup<T> extends ModelGroupDescriptor {
  groupHidden: boolean;
  models: T[];
}

export interface SelectEffectiveModelsResult<T> {
  groups: EffectiveModelGroup<T>[];
  orderedModels: T[];
  visibleModels: T[];
  hasOrderOverride: boolean;
}

export function isGroupedPresentationProvider(provider: ProviderView): boolean {
  if (isMagpieProviderView(provider)) return true;
  const allModels = Object.values(provider.models).flatMap((list) => list ?? []);
  return allModels.some((model) => model.discoveredSource?.kind === 'magpie');
}

export function resolveModelGroupInfo(
  model: Pick<CatalogModel, 'id'> & { discoveredSource?: DiscoveredModelSource },
): ModelGroupDescriptor {
  if (model.id.startsWith('auto/')) {
    return {
      groupKey: ROUTING_GROUP_KEY,
      groupLabel: ROUTING_GROUP_KEY,
      isRouting: true,
    };
  }
  if (model.discoveredSource?.kind === 'magpie') {
    const providerId = model.discoveredSource.providerId.trim();
    const label = modelSupplierLabel(model.discoveredSource) ?? providerId;
    return {
      groupKey: `supplier:${providerId.toLowerCase()}`,
      groupLabel: label,
      isRouting: false,
    };
  }
  return {
    groupKey: OTHER_GROUP_KEY,
    groupLabel: OTHER_GROUP_KEY,
    isRouting: false,
  };
}

export function hasProviderOrderOverride(
  prefs: ProviderModelPresentationPrefs | undefined,
): boolean {
  if (!prefs) return false;
  if (prefs.groupOrder && prefs.groupOrder.length > 0) return true;
  if (prefs.modelOrderByGroup) {
    for (const order of Object.values(prefs.modelOrderByGroup)) {
      if (order.length > 0) return true;
    }
  }
  return false;
}

export function reorderListItem<T>(
  list: readonly T[],
  fromIndex: number,
  toIndex: number,
): T[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);
  if (moved === undefined) return [...list];
  next.splice(toIndex, 0, moved);
  return next;
}

export function selectEffectiveModels<T>(args: {
  items: readonly T[];
  getModel: (item: T) => Pick<CatalogModel, 'id'> & { discoveredSource?: DiscoveredModelSource };
  prefs?: ProviderModelPresentationPrefs;
  isItemIndividuallyEnabled?: (item: T) => boolean;
}): SelectEffectiveModelsResult<T> {
  const { items, getModel, prefs, isItemIndividuallyEnabled } = args;
  const bucketOrder: string[] = [];
  const buckets = new Map<string, { info: ModelGroupDescriptor; items: T[] }>();

  for (const item of items) {
    const info = resolveModelGroupInfo(getModel(item));
    let bucket = buckets.get(info.groupKey);
    if (!bucket) {
      bucket = { info, items: [] };
      buckets.set(info.groupKey, bucket);
      bucketOrder.push(info.groupKey);
    }
    bucket.items.push(item);
  }

  let effectiveGroupKeys: string[];
  if (prefs?.groupOrder && prefs.groupOrder.length > 0) {
    const seen = new Set<string>();
    effectiveGroupKeys = [];
    for (const key of prefs.groupOrder) {
      if (buckets.has(key) && !seen.has(key)) {
        seen.add(key);
        effectiveGroupKeys.push(key);
      }
    }
    for (const key of bucketOrder) {
      if (!seen.has(key)) {
        seen.add(key);
        effectiveGroupKeys.push(key);
      }
    }
  } else {
    effectiveGroupKeys = bucketOrder.includes(ROUTING_GROUP_KEY)
      ? [ROUTING_GROUP_KEY, ...bucketOrder.filter((key) => key !== ROUTING_GROUP_KEY)]
      : [...bucketOrder];
  }

  const hiddenGroups = prefs?.hiddenGroups ?? {};
  const modelOrderByGroup = prefs?.modelOrderByGroup ?? {};

  const groups: EffectiveModelGroup<T>[] = effectiveGroupKeys.map((groupKey) => {
    const bucket = buckets.get(groupKey)!;
    const overrideIds = modelOrderByGroup[groupKey];
    let orderedGroupItems: T[];
    if (overrideIds && overrideIds.length > 0) {
      const byId = new Map<string, T[]>();
      for (const item of bucket.items) {
        const id = getModel(item).id;
        const list = byId.get(id);
        if (list) list.push(item);
        else byId.set(id, [item]);
      }
      const seenIds = new Set<string>();
      orderedGroupItems = [];
      for (const id of overrideIds) {
        if (seenIds.has(id)) continue;
        const matched = byId.get(id);
        if (!matched) continue;
        seenIds.add(id);
        orderedGroupItems.push(...matched);
      }
      for (const item of bucket.items) {
        const id = getModel(item).id;
        if (!seenIds.has(id)) {
          orderedGroupItems.push(item);
        }
      }
    } else {
      orderedGroupItems = [...bucket.items];
    }

    return {
      ...bucket.info,
      groupHidden: hiddenGroups[groupKey] === true,
      models: orderedGroupItems,
    };
  });

  const orderedModels = groups.flatMap((group) => group.models);
  const visibleModels = groups.flatMap((group) => {
    if (group.groupHidden) return [];
    if (!isItemIndividuallyEnabled) return group.models;
    return group.models.filter(isItemIndividuallyEnabled);
  });

  return {
    groups,
    orderedModels,
    visibleModels,
    hasOrderOverride: hasProviderOrderOverride(prefs),
  };
}

export function applyPresentationOrderToUnifiedEntries<
  T extends {
    providerId: string;
    modelId: string;
    discoveredSource?: DiscoveredModelSource;
    sortOrder?: number;
  },
>(
  entries: readonly T[],
  providers: readonly ProviderView[],
  getPrefs: (providerId: string) => ProviderModelPresentationPrefs | undefined,
): T[] {
  const providerById = new Map(providers.map((provider) => [provider.id, provider]));
  const groupedIndicesByProvider = new Map<string, number[]>();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const provider = providerById.get(entry.providerId);
    const prefs = getPrefs(entry.providerId);
    if (!((provider && isGroupedPresentationProvider(provider)) || hasProviderOrderOverride(prefs))) {
      continue;
    }
    const list = groupedIndicesByProvider.get(entry.providerId);
    if (list) list.push(i);
    else groupedIndicesByProvider.set(entry.providerId, [i]);
  }

  if (groupedIndicesByProvider.size === 0) {
    return [...entries];
  }

  const next = [...entries];
  for (const [providerId, indices] of groupedIndicesByProvider.entries()) {
    const subset = indices.map((index) => entries[index]!);
    const prefs = getPrefs(providerId);
    const provider = providerById.get(providerId);
    const catalogById = new Map<string, CatalogModel>();
    for (const agent of provider?.agents ?? []) {
      for (const model of provider?.models[agent] ?? []) {
        if (!catalogById.has(model.id)) catalogById.set(model.id, model);
      }
    }
    const { orderedModels } = selectEffectiveModels({
      items: subset,
      getModel: (entry) => catalogById.get(entry.modelId) ?? {
        id: entry.modelId,
        discoveredSource: entry.discoveredSource,
      },
      prefs,
    });
    const orderByEntry = new Map<T, number>();
    orderedModels.forEach((entry, orderIndex) => {
      orderByEntry.set(entry, orderIndex);
    });
    for (const index of indices) {
      const entry = entries[index]!;
      const sortOrder = orderByEntry.get(entry);
      if (sortOrder !== undefined && entry.sortOrder !== sortOrder) {
        next[index] = { ...entry, sortOrder };
      }
    }
  }
  return next;
}
