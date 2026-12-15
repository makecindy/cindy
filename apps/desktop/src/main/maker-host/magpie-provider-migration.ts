import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind, CustomProviderConfig } from '@cindy/model-providers';
import { decodeCatalogModelPin, encodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import {
  CANONICAL_MAGPIE_PROVIDER_ID,
  isDefaultMagpieEndpoint,
  isLegacyMagpieProviderId,
  isMagpieProviderConfig,
  normalizeMagpiePiModelsUrl,
} from '../../shared/magpieIdentity.js';

const AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

const PREF_FILES = {
  modelDisable: 'model-disable-prefs.json',
  providerOrder: 'provider-order-prefs.json',
  modelGroups: 'model-groups.json',
  auxiliaryModels: 'auxiliary-model-settings.json',
} as const;

export interface RemapResult<T> {
  changed: boolean;
  value: T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function remapProviderIdInModelDisablePrefs(
  raw: unknown,
  fromIds: ReadonlySet<string>,
  toId: string,
): RemapResult<Record<string, unknown>> {
  if (!isPlainObject(raw) || fromIds.size === 0) {
    return { changed: false, value: isPlainObject(raw) ? raw : {} };
  }
  let changed = false;
  const next: Record<string, unknown> = { ...raw };

  if (isPlainObject(raw.disabledModels)) {
    const updated: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw.disabledModels)) {
      const sep = key.indexOf(':');
      const prefix = sep > 0 ? key.slice(0, sep) : '';
      if (prefix && fromIds.has(prefix)) {
        const remappedKey = `${toId}${key.slice(sep)}`;
        if (!(remappedKey in updated)) updated[remappedKey] = value;
        changed = true;
      } else {
        updated[key] = value;
      }
    }
    if (changed) next.disabledModels = updated;
  }

  for (const section of ['disabledProviders', 'hiddenProviders'] as const) {
    const current = raw[section];
    if (!isPlainObject(current)) continue;
    let sectionChanged = false;
    const updated: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(current)) {
      if (fromIds.has(key)) {
        if (!(toId in updated)) updated[toId] = value;
        sectionChanged = true;
      } else {
        updated[key] = value;
      }
    }
    if (sectionChanged) {
      next[section] = updated;
      changed = true;
    }
  }

  return { changed, value: changed ? next : raw };
}

export function remapProviderIdInProviderOrderPrefs(
  raw: unknown,
  fromIds: ReadonlySet<string>,
  toId: string,
): RemapResult<Record<string, unknown>> {
  if (!isPlainObject(raw) || !Array.isArray(raw.providerOrder) || fromIds.size === 0) {
    return { changed: false, value: isPlainObject(raw) ? raw : {} };
  }
  let changed = false;
  const seen = new Set<string>();
  const nextOrder: unknown[] = [];
  for (const entry of raw.providerOrder) {
    if (typeof entry !== 'string') {
      nextOrder.push(entry);
      continue;
    }
    const mapped = fromIds.has(entry) ? toId : entry;
    if (mapped !== entry) changed = true;
    if (seen.has(mapped)) {
      changed = true;
      continue;
    }
    seen.add(mapped);
    nextOrder.push(mapped);
  }
  return changed
    ? { changed: true, value: { ...raw, providerOrder: nextOrder } }
    : { changed: false, value: raw };
}

function remapProviderIdField(
  node: unknown,
  fromIds: ReadonlySet<string>,
  toId: string,
): RemapResult<unknown> {
  if (Array.isArray(node)) {
    let changed = false;
    const mapped = node.map((item) => {
      const result = remapProviderIdField(item, fromIds, toId);
      if (result.changed) changed = true;
      return result.value;
    });
    return changed ? { changed: true, value: mapped } : { changed: false, value: node };
  }
  if (!isPlainObject(node)) {
    return { changed: false, value: node };
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'providerId' && typeof value === 'string' && fromIds.has(value)) {
      next[key] = toId;
      changed = true;
    } else {
      const child = remapProviderIdField(value, fromIds, toId);
      if (child.changed) changed = true;
      next[key] = child.value;
    }
  }
  return changed ? { changed: true, value: next } : { changed: false, value: node };
}

export function remapProviderIdInModelGroupsConfig(
  raw: unknown,
  fromIds: ReadonlySet<string>,
  toId: string,
): RemapResult<Record<string, unknown>> {
  if (!isPlainObject(raw) || fromIds.size === 0) {
    return { changed: false, value: isPlainObject(raw) ? raw : {} };
  }
  const result = remapProviderIdField(raw, fromIds, toId);
  return {
    changed: result.changed,
    value: (result.changed ? result.value : raw) as Record<string, unknown>,
  };
}

export function remapProviderIdInAuxiliaryModelSettings(
  raw: unknown,
  fromIds: ReadonlySet<string>,
  toId: string,
): RemapResult<Record<string, unknown>> {
  if (!isPlainObject(raw) || !Array.isArray(raw.models) || fromIds.size === 0) {
    return { changed: false, value: isPlainObject(raw) ? raw : {} };
  }
  let changed = false;
  const seen = new Set<string>();
  const nextModels: unknown[] = [];
  for (const entry of raw.models) {
    if (typeof entry !== 'string') {
      nextModels.push(entry);
      continue;
    }
    const decoded = decodeCatalogModelPin(entry);
    const mapped = decoded && fromIds.has(decoded.providerId)
      ? encodeCatalogModelPin({ ...decoded, providerId: toId })
      : entry;
    if (mapped !== entry) changed = true;
    if (seen.has(mapped)) {
      changed = true;
      continue;
    }
    seen.add(mapped);
    nextModels.push(mapped);
  }
  return changed
    ? { changed: true, value: { ...raw, models: nextModels } }
    : { changed: false, value: raw };
}

function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(filePath: string, data: Record<string, unknown>): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

function remapOwnerPrefFiles(
  ownerRoot: string,
  fromIds: ReadonlySet<string>,
  toId: string,
): string[] {
  const remappedFiles: string[] = [];
  const handlers: Array<{
    file: string;
    remap: (raw: unknown, ids: ReadonlySet<string>, target: string) => RemapResult<Record<string, unknown>>;
  }> = [
    { file: PREF_FILES.modelDisable, remap: remapProviderIdInModelDisablePrefs },
    { file: PREF_FILES.providerOrder, remap: remapProviderIdInProviderOrderPrefs },
    { file: PREF_FILES.modelGroups, remap: remapProviderIdInModelGroupsConfig },
    { file: PREF_FILES.auxiliaryModels, remap: remapProviderIdInAuxiliaryModelSettings },
  ];

  for (const { file, remap } of handlers) {
    const filePath = path.join(ownerRoot, file);
    const current = readJsonFile(filePath);
    if (!current) continue;
    const result = remap(current, fromIds, toId);
    if (!result.changed) continue;
    writeJsonFileAtomic(filePath, result.value);
    remappedFiles.push(file);
  }
  return remappedFiles;
}

export interface MigrateLegacyMagpieProviderDeps {
  ownerRoot: string;
  listProviders: () => Promise<readonly CustomProviderConfig[]>;
  saveProvider: (config: CustomProviderConfig) => Promise<void>;
  updateProvider?: (config: CustomProviderConfig) => Promise<void>;
  deleteProvider: (providerId: string) => Promise<void>;
  readSecret?: (providerId: string, agent: AgentKind) => Promise<string | null>;
  writeSecret?: (providerId: string, agent: AgentKind, secret: string) => Promise<void>;
  deleteSecret?: (providerId: string, agent: AgentKind) => Promise<void>;
  remapOrphanLegacyIds?: readonly string[];
}

export interface MigrateLegacyMagpieProviderResult {
  migrated: boolean;
  fromId?: string;
  toId?: string;
  remappedFiles: string[];
}

export async function migrateLegacyMagpieProviderId(
  deps: MigrateLegacyMagpieProviderDeps,
): Promise<MigrateLegacyMagpieProviderResult> {
  const providers = await deps.listProviders();
  const canonical = providers.find((provider) => provider.id === CANONICAL_MAGPIE_PROVIDER_ID);
  const orphanIds = (deps.remapOrphanLegacyIds ?? []).filter(
    (id) => isLegacyMagpieProviderId(id) && id !== CANONICAL_MAGPIE_PROVIDER_ID,
  );

  if (canonical) {
    let canonicalUpdated = false;
    const piRuntime = canonical.runtimes.pi;
    if (piRuntime && deps.updateProvider) {
      const upgradedModelsUrl = normalizeMagpiePiModelsUrl(piRuntime.modelsUrl, piRuntime.baseUrl);
      if (upgradedModelsUrl && upgradedModelsUrl !== piRuntime.modelsUrl) {
        await deps.updateProvider({
          ...canonical,
          runtimes: {
            ...canonical.runtimes,
            pi: {
              ...piRuntime,
              modelsUrl: upgradedModelsUrl,
            },
          },
        });
        canonicalUpdated = true;
      }
    }
    if (orphanIds.length === 0) {
      return { migrated: canonicalUpdated, toId: CANONICAL_MAGPIE_PROVIDER_ID, remappedFiles: [] };
    }
    const remappedFiles = remapOwnerPrefFiles(
      deps.ownerRoot,
      new Set(orphanIds),
      CANONICAL_MAGPIE_PROVIDER_ID,
    );
    return {
      migrated: canonicalUpdated || remappedFiles.length > 0,
      toId: CANONICAL_MAGPIE_PROVIDER_ID,
      remappedFiles,
    };
  }

  const legacyCandidates = providers.filter(
    (provider) => isLegacyMagpieProviderId(provider.id) && isMagpieProviderConfig(provider),
  );
  if (legacyCandidates.length === 0) {
    return { migrated: false, remappedFiles: [] };
  }

  const legacy =
    legacyCandidates.find((provider) =>
      Object.values(provider.runtimes).some((rt) => isDefaultMagpieEndpoint(rt?.baseUrl)),
    ) ?? legacyCandidates[0];

  if (deps.readSecret && deps.writeSecret) {
    for (const agent of AGENTS) {
      const secret = await deps.readSecret(legacy.id, agent);
      if (secret && secret.length > 0) {
        await deps.writeSecret(CANONICAL_MAGPIE_PROVIDER_ID, agent, secret);
      }
    }
  }

  const canonicalRuntimes: CustomProviderConfig['runtimes'] = {};
  for (const agent of AGENTS) {
    const rt = legacy.runtimes[agent];
    if (!rt) continue;
    const upgradedPiModelsUrl =
      agent === 'pi' ? normalizeMagpiePiModelsUrl(rt.modelsUrl, rt.baseUrl) : undefined;
    canonicalRuntimes[agent] = {
      ...rt,
      catalogPresetId: rt.catalogPresetId ?? CANONICAL_MAGPIE_PROVIDER_ID,
      ...(upgradedPiModelsUrl ? { modelsUrl: upgradedPiModelsUrl } : {}),
    };
  }

  await deps.saveProvider({
    ...legacy,
    id: CANONICAL_MAGPIE_PROVIDER_ID,
    runtimes: canonicalRuntimes,
  });

  const remappedFiles = remapOwnerPrefFiles(
    deps.ownerRoot,
    new Set([legacy.id, ...orphanIds]),
    CANONICAL_MAGPIE_PROVIDER_ID,
  );

  await deps.deleteProvider(legacy.id);
  if (deps.deleteSecret) {
    for (const agent of AGENTS) {
      await deps.deleteSecret(legacy.id, agent);
    }
  }

  return {
    migrated: true,
    fromId: legacy.id,
    toId: CANONICAL_MAGPIE_PROVIDER_ID,
    remappedFiles,
  };
}
