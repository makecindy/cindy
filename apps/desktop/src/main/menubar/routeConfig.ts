import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { onModelGroupRemoteCatalogChanged, onModelGroupsStoredChanged, readModelGroupsConfig } from '../model-groups/store.js';

export interface MenubarRouteCatalogRefreshOptions {
  remoteMaxAgeMs?: number;
}

let refreshCatalog: ((options: MenubarRouteCatalogRefreshOptions) => Promise<void>) | null = null;
interface RemoteCatalogRecovery {
  needsRemoteCatalogRecovery(peer: string | null): boolean;
  invalidateRemoteCatalogs(): void;
}

let recovery: RemoteCatalogRecovery | undefined;

export function registerMenubarRouteCatalogRefresh(
  refresh: (options: MenubarRouteCatalogRefreshOptions) => Promise<void>,
  remote?: RemoteCatalogRecovery,
): void {
  refreshCatalog = refresh;
  recovery = remote;
}

export function needsMenubarRemoteCatalogRecovery(peer: string | null): boolean {
  return recovery?.needsRemoteCatalogRecovery(peer) ?? false;
}

export function invalidateMenubarRemoteCatalog(): void {
  recovery?.invalidateRemoteCatalogs();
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
