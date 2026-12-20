import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { onModelGroupRemoteCatalogChanged, onModelGroupsStoredChanged, readModelGroupsConfig } from '../model-groups/store.js';

export interface MenubarRouteCatalogRefreshOptions {
  remoteMaxAgeMs?: number;
}

let refreshCatalog: ((options: MenubarRouteCatalogRefreshOptions) => Promise<void>) | null = null;
let invalidateRemote: (() => void) | undefined;

export function registerMenubarRouteCatalogRefresh(
  refresh: (options: MenubarRouteCatalogRefreshOptions) => Promise<void>,
  invalidate?: () => void,
): void {
  refreshCatalog = refresh;
  invalidateRemote = invalidate;
}

export function invalidateMenubarRemoteCatalog(): void {
  invalidateRemote?.();
}

export async function readMenubarRouteConfig(options: MenubarRouteCatalogRefreshOptions = {}): Promise<ModelGroupsConfig> {
  await refreshCatalog?.(options).catch(() => undefined);
  return readModelGroupsConfig();
}

export function onMenubarRouteConfigChanged(listener: () => void): () => void {
  const offStored = onModelGroupsStoredChanged(listener);
  const offRemote = onModelGroupRemoteCatalogChanged(listener);
  return () => {
    offStored();
    offRemote();
  };
}
