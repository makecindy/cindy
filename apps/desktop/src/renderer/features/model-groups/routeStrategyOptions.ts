import type { TFunction } from 'i18next';

import { SAME_SOURCE_ROUTE_STRATEGIES, splitRouteStrategies, type RouteStrategy } from '../../../shared/routeStrategy';

/**
 * 几个不同供应商合成的路由的选法选择框：主推的在上面，其余收在「更多选法」下面(shared/routeStrategy.ts 的
 * PRIMARY_ROUTE_STRATEGIES)。选项名字与说明都来自 modelGroups.strategy.*。
 */
export function routeStrategySelectGroups(strategies: readonly RouteStrategy[], t: TFunction) {
  const { primary, more } = splitRouteStrategies(strategies);
  const option = (value: RouteStrategy) => ({ value, label: t(`modelGroups.strategy.${value}.title`) });
  return [
    { options: primary.map(option) },
    ...(more.length > 0 ? [{ label: t('modelGroups.settings.moreStrategies'), options: more.map(option) }] : []),
  ];
}

/**
 * 同一个供应商内部(几个账号、几台电脑、另一台电脑上的组)的选法选择框：只提供「自动」「按顺序」
 * (SAME_SOURCE_ROUTE_STRATEGIES)。现在选着的是已经不再提供的选法时，把它单列在「不再提供」下面：照旧生效、
 * 照实显示，改掉以后就不再出现。
 */
export function sameSourceStrategySelectGroups(current: RouteStrategy, t: TFunction) {
  const option = (value: RouteStrategy) => ({ value, label: t(`modelGroups.strategy.${value}.title`) });
  return [
    { options: SAME_SOURCE_ROUTE_STRATEGIES.map(option) },
    ...(SAME_SOURCE_ROUTE_STRATEGIES.includes(current) ? [] : [{ label: t('modelGroups.settings.retiredStrategies'), options: [option(current)] }]),
  ];
}
