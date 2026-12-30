import fsp from 'node:fs/promises';
import path from 'node:path';
import type { CatalogModel } from '@cindy/model-providers';
import { isBinaryVersionNotOlder, normalizeBinaryVersion } from '../agent-binaries/binary-version-probe.js';
import { shouldSuppressLocalCodexAuth } from './codex-auth-invalidation.js';
import {
  filterOfficialOpenAiCodexModels,
  inspectCodexConfigExternalOverrides,
  reportCodexExternalConfigOverrideOnce,
  reportCodexNonOfficialModelsFilteredOnce,
  type CodexConfigInspectionOptions,
} from './codexConfigIsolationCore.js';
import { mapCodexModelsToCatalog } from './codexModelMapping.js';

export { mapCodexModelsToCatalog, mapCodexAppServerModelsToCatalog } from './codexModelMapping.js';

export const CODEX_MODELS_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function hasActiveCodexOAuthInHome(
  codexHome: string,
  isBound: boolean,
): Promise<boolean> {
  if (!isBound) return false;
  const authPath = path.join(codexHome, 'auth.json');
  if (shouldSuppressLocalCodexAuth(codexHome, authPath)) return false;
  try {
    const raw: unknown = JSON.parse(await fsp.readFile(authPath, 'utf-8'));
    const accessToken = (raw as { tokens?: { access_token?: unknown } } | null)?.tokens
      ?.access_token;
    return typeof accessToken === 'string' && accessToken.length > 0;
  } catch {
    return false;
  }
}

export async function readCodexDiscoveredModelsFromHome(
  codexHome: string,
  isBound: boolean,
  options: Required<Pick<CodexConfigInspectionOptions, 'userDataDir' | 'warn'>>,
): Promise<CatalogModel[] | null> {
  if (!(await hasActiveCodexOAuthInHome(codexHome, isBound))) return [];
  const scope = 'codex-models-cache';
  const overrides = await inspectCodexConfigExternalOverrides(codexHome, { ...options, diagnosticScope: scope });
  reportCodexExternalConfigOverrideOnce(scope, codexHome, overrides, options.warn);
  if (overrides.hasExternalOverride) return null;
  try {
    const raw: unknown = JSON.parse(
      await fsp.readFile(path.join(codexHome, 'models_cache.json'), 'utf-8'),
    );
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { models?: unknown }).models)) {
      return null;
    }
    const filtered = filterOfficialOpenAiCodexModels(mapCodexModelsToCatalog(raw));
    reportCodexNonOfficialModelsFilteredOnce(scope, filtered.rejectedCount, options.warn);
    return filtered.models;
  } catch {
    return null;
  }
}

export function isCodexModelsCacheStale(
  raw: unknown,
  currentCodexVersion: string,
  now: number = Date.now(),
): boolean {
  if (!raw || typeof raw !== 'object') return true;
  const { client_version: clientVersion, fetched_at: fetchedAt } = raw as {
    client_version?: unknown;
    fetched_at?: unknown;
  };
  const cacheVersion =
    typeof clientVersion === 'string' ? normalizeBinaryVersion(clientVersion) : null;
  const current = normalizeBinaryVersion(currentCodexVersion);
  if (!cacheVersion || (current && !isBinaryVersionNotOlder(cacheVersion, current))) return true;
  const fetched = typeof fetchedAt === 'string' ? Date.parse(fetchedAt) : Number.NaN;
  return !Number.isFinite(fetched) || now - fetched > CODEX_MODELS_CACHE_MAX_AGE_MS;
}

export async function isCodexModelsCacheStaleInHome(
  codexHome: string,
  currentCodexVersion: string,
  now: number = Date.now(),
): Promise<boolean> {
  try {
    const raw: unknown = JSON.parse(
      await fsp.readFile(path.join(codexHome, 'models_cache.json'), 'utf-8'),
    );
    return isCodexModelsCacheStale(raw, currentCodexVersion, now);
  } catch {
    return true;
  }
}

export async function readCodexDiscoveredModelsForAuthRefresh(
  read: () => Promise<CatalogModel[] | null>,
): Promise<CatalogModel[]> {
  try {
    return (await read()) ?? [];
  } catch {
    return [];
  }
}
