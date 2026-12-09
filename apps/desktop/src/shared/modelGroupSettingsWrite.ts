import type { ModelGroupsConfig, ModelGroupSourceRoute } from './modelGroups.js';

const editableFields = ['name', 'strategy', 'sources', 'effort', 'autoSwitch', 'exceptions', 'modelShown'] as const;
type EditableField = typeof editableFields[number];
type RouteEdit = { [K in EditableField]?: ModelGroupSourceRoute[K] | null };
export type ModelGroupSettingsWrite = ModelGroupsConfig & { sourceRouteChanges?: Record<string, RouteEdit | null> };

export function modelGroupSettingsWrite(previous: ModelGroupsConfig, next: ModelGroupsConfig): ModelGroupSettingsWrite {
  const { sourceRoutes, ...settings } = next;
  if (!sourceRoutes || sourceRoutes === previous.sourceRoutes) return settings;
  const before = new Map(previous.sourceRoutes?.filter(route => !route.auto).map(route => [route.id, route]));
  const changes = new Map<string, RouteEdit | null>();
  for (const route of sourceRoutes) {
    if (route.auto) continue;
    const old = before.get(route.id);
    before.delete(route.id);
    const fields = editableFields.filter(key => route[key] !== old?.[key]);
    if (fields.length) changes.set(route.id, Object.fromEntries(fields.map(key => [key, route[key] ?? null])));
  }
  for (const id of before.keys()) changes.set(id, null);
  return { ...settings, sourceRouteChanges: Object.fromEntries(changes) };
}

export function applySourceRouteChanges(stored: readonly ModelGroupSourceRoute[], changes: object): unknown[] {
  const routes = new Map<string, unknown>(stored.map(route => [route.id, route]));
  for (const [id, edit] of Object.entries(changes)) {
    if (edit === null) routes.delete(id);
    else if (typeof edit === 'object' && !Array.isArray(edit)) {
      const previous = routes.get(id);
      if (previous || (Array.isArray(edit.sources) && typeof edit.name === 'string')) {
        routes.set(id, { ...(previous ?? {}), ...edit, id });
      }
    }
  }
  return [...routes.values()];
}
