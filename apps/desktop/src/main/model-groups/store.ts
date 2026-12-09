import {
  MODEL_GROUPS_DEFAULTS,
  SOURCE_ROUTE_METADATA_FIELDS,
  findModelGroupRoute,
  normalizeModelGroupsConfig,
  type ModelGroupsConfig,
  type ModelGroupSourceRoute,
  type ModelGroupSourceRouteEdit,
} from '../../shared/modelGroups.js';
import { effectiveModelGroupsConfig, type SourceCatalog } from './sourceRoutes.js';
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

export const MODEL_GROUPS_KEPT_FIELDS = ['sourceRoutes', 'hiddenAuto', 'autoName', 'autoStrategy', 'autoSwitchOff', 'autoSources', 'autoExceptions', 'autoModelShown'] as const;
export type ModelGroupsKeptField = typeof MODEL_GROUPS_KEPT_FIELDS[number];

function applySourceRouteEdits(
  before: ModelGroupSourceRoute[],
  next: readonly ModelGroupSourceRoute[],
  edits: readonly ModelGroupSourceRouteEdit[],
): ModelGroupSourceRoute[] {
  if (!edits.length) return before;
  const stored = new Map(before.map(route => [route.id, route]));
  const edited = new Map(next.map(route => [route.id, route]));
  for (const { id, change, metadataFields } of edits) {
    const route = edited.get(id);
    if (change === 'remove') {
      stored.delete(id);
    } else if (route && !route.auto) {
      const original = stored.get(id);
      if (metadataFields) {
        if (!original) continue;
        const fields = SOURCE_ROUTE_METADATA_FIELDS.filter(key => metadataFields.includes(key));
        stored.set(id, {
          ...original,
          ...Object.fromEntries(fields.map(key => [key, route[key]])),
          sources: change === 'members' ? route.sources : original.sources,
        });
      } else if (change === 'members') stored.set(id, route);
      else if (original) stored.set(id, { ...route, sources: original.sources });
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
    autoSources: pick('autoSources') ?? {},
    autoExceptions: pick('autoExceptions') ?? {},
    autoModelShown: pick('autoModelShown') ?? {},
  });
  const saved = readModelGroupsConfig();
  log.info('model groups written', { routes: saved.routes.filter((route) => !route.parent).length, sourceRoutes: saved.sourceRoutes?.length ?? 0 });
  return saved;
}
