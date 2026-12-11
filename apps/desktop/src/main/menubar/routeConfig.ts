import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { onModelGroupsStoredChanged, readModelGroupsConfig } from '../model-groups/store.js';

export interface MenubarRouteCatalogRefreshOptions {
  remoteMaxAgeMs?: number;
}

let refreshCatalog: ((options: MenubarRouteCatalogRefreshOptions) => Promise<void>) | null = null;

export function registerMenubarRouteCatalogRefresh(refresh: (options: MenubarRouteCatalogRefreshOptions) => Promise<void>): void {
  refreshCatalog = refresh;
}

export async function readMenubarRouteConfig(options: MenubarRouteCatalogRefreshOptions = {}): Promise<ModelGroupsConfig> {
  await refreshCatalog?.(options).catch(() => undefined);
  return readModelGroupsConfig();
}

export function onMenubarRouteConfigChanged(listener: () => void): () => void {
  return onModelGroupsStoredChanged(listener);
}
