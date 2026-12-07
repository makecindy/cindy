import type { RoutingDescriptor } from '@cindy/model-providers';

const PERSONAL_PRESET = 'aliyun-bailian-token-plan-cn';
const PERSONAL_ORIGIN = 'https://token-plan.cn-beijing.maas.aliyuncs.com';
const PERSONAL_PATHS = new Set(['/apps/anthropic', '/compatible-mode/v1']);

/** Personal and team presets share the same host, so the host alone is not plan identity. */
export function isBailianPersonalUsageRoute(route: Pick<RoutingDescriptor, 'catalogPresetId' | 'usagePresetId' | 'upstream' | 'disabled'> | undefined): boolean {
  if (!route || route.disabled) return false;
  const { catalogPresetId, usagePresetId } = route;
  if ((usagePresetId ?? catalogPresetId) !== PERSONAL_PRESET ||
      (catalogPresetId !== undefined && catalogPresetId !== PERSONAL_PRESET)) return false;
  const url = URL.parse(route.upstream);
  return url !== null && url.origin === PERSONAL_ORIGIN &&
    !url.username && !url.password && !url.search && !url.hash &&
    PERSONAL_PATHS.has(url.pathname.replace(/\/+$/, ''));
}

export const BAILIAN_PERSONAL_DASHBOARD = 'https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal';
export interface BailianPersonalUsageSnapshot {
  kind: 'bailian-personal-quota';
  usedPercent: number;
  resetsAt: number | null;
  fetchedAt: number;
}
