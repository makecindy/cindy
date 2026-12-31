export const ROUTE_STRATEGIES = ['expiring', 'order', 'rotate', 'cheapest', 'drain', 'headroom', 'weighted'] as const;
export type RouteStrategy = (typeof ROUTE_STRATEGIES)[number];

export const DEFAULT_ROUTE_STRATEGY: RouteStrategy = 'expiring';

export const PRIMARY_ROUTE_STRATEGIES: readonly RouteStrategy[] = ['expiring', 'order', 'cheapest'];

export function splitRouteStrategies(available: readonly RouteStrategy[]): { primary: RouteStrategy[]; more: RouteStrategy[] } {
  return {
    primary: available.filter((value) => PRIMARY_ROUTE_STRATEGIES.includes(value)),
    more: available.filter((value) => !PRIMARY_ROUTE_STRATEGIES.includes(value)),
  };
}

export const SAME_SOURCE_ROUTE_STRATEGIES: readonly RouteStrategy[] = ['expiring', 'order'];
export const ACCOUNT_POOL_ROUTE_STRATEGIES: readonly RouteStrategy[] = ['expiring', 'order', 'rotate', 'headroom', 'drain', 'weighted'];

const FROM_LEGACY: Record<string, RouteStrategy> = {
  least: 'expiring', usage: 'expiring', round: 'rotate', order: 'order', weight: 'weighted',
};

export function knownRouteStrategy(value: unknown): RouteStrategy | null {
  if (typeof value !== 'string') return null;
  if ((ROUTE_STRATEGIES as readonly string[]).includes(value)) return value as RouteStrategy;
  return Object.hasOwn(FROM_LEGACY, value) ? FROM_LEGACY[value] : null;
}

export function routeStrategyOf(value: unknown, fallback: RouteStrategy = DEFAULT_ROUTE_STRATEGY): RouteStrategy {
  return knownRouteStrategy(value) ?? fallback;
}

export type LegacyPoolStrategy = 'least' | 'round' | 'order' | 'weight';

const TO_LEGACY_POOL: Record<RouteStrategy, LegacyPoolStrategy> = {
  expiring: 'least', order: 'order', rotate: 'round', weighted: 'weight',
  cheapest: 'least', drain: 'order', headroom: 'least',
};

export function legacyPoolStrategy(strategy: RouteStrategy): LegacyPoolStrategy {
  return TO_LEGACY_POOL[strategy];
}
