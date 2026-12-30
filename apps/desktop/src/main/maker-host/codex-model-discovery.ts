import { app } from 'electron';
import path from 'node:path';
import type { CatalogModel } from '@cindy/model-providers';
import { desktopMakerLogger } from './logger-adapter.js';
import { isNativeProviderAuthBound } from './nativeProviderAuthBinding.js';
import {
  CODEX_MODELS_CACHE_MAX_AGE_MS,
  isCodexModelsCacheStale,
  isCodexModelsCacheStaleInHome,
  readCodexDiscoveredModelsForAuthRefresh as readCodexDiscoveredModelsForAuthRefreshCore,
  readCodexDiscoveredModelsFromHome,
} from './codexModelDiscoveryCore.js';

export { mapCodexModelsToCatalog, mapCodexAppServerModelsToCatalog } from './codexModelMapping.js';
export { CODEX_MODELS_CACHE_MAX_AGE_MS, isCodexModelsCacheStale };

function desktopCodexHome(): string {
  return path.join(app.getPath('userData'), 'codex-home');
}

export function readCodexDiscoveredModels(): Promise<CatalogModel[] | null> {
  return readCodexDiscoveredModelsFromHome(desktopCodexHome(), isNativeProviderAuthBound('openai'), {
    userDataDir: app.getPath('userData'),
    warn: (message, fields) => desktopMakerLogger.warn(message, fields),
  });
}

export function isDesktopCodexModelsCacheStale(currentCodexVersion: string): Promise<boolean> {
  return isCodexModelsCacheStaleInHome(desktopCodexHome(), currentCodexVersion);
}

export function readCodexDiscoveredModelsForAuthRefresh(
  read: () => Promise<CatalogModel[] | null> = readCodexDiscoveredModels,
): Promise<CatalogModel[]> {
  return readCodexDiscoveredModelsForAuthRefreshCore(read);
}
