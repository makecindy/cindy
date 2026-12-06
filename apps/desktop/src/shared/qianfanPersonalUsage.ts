import type { RoutingDescriptor } from '@cindy/model-providers';

export const QIANFAN_PERSONAL_DASHBOARD = 'https://console.bce.baidu.com/qianfan/resource/token-plan';

/** The shared pay-as-you-go endpoint does not identify a personal subscription. */
export function isQianfanPersonalUsageRoute(route: Pick<RoutingDescriptor, 'upstream' | 'disabled'> | undefined): boolean {
  if (!route || route.disabled) return false;
  const url = URL.parse(route.upstream);
  return url?.origin === 'https://qianfan.baidubce.com'
    && !url.username && !url.password && !url.search && !url.hash
    && /^\/(?:v2|anthropic)\/tokenplan\/personal\/?$/.test(url.pathname);
}

export interface QianfanPersonalUsageSnapshot {
  kind: 'qianfan-personal-quota';
  unit: 'credits' | 'tokens';
  total: number;
  used: number;
  expiresAt: number;
  fetchedAt: number;
}
