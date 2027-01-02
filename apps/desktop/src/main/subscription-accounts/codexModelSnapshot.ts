import { ownerScopedUserDataPath } from '../appSessionState.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { replaceFile } from '../utils/replaceFile.js';
import { mapCodexModelsToCatalog } from '../maker-host/codexModelMapping.js';
import { filterOfficialOpenAiCodexModels } from '../maker-host/codexConfigIsolationCore.js';
import type { CatalogModel } from '@cindy/model-providers';

export const CODEX_MODEL_SNAPSHOT_BOUNDARY_VERSION = 2;

export interface SavedCodexModelCatalog {
  models: CatalogModel[];
  confirmedAt: number;
  boundaryVersion?: number;
  isolatedFromExternalConfig?: boolean;
}

function snapshotPath(slot: string): string {
  return ownerScopedUserDataPath('model-discovery', `codex-pool-${slot}.json`);
}

function serializeInputModalities(model: CatalogModel): string[] | undefined {
  if (model.supportsImageInput === undefined && model.supportsAudioInput === undefined) {
    return undefined;
  }
  return [
    'text',
    ...(model.supportsImageInput ? ['image'] : []),
    ...(model.supportsAudioInput ? ['audio'] : []),
  ];
}

function serializeCatalog({ models, confirmedAt }: SavedCodexModelCatalog) {
  const entries = models.map(model => ({
    slug: model.id, display_name: model.discoveredMetadata?.name, description: model.description,
    visibility: 'list', supported_in_api: true, priority: model.sortOrder,
    context_window: model.contextWindowVerified ? model.contextWindow : undefined,
    max_context_window: model.contextWindowMax,
    input_modalities: serializeInputModalities(model),
    supported_reasoning_levels: model.discoveredMetadata?.efforts?.map(effort => ({ effort })),
    default_reasoning_level: model.discoveredMetadata?.defaultEffort,
    additional_speed_tiers: model.supportsFastMode === undefined && !model.supportsUltrafastMode ? undefined : [
      ...(model.supportsFastMode ? ['priority'] : []),
      ...(model.supportsUltrafastMode ? ['ultrafast'] : []),
    ],
  }));
  return { confirmedAt, entries };
}

export async function saveCodexModelSnapshot(
  slot: string, accountKey: string, catalog: SavedCodexModelCatalog & { retainedDisplay?: SavedCodexModelCatalog },
  isCurrent: () => boolean,
): Promise<boolean> {
  const file = snapshotPath(slot);
  const retainedDisplay = catalog.retainedDisplay && serializeCatalog(catalog.retainedDisplay);
  await mkdir(path.dirname(file), { recursive: true });
  const staging = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, JSON.stringify({
      accountKey,
      boundaryVersion: CODEX_MODEL_SNAPSHOT_BOUNDARY_VERSION,
      isolatedFromExternalConfig: catalog.isolatedFromExternalConfig === true,
      ...serializeCatalog(catalog),
      retainedDisplay,
    }), {
      mode: 0o600, flag: 'wx',
    });
    if (!isCurrent()) return false;
    await replaceFile(staging, file);
    return true;
  } finally {
    await rm(staging, { force: true }).catch(() => {});
  }
}

export async function clearCodexModelSnapshot(slot: string): Promise<void> {
  await rm(snapshotPath(slot), { force: true });
}

export async function restoreCodexModelSnapshot(
  slot: string, accountKey: string,
): Promise<(SavedCodexModelCatalog & { retainedDisplay?: SavedCodexModelCatalog }) | undefined> {
  let raw: string;
  try { raw = await readFile(snapshotPath(slot), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const saved = JSON.parse(raw);
  if (saved?.accountKey !== accountKey || !Number.isSafeInteger(saved.confirmedAt) || saved.confirmedAt <= 0
    || !Array.isArray(saved.entries) || saved.entries.length > 1000) return;
  const boundaryVersion = Number.isSafeInteger(saved.boundaryVersion) && saved.boundaryVersion > 0
    ? saved.boundaryVersion : 1;
  const currentBoundary = boundaryVersion === CODEX_MODEL_SNAPSHOT_BOUNDARY_VERSION;
  const display = currentBoundary ? saved.retainedDisplay : undefined;
  const retainedDisplay = Number.isSafeInteger(display?.confirmedAt) && display.confirmedAt > 0
    && Array.isArray(display.entries) && display.entries.length <= 1000
    ? {
        models: filterOfficialOpenAiCodexModels(mapCodexModelsToCatalog({ models: display.entries })).models,
        confirmedAt: display.confirmedAt,
      }
    : undefined;
  const models = filterOfficialOpenAiCodexModels(mapCodexModelsToCatalog({ models: saved.entries })).models;
  return { models, confirmedAt: saved.confirmedAt, boundaryVersion, retainedDisplay,
    isolatedFromExternalConfig: saved.isolatedFromExternalConfig === true };
}

export async function readSavedCodexModelAccount(slot: string): Promise<string | undefined> {
  let raw: string;
  try { raw = await readFile(snapshotPath(slot), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const accountKey = JSON.parse(raw)?.accountKey;
  return typeof accountKey === 'string' && accountKey ? accountKey : undefined;
}
