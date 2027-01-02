import { isDeepStrictEqual } from 'node:util';

import {
  MODEL_GROUP_SOURCE_PREFERENCE_LIMIT,
  DEFAULT_MODEL_GROUP_TIER,
  MODEL_GROUPS_DEFAULTS,
  SOURCE_ROUTE_METADATA_FIELDS,
  findModelGroupRoute,
  modelGroupsConfigForRemote,
  modelGroupSourceKey,
  replaceModelGroupSources,
  type ModelGroupSourceRowEdit,
  normalizeModelGroupsConfig,
  type ModelGroupsConfig,
  type ModelGroupSourceRoute,
  type ModelGroupSourceRouteEdit,
} from '../../shared/modelGroups.js';
import { effectiveModelGroupsConfig, flattenManualSourceRoute, type SourceCatalog } from './sourceRoutes.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile, OverrideSettingsError } from '../maker-host/override-settings-file.js';
import { ownerScopedPath } from '../ownerContext.js';
import { invalidateSyncBatchKey, readInSyncBatch } from '../readBatchScope.js';

const MODEL_GROUPS_STORED_BATCH_KEY = Symbol('modelGroupsStored');
const MODEL_GROUPS_SELECTED_BATCH_KEY = Symbol('modelGroupsSelected');

const log = desktopMakerLogger.child('model-groups-store');

const STORED_KEYS = ['routes', 'sourceRoutes', 'hiddenAuto', 'autoName', 'autoStrategy', 'autoSwitchOff', 'autoReservePercent', 'autoEffort', 'autoSources', 'autoExceptions', 'autoModelShown'] as const;

function storedOverrides(next: ModelGroupsConfig): Partial<ModelGroupsConfig> {
  return {
    ...(next.routes.length > 0 ? { routes: next.routes } : {}),
    ...(next.sourceRoutes?.length ? { sourceRoutes: next.sourceRoutes } : {}),
    ...(next.hiddenAuto?.length ? { hiddenAuto: next.hiddenAuto } : {}),
    ...(next.autoName && Object.keys(next.autoName).length > 0 ? { autoName: next.autoName } : {}),
    ...(next.autoStrategy && Object.keys(next.autoStrategy).length > 0 ? { autoStrategy: next.autoStrategy } : {}),
    ...(next.autoSwitchOff?.length ? { autoSwitchOff: next.autoSwitchOff } : {}),
    ...(next.autoReservePercent && Object.keys(next.autoReservePercent).length > 0 ? { autoReservePercent: next.autoReservePercent } : {}),
    ...(next.autoEffort && Object.keys(next.autoEffort).length > 0 ? { autoEffort: next.autoEffort } : {}),
    ...(next.autoSources && Object.keys(next.autoSources).length > 0 ? { autoSources: next.autoSources } : {}),
    ...(next.autoExceptions && Object.keys(next.autoExceptions).length > 0 ? { autoExceptions: next.autoExceptions } : {}),
    ...(next.autoModelShown && Object.keys(next.autoModelShown).length > 0 ? { autoModelShown: next.autoModelShown } : {}),
  };
}

const store = createOverrideSettingsFile<ModelGroupsConfig>({
  filePath: () => ownerScopedPath('model-groups.json'),
  defaults: MODEL_GROUPS_DEFAULTS,
  normalize: normalizeModelGroupsConfig,
  mergeOverrides: ({ next }) => storedOverrides(next),
  log,
  label: 'model groups',
  maxBytes: 512 * 1024,
  keepEmptyFile: true,
  logLoadedValue: false,
});

const ownerScope = () => ownerScopedPath('model-groups.json');

let catalog: { scope: string; value: SourceCatalog } | null = null;
let effective: { stored: ModelGroupsConfig; catalog: SourceCatalog | null; config: ModelGroupsConfig } | null = null;
let forSelected: { stored: ModelGroupsConfig; catalog: SourceCatalog | null; config: ModelGroupsConfig } | null = null;
const remoteCatalogListeners = new Set<() => void>();

export function onModelGroupRemoteCatalogChanged(listener: () => void): () => void {
  remoteCatalogListeners.add(listener);
  return () => remoteCatalogListeners.delete(listener);
}

function sameRemoteSources(a?: ReadonlyMap<string, unknown>, b?: ReadonlyMap<string, unknown>): boolean {
  return a === b || (!a?.size && !b?.size) || isDeepStrictEqual(a, b);
}

export function setModelGroupSourceCatalog(value: SourceCatalog, retryOnDisplay = false): void {
  const scope = ownerScope();
  const previous = catalog?.scope === scope ? catalog.value : null;
  catalog = { scope, value };
  invalidateSyncBatchKey(MODEL_GROUPS_SELECTED_BATCH_KEY);
  if (remoteCatalogListeners.size === 0) return;
  if (!retryOnDisplay && sameRemoteSources(previous?.remote, value.remote)
    && sameRemoteSources(previous?.remotePluginEngines, value.remotePluginEngines)) return;
  for (const listener of remoteCatalogListeners) listener();
}

export function readModelGroupSourceCatalog(): SourceCatalog | null {
  return catalog?.scope === ownerScope() ? catalog.value : null;
}

export function onModelGroupsStoredChanged(listener: () => void): () => void {
  return store.onChanged(listener);
}

export function readStoredModelGroupsConfig(): ModelGroupsConfig {
  return readInSyncBatch(MODEL_GROUPS_STORED_BATCH_KEY, () => {
    store.invalidateIfChanged();
    return store.read();
  });
}

export function requireStoredAutoReserves(): Readonly<Record<string, unknown>> {
  store.invalidateIfChanged();
  if (!store.readCachedOverrides()) store.readStrict();
  const overrides = store.readCachedOverrides() ?? {};
  if (Object.keys(overrides).length === 0 && store.inspect().status === 'unreadable') {
    throw new Error('[RESERVE_SETTING_UNREADABLE] Saved smart routing settings are unreadable');
  }
  const reserves = overrides.autoReservePercent ?? {};
  if (typeof reserves !== 'object' || Array.isArray(reserves)) throw new Error('[RESERVE_SETTING_UNREADABLE] Saved smart routing reserves are unreadable');
  return reserves as Readonly<Record<string, unknown>>;
}

export function readModelGroupsConfig(): ModelGroupsConfig {
  const stored = readStoredModelGroupsConfig();
  const current = catalog?.scope === ownerScope() ? catalog.value : null;
  if (effective?.stored !== stored || effective.catalog !== current) {
    effective = { stored, catalog: current, config: effectiveModelGroupsConfig(stored, current) };
  }
  return effective.config;
}

export function readModelGroupsConfigForSelected(): ModelGroupsConfig {
  return readInSyncBatch(MODEL_GROUPS_SELECTED_BATCH_KEY, () => {
    const stored = readStoredModelGroupsConfig();
    const current = catalog?.scope === ownerScope() ? catalog.value : null;
    if (forSelected?.stored !== stored || forSelected.catalog !== current) {
      forSelected = { stored, catalog: current, config: effectiveModelGroupsConfig(stored, current, { forSelected: true }) };
    }
    return forSelected.config;
  });
}

export function hasModelGroup(groupId: string): boolean {
  return findModelGroupRoute(readModelGroupsConfigForSelected(), { type: 'route', id: groupId }) !== null;
}

export const MODEL_GROUPS_KEPT_FIELDS = ['sourceRoutes', 'hiddenAuto', 'autoName', 'autoStrategy', 'autoSwitchOff', 'autoReservePercent', 'autoEffort', 'autoSources', 'autoExceptions', 'autoModelShown'] as const;
export type ModelGroupsKeptField = typeof MODEL_GROUPS_KEPT_FIELDS[number];

function applySourceRowEdit(
  original: ModelGroupSourceRoute, next: ModelGroupSourceRoute, edit: ModelGroupSourceRowEdit, catalog: SourceCatalog | null,
): ModelGroupSourceRoute {
  const current = catalog ? flattenManualSourceRoute(original, catalog) : original;
  if (edit.change === 'order') {
    const rows = new Map(current.sources.map(source => [modelGroupSourceKey(source), source]));
    const ordered = next.sources.map(modelGroupSourceKey);
    if (ordered.some(key => !rows.has(key))) throw new Error('Source rows changed before the order was saved');
    const moved = new Set(ordered);
    let index = 0;
    const reorder = (keys: string[]) => keys.map(key => moved.has(key) ? ordered[index++]! : key);
    if (current === original) {
      return { ...original, sources: reorder(original.sources.map(modelGroupSourceKey)).map(key => rows.get(key)!) };
    }
    const keys = [...new Set([...(original.sourceOrder ?? []), ...current.sources.map(modelGroupSourceKey)])];
    if (keys.length > MODEL_GROUP_SOURCE_PREFERENCE_LIMIT) throw new Error('Source order exceeds the route preference limit');
    return { ...original, sourceOrder: reorder(keys) };
  }
  const row = current.sources.find(source => modelGroupSourceKey(source) === edit.key);
  const desired = next.sources.find(source => modelGroupSourceKey(source) === edit.key);
  if (!row || !desired) throw new Error('Source row changed before the setting was saved');
  const patched = { ...row, [edit.field]: desired[edit.field] };
  const wholeVisible = current.sources.some(source => !source.accountId && !source.agentDeviceId && source.providerId === row.providerId);
  const parent = original.sources.find(source => modelGroupSourceKey(source) === edit.key
    || (!wholeVisible && row.accountId && !source.agentDeviceId && !source.accountId && row.providerId === source.providerId));
  if (!parent) return original;
  if (modelGroupSourceKey(parent) === edit.key) {
    return { ...original, sources: original.sources.map(source => source === parent ? patched : source) };
  }
  if (!row.accountId) return original;
  const saved = original.accountSettings ?? [];
  const settings = saved.filter(source => modelGroupSourceKey(source) !== edit.key);
  const previous = saved.find(source => modelGroupSourceKey(source) === edit.key);
  const override = { ...previous, providerId: parent.providerId, accountId: row.accountId };
  if (edit.field === 'tier') {
    const account = catalog?.localAccounts?.get(parent.providerId)?.find(account => account.id === row.accountId);
    const inherited = account?.apiConnectionId ? DEFAULT_MODEL_GROUP_TIER : parent.tier ?? DEFAULT_MODEL_GROUP_TIER;
    override.tier = (desired.tier ?? DEFAULT_MODEL_GROUP_TIER) === inherited ? undefined : desired.tier ?? DEFAULT_MODEL_GROUP_TIER;
  } else if (edit.field === 'weight') {
    override.weight = (desired.weight ?? 1) === (parent.weight ?? 1) ? undefined : desired.weight ?? 1;
  } else if (edit.field === 'allowCredits') {
    override.allowCredits = desired.allowCredits;
  } else {
    override.off = Boolean(desired.off) === Boolean(parent.off) ? undefined : Boolean(desired.off);
  }
  if (override.off !== undefined || override.weight !== undefined || override.tier !== undefined || override.allowCredits === true) settings.push(override);
  if (settings.length > MODEL_GROUP_SOURCE_PREFERENCE_LIMIT) throw new Error('Account settings exceed the route preference limit');
  return { ...original, accountSettings: settings };
}

function applySourceRouteEdits(
  before: ModelGroupSourceRoute[],
  next: readonly ModelGroupSourceRoute[],
  edits: readonly ModelGroupSourceRouteEdit[],
): ModelGroupSourceRoute[] {
  if (!edits.length) return before;
  const stored = new Map(before.map(route => [route.id, route]));
  const edited = new Map(next.map(route => [route.id, route]));
  for (const edit of edits) {
    const { id, change } = edit;
    const route = edited.get(id);
    if (change === 'remove') {
      stored.delete(id);
    } else if (route && !route.auto) {
      const original = stored.get(id);
      if (edit.change === 'setting' || edit.change === 'order') {
        if (!original) throw new Error('Source route removed before the edit was saved');
        stored.set(id, applySourceRowEdit(original, route, edit, catalog?.scope === ownerScope() ? catalog.value : null));
      } else if (edit.metadataFields) {
        if (!original) continue;
        const fields = SOURCE_ROUTE_METADATA_FIELDS.filter(key => edit.metadataFields?.includes(key));
        const updated = { ...original, ...Object.fromEntries(fields.map(key => [key, route[key]])) };
        stored.set(id, change === 'members' ? replaceModelGroupSources(updated, route.sources) : updated);
      } else if (change === 'members') {
        stored.set(id, replaceModelGroupSources(route, route.sources));
      } else if (original) {
        stored.set(id, { ...route, sources: original.sources, accountSettings: original.accountSettings, sourceOrder: original.sourceOrder });
      }
    }
  }
  return [...stored.values()];
}

function modelGroupsPatch(
  before: ModelGroupsConfig,
  config: ModelGroupsConfig,
  keep: readonly ModelGroupsKeptField[],
  sourceRouteEdits?: readonly ModelGroupSourceRouteEdit[],
): ModelGroupsConfig {
  const pick = <K extends ModelGroupsKeptField>(key: K) => (keep.includes(key) ? before[key] : config[key]);
  return {
    routes: config.routes.filter((route) => !route.parent),
    sourceRoutes: sourceRouteEdits
      ? applySourceRouteEdits(before.sourceRoutes ?? [], config.sourceRoutes ?? [], sourceRouteEdits)
      : (pick('sourceRoutes') ?? []).filter((route) => !route.auto),
    hiddenAuto: pick('hiddenAuto') ?? [],
    autoName: pick('autoName') ?? {},
    autoStrategy: pick('autoStrategy') ?? {},
    autoSwitchOff: pick('autoSwitchOff') ?? [],
    autoReservePercent: pick('autoReservePercent') ?? {},
    autoEffort: pick('autoEffort') ?? {},
    autoSources: pick('autoSources') ?? {},
    autoExceptions: pick('autoExceptions') ?? {},
    autoModelShown: pick('autoModelShown') ?? {},
  };
}

function logWritten(saved: ModelGroupsConfig): void {
  log.info('model groups written', { routes: saved.routes.filter((route) => !route.parent).length, sourceRoutes: saved.sourceRoutes?.length ?? 0 });
}

export function writeModelGroupsConfig(
  config: ModelGroupsConfig,
  keep: readonly ModelGroupsKeptField[] = [],
  sourceRouteEdits?: readonly ModelGroupSourceRouteEdit[],
): ModelGroupsConfig {
  invalidateSyncBatchKey(MODEL_GROUPS_STORED_BATCH_KEY);
  invalidateSyncBatchKey(MODEL_GROUPS_SELECTED_BATCH_KEY);
  store.refuseEditBuiltOnDefaults(config);
  store.writePatch(modelGroupsPatch(readStoredModelGroupsConfig(), config, keep, sourceRouteEdits));
  invalidateSyncBatchKey(MODEL_GROUPS_STORED_BATCH_KEY);
  invalidateSyncBatchKey(MODEL_GROUPS_SELECTED_BATCH_KEY);
  const saved = readModelGroupsConfig();
  logWritten(saved);
  return saved;
}

export function readLocalModelGroupsSnapshot(): ModelGroupsConfig {
  const snapshot = store.inspect();
  const config = effectiveModelGroupsConfig(
    snapshot.status === 'ready' ? snapshot.value : MODEL_GROUPS_DEFAULTS,
    catalog?.scope === ownerScope() ? catalog.value : null,
  );
  return { ...config, localRevision: snapshot.revision };
}

export function inspectStoredModelGroups(): { revision: string; config: ModelGroupsConfig; missing: boolean } | null {
  store.invalidateIfChanged();
  const snapshot = store.inspect();
  return snapshot.status === 'ready' ? { revision: snapshot.revision, config: snapshot.value, missing: store.isMissing() } : null;
}

export async function replaceStoredModelGroups(
  config: ModelGroupsConfig,
  options: { expectedRevision: string; assertCurrent(): void },
): Promise<'saved' | 'conflict'> {
  const desired = storedOverrides(normalizeModelGroupsConfig(config));
  try {
    await store.commitAtomic({ set: desired, clear: STORED_KEYS.filter((key) => !Object.hasOwn(desired, key)) }, options);
  } catch (error) {
    if (error instanceof OverrideSettingsError && error.code === 'CONFLICT') return 'conflict';
    throw error;
  }
  store.invalidateIfChanged();
  invalidateSyncBatchKey(MODEL_GROUPS_STORED_BATCH_KEY);
  invalidateSyncBatchKey(MODEL_GROUPS_SELECTED_BATCH_KEY);
  logWritten(readStoredModelGroupsConfig());
  return 'saved';
}

export function inspectModelGroupsRevision(): string | null {
  store.invalidateIfChanged();
  const snapshot = store.inspect();
  return snapshot.status === 'ready' ? snapshot.revision : null;
}

export function inspectRemoteModelGroupName(id: string): string | undefined {
  const snapshot = store.inspect();
  if (snapshot.status !== 'ready') return undefined;
  return modelGroupsConfigForRemote(snapshot.value).routes.find(route => route.id === id)?.name;
}

export async function commitModelGroupsConfig(
  config: ModelGroupsConfig,
  keep: readonly ModelGroupsKeptField[],
  sourceRouteEdits: readonly ModelGroupSourceRouteEdit[] | undefined,
  options: { expectedRevision: string; assertCurrent(): void },
): Promise<{ revision: string; config: ModelGroupsConfig }> {
  store.invalidateIfChanged();
  let receipt: Awaited<ReturnType<typeof store.commitAtomic>>;
  try {
    receipt = await store.commitAtomic((current) => {
      const desired = storedOverrides(normalizeModelGroupsConfig({
        ...current.value,
        ...modelGroupsPatch(current.value, config, keep, sourceRouteEdits),
      }));
      return { set: desired, clear: STORED_KEYS.filter((key) => !Object.hasOwn(desired, key)) };
    }, { expectedRevision: options.expectedRevision, assertCurrent: options.assertCurrent });
  } catch (error) {
    if (error instanceof OverrideSettingsError) {
      throw new Error(error.code === 'CONFLICT'
        ? '[REVISION_CONFLICT] smart routing changed; reload before saving'
        : `[PRECONDITION_FAILED] smart routing was not saved (${error.code.toLowerCase()})`);
    }
    throw error;
  }
  store.invalidateIfChanged();
  invalidateSyncBatchKey(MODEL_GROUPS_STORED_BATCH_KEY);
  invalidateSyncBatchKey(MODEL_GROUPS_SELECTED_BATCH_KEY);
  const saved = readModelGroupsConfig();
  logWritten(saved);
  return { revision: receipt.revision, config: saved };
}
