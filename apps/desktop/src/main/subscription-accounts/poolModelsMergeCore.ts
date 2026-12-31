import type { CatalogModel } from '@cindy/model-providers';

export interface ClaudePoolAccountModelEntry {
  authenticated: boolean;
  snapshotMatchesAuth: boolean;
  models?: readonly CatalogModel[];
  failed?: boolean;
}

export function mergeSubscriptionPoolClaudeModels(
  entries: readonly ClaudePoolAccountModelEntry[],
): CatalogModel[] | null {
  const models = new Map<string, CatalogModel>();
  let discoveryUnavailable = false;
  for (const entry of entries) {
    if (!entry.authenticated) continue;
    if (!entry.snapshotMatchesAuth || !entry.models || (entry.failed && entry.models.length === 0)) {
      discoveryUnavailable = true;
      continue;
    }
    for (const model of entry.models) {
      if (!models.has(model.id)) models.set(model.id, model);
    }
  }
  if (models.size === 0 && discoveryUnavailable) return null;
  return [...models.values()];
}

export interface CodexPoolAccountModelEntry {
  authenticated: boolean;
  snapshotMatchesAuth: boolean;
  models?: readonly CatalogModel[];
  retainedDisplayModels?: readonly CatalogModel[];
}

export function mergeSubscriptionPoolCodexModels(
  entries: readonly CodexPoolAccountModelEntry[],
  options: { includeRetainedDisplay?: boolean } = {},
): CatalogModel[] {
  const models = new Map<string, CatalogModel>();
  const retainedDisplayModels = new Map<string, CatalogModel>();
  for (const entry of entries) {
    if (!entry.authenticated || !entry.snapshotMatchesAuth || !entry.models) continue;
    for (const model of entry.models) {
      if (!models.has(model.id)) models.set(model.id, model);
    }
    if (options.includeRetainedDisplay && entry.retainedDisplayModels) {
      for (const model of entry.retainedDisplayModels) {
        if (!retainedDisplayModels.has(model.id)) retainedDisplayModels.set(model.id, model);
      }
    }
  }
  for (const [id, model] of retainedDisplayModels) {
    if (!models.has(id)) models.set(id, model);
  }
  return [...models.values()];
}
