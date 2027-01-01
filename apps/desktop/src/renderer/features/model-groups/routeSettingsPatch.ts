import {
  modelGroupCandidateKey,
  modelGroupSourceKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupSource,
  type ModelGroupSourceRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups';

function withReservePercent<T extends { reservePercent?: number }>(route: T, reservePercent: number | undefined): T {
  const { reservePercent: _was, ...rest } = route;
  void _was;
  return (reservePercent !== undefined ? { ...rest, reservePercent } : rest) as T;
}

export function patchModelRoute(
  config: ModelGroupsConfig, routeId: string, patch: (route: ModelGroupRoute) => ModelGroupRoute,
): ModelGroupsConfig {
  return { ...config, routes: config.routes.map((route) => (route.id === routeId ? patch(route) : route)) };
}

export function setModelRouteReserve(
  config: ModelGroupsConfig, routeId: string, reservePercent: number | undefined,
): ModelGroupsConfig {
  return patchModelRoute(config, routeId, (route) => withReservePercent(route, reservePercent));
}

export function patchModelRouteCandidate(
  config: ModelGroupsConfig, routeId: string, key: string,
  patch: (candidate: ModelGroupCandidate) => ModelGroupCandidate | null,
): ModelGroupsConfig {
  return patchModelRoute(config, routeId, (route) => ({
    ...route,
    candidates: route.candidates.flatMap((item) => {
      if (modelGroupCandidateKey(item) !== key) return [item];
      const next = patch(item);
      return next ? [next] : [];
    }),
  }));
}

export function setSourceRouteReserve(
  config: ModelGroupsConfig, route: Pick<ModelGroupSourceRoute, 'id' | 'auto'>, reservePercent: number | undefined,
): ModelGroupsConfig {
  if (route.auto) {
    const rest = Object.fromEntries(Object.entries(config.autoReservePercent ?? {}).filter(([id]) => id !== route.id));
    return { ...config, autoReservePercent: reservePercent !== undefined ? { ...rest, [route.id]: reservePercent } : rest };
  }
  return { ...config, sourceRoutes: (config.sourceRoutes ?? [])
    .map((item) => (item.id === route.id ? withReservePercent(item, reservePercent) : item)) };
}

export function patchSourceRouteSources(
  config: ModelGroupsConfig, route: Pick<ModelGroupSourceRoute, 'id' | 'auto' | 'sources'>,
  change: (sources: ModelGroupSource[]) => ModelGroupSource[],
): ModelGroupsConfig {
  if (!route.auto) {
    return { ...config, sourceRoutes: (config.sourceRoutes ?? [])
      .map((item) => (item.id === route.id ? { ...item, sources: change(item.sources) } : item)) };
  }
  const current = (config.sourceRoutes ?? []).find((item) => item.id === route.id)?.sources ?? route.sources;
  const next = change(current);
  const shown = new Set(next.map(modelGroupSourceKey));
  const away = (config.autoSources?.[route.id] ?? []).filter((item) => !shown.has(modelGroupSourceKey(item)));
  return { ...config, autoSources: { ...(config.autoSources ?? {}), [route.id]: [...next, ...away] } };
}
