import type { TFunction } from 'i18next';

import { splitRouteStrategies, type RouteStrategy } from '../../../shared/routeStrategy';

export function routeStrategySelectGroups(strategies: readonly RouteStrategy[], t: TFunction, current?: RouteStrategy) {
  const { primary, more } = splitRouteStrategies(strategies);
  const option = (value: RouteStrategy) => ({ value, label: t(`modelGroups.strategy.${value}.title`) });
  return [
    { options: primary.map(option) },
    ...(more.length > 0 ? [{ label: t('modelGroups.settings.moreStrategies'), options: more.map(option) }] : []),
    ...(current && !strategies.includes(current)
      ? [{ label: t('modelGroups.settings.retiredStrategies'), options: [option(current)] }] : []),
  ];
}
