import type { TFunction } from 'i18next';

import { SAME_SOURCE_ROUTE_STRATEGIES, splitRouteStrategies, type RouteStrategy } from '../../../shared/routeStrategy';

export function routeStrategySelectGroups(strategies: readonly RouteStrategy[], t: TFunction) {
  const { primary, more } = splitRouteStrategies(strategies);
  const option = (value: RouteStrategy) => ({ value, label: t(`modelGroups.strategy.${value}.title`) });
  return [
    { options: primary.map(option) },
    ...(more.length > 0 ? [{ label: t('modelGroups.settings.moreStrategies'), options: more.map(option) }] : []),
  ];
}

export function sameSourceStrategySelectGroups(current: RouteStrategy, t: TFunction) {
  const option = (value: RouteStrategy) => ({ value, label: t(`modelGroups.strategy.${value}.title`) });
  return [
    { options: SAME_SOURCE_ROUTE_STRATEGIES.map(option) },
    ...(SAME_SOURCE_ROUTE_STRATEGIES.includes(current) ? [] : [{ label: t('modelGroups.settings.retiredStrategies'), options: [option(current)] }]),
  ];
}
