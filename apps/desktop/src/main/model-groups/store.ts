import {
  MODEL_GROUP_SOURCE_PREFERENCE_LIMIT,
  DEFAULT_MODEL_GROUP_TIER,
  MODEL_GROUPS_DEFAULTS,
  SOURCE_ROUTE_METADATA_FIELDS,
  findModelGroupRoute,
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
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { ownerScopedPath } from '../ownerContext.js';

const log = desktopMakerLogger.child('model-groups-store');

const store = createOverrideSettingsFile<ModelGroupsConfig>({
  filePath: () => ownerScopedPath('model-groups.json'),
  defaults: MODEL_GROUPS_DEFAULTS,
  normalize: normalizeModelGroupsConfig,
  mergeOverrides: ({ next }) => ({
    ...(next.routes.length > 0 ? { routes: next.routes } : {}),
    ...(next.sourceRoutes?.length ? { sourceRoutes: next.sourceRoutes } : {}),
    ...(next.hiddenAuto?.length ? { hiddenAuto: next.hiddenAuto } : {}),
    ...(next.autoName && Object.keys(next.autoName).length > 0 ? { autoName: next.autoName } : {}),
    ...(next.autoStrategy && Object.keys(next.autoStrategy).length > 0 ? { autoStrategy: next.autoStrategy } : {}),
    ...(next.autoSwitchOff?.length ? { autoSwitchOff: next.autoSwitchOff } : {}),
    ...(next.autoReservePercent && Object.keys(next.autoReservePercent).length > 0 ? { autoReservePercent: next.autoReservePercent } : {}),
    ...(next.autoSources && Object.keys(next.autoSources).length > 0 ? { autoSources: next.autoSources } : {}),
    ...(next.autoExceptions && Object.keys(next.autoExceptions).length > 0 ? { autoExceptions: next.autoExceptions } : {}),
    ...(next.autoModelShown && Object.keys(next.autoModelShown).length > 0 ? { autoModelShown: next.autoModelShown } : {}),
  }),
  log,
  label: 'model groups',
  maxBytes: 512 * 1024,
  logLoadedValue: false,
});

const ownerScope = () => ownerScopedPath('model-groups.json');

let catalog: { scope: string; value: SourceCatalog } | null = null;
let effective: { stored: ModelGroupsConfig; catalog: SourceCatalog | null; config: ModelGroupsConfig } | null = null;
let forSelected: { stored: ModelGroupsConfig; catalog: SourceCatalog | null; config: ModelGroupsConfig } | null = null;


export function setModelGroupSourceCatalog(value: SourceCatalog): void {
  catalog = { scope: ownerScope(), value };
}

export function onModelGroupsStoredChanged(listener: () => void): () => void {
  return store.onChanged(listener);
}

export function readStoredModelGroupsConfig(): ModelGroupsConfig {
  store.invalidateIfChanged();
  return store.read();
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
  const stored = readStoredModelGroupsConfig();
  const current = catalog?.scope === ownerScope() ? catalog.value : null;
  if (forSelected?.stored !== stored || forSelected.catalog !== current) {
    forSelected = { stored, catalog: current, config: effectiveModelGroupsConfig(stored, current, { forSelected: true }) };
  }
  return forSelected.config;
}

export function hasModelGroup(groupId: string): boolean {
  return findModelGroupRoute(readModelGroupsConfigForSelected(), { type: 'route', id: groupId }) !== null;
}

export const MODEL_GROUPS_KEPT_FIELDS = ['sourceRoutes', 'hiddenAuto', 'autoName', 'autoStrategy', 'autoSwitchOff', 'autoReservePercent', 'autoSources', 'autoExceptions', 'autoModelShown'] as const;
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

export function writeModelGroupsConfig(
  config: ModelGroupsConfig,
  keep: readonly ModelGroupsKeptField[] = [],
  sourceRouteEdits?: readonly ModelGroupSourceRouteEdit[],
): ModelGroupsConfig {
  const before = readStoredModelGroupsConfig();
  const pick = <K extends ModelGroupsKeptField>(key: K) => (keep.includes(key) ? before[key] : config[key]);
  store.writePatch({
    routes: config.routes.filter((route) => !route.parent),
    sourceRoutes: sourceRouteEdits
      ? applySourceRouteEdits(before.sourceRoutes ?? [], config.sourceRoutes ?? [], sourceRouteEdits)
      : (pick('sourceRoutes') ?? []).filter((route) => !route.auto),
    hiddenAuto: pick('hiddenAuto') ?? [],
    autoName: pick('autoName') ?? {},
    autoStrategy: pick('autoStrategy') ?? {},
    autoSwitchOff: pick('autoSwitchOff') ?? [],
    autoReservePercent: pick('autoReservePercent') ?? {},
    autoSources: pick('autoSources') ?? {},
    autoExceptions: pick('autoExceptions') ?? {},
    autoModelShown: pick('autoModelShown') ?? {},
  });
  const saved = readModelGroupsConfig();
  log.info('model groups written', { routes: saved.routes.filter((route) => !route.parent).length, sourceRoutes: saved.sourceRoutes?.length ?? 0 });
  return saved;
}
