/**
 * Where the quota panel gets the routes it draws.
 *
 * The model-groups runtime depends on the quota overview (routes are picked by quota), so the
 * overview cannot import it back. The runtime registers its catalog refresh here instead; without
 * one (tests, a process that has no runtime) the stored config is read as it is.
 */

import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import { onModelGroupsStoredChanged, readModelGroupsConfig } from '../model-groups/store.js';

export interface MenubarRouteCatalogRefreshOptions {
  /** How old the other computers' catalogs may be before this read asks them again. */
  remoteMaxAgeMs?: number;
}

let refreshCatalog: ((options: MenubarRouteCatalogRefreshOptions) => Promise<void>) | null = null;

/** Called by the model-groups runtime: brings merged providers up to date with the connections. */
export function registerMenubarRouteCatalogRefresh(refresh: (options: MenubarRouteCatalogRefreshOptions) => Promise<void>): void {
  refreshCatalog = refresh;
}

/** Effective config: the user's routes plus the merged providers built from current connections. */
export async function readMenubarRouteConfig(options: MenubarRouteCatalogRefreshOptions = {}): Promise<ModelGroupsConfig> {
  // A failed refresh keeps the last catalog; the routes it built are still the user's routes.
  await refreshCatalog?.(options).catch(() => undefined);
  return readModelGroupsConfig();
}

/** Fires when the user edits routes, so an open panel follows without waiting for the next read. */
export function onMenubarRouteConfigChanged(listener: () => void): () => void {
  return onModelGroupsStoredChanged(listener);
}
