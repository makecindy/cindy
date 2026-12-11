import {
  expandMergedSources,
  findModelGroupRoute,
  modelGroupHoursMatch,
  type ModelGroupAppliedException,
  type ModelGroupRoute,
  type ModelGroupSelection,
  type ModelGroupsConfig,
} from '../../shared/modelGroups.js';

interface LocalTime { hour: number; day: number }

function hoursTarget(route: ModelGroupRoute, at: LocalTime): string | null {
  for (const item of route.exceptions ?? []) {
    if (item.when.type === 'hours' && item.use !== 'vision' && modelGroupHoursMatch(item.when, at.hour, at.day)) return item.use.routeId;
  }
  return null;
}

function followHours(start: ModelGroupRoute, config: ModelGroupsConfig, at: LocalTime) {
  const visited = new Set([start.id]);
  const via: ModelGroupAppliedException[] = [];
  let route = start;
  for (let targetId = hoursTarget(route, at); targetId; targetId = hoursTarget(route, at)) {
    const next = config.routes.find((item) => item.id === targetId);
    if (!next || visited.has(next.id)) return { route: start, via: [] };
    visited.add(next.id);
    via.push({ type: 'hours', viaRouteName: next.name });
    route = next;
  }
  return { route, via };
}

export function modelGroupRouteFor(
  config: ModelGroupsConfig,
  selection: ModelGroupSelection,
  now: number,
):
  | { outcome: 'missing'; groupName: string }
  | { outcome: 'found'; groupName: string; route: ModelGroupRoute; via: ModelGroupAppliedException[] } {
  const base = findModelGroupRoute(config, selection);
  if (!base) return { outcome: 'missing', groupName: '' };
  const date = new Date(now);
  const { route, via } = followHours(base, config, { hour: date.getHours(), day: date.getDay() });
  return { outcome: 'found', groupName: base.parent?.name ?? base.name, route: expandMergedSources(route, config), via };
}
