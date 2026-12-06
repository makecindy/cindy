import type { RoutingDescriptor } from '@cindy/model-providers';

const PRESET = 'aliyun-bailian-coding';
const ORIGIN = 'https://coding.dashscope.aliyuncs.com';
const PATHS = new Set(['/apps/anthropic', '/v1']);

export function isBailianCodingUsageRoute(route: Pick<RoutingDescriptor, 'catalogPresetId' | 'usagePresetId' | 'upstream' | 'disabled'> | undefined): boolean {
  if (!route || route.disabled || (route.usagePresetId ?? route.catalogPresetId) !== PRESET ||
    (route.catalogPresetId !== undefined && route.catalogPresetId !== PRESET)) return false;
  const url = URL.parse(route.upstream);
  return url !== null && url.origin === ORIGIN && !url.username && !url.password && !url.search && !url.hash &&
    PATHS.has(url.pathname.replace(/\/+$/, ''));
}

export function isDedicatedBailianCodingUsageConnection(routes: readonly (Parameters<typeof isBailianCodingUsageRoute>[0])[]): boolean {
  const enabled = routes.filter(route => route?.upstream && !route.disabled);
  return enabled.length > 0 && enabled.every(isBailianCodingUsageRoute);
}

export const BAILIAN_CODING_DASHBOARD = 'https://bailian.console.aliyun.com/cn-beijing/?tab=plan#/efm/subscription/coding-plan';
const WINDOW_IDS = ['per5Hour', 'perWeek', 'perBillMonth'] as const;

export interface BailianCodingUsageWindow {
  id: typeof WINDOW_IDS[number];
  remaining: number;
  total: number;
  resetsAt: number | null;
}

export interface BailianCodingUsageSnapshot {
  kind: 'bailian-coding-quota';
  level: string | null;
  windows: BailianCodingUsageWindow[];
  fetchedAt: number;
}

export function limitingBailianCodingWindow(snapshot: BailianCodingUsageSnapshot | null | undefined, now: number): BailianCodingUsageWindow | undefined {
  let limiting: BailianCodingUsageWindow | undefined;
  for (const window of snapshot?.windows ?? []) {
    if (window.resetsAt !== null && window.resetsAt <= now) continue;
    const share = window.remaining / window.total;
    if (!limiting || share < limiting.remaining / limiting.total ||
        (share === limiting.remaining / limiting.total && (window.resetsAt ?? Infinity) > (limiting.resetsAt ?? Infinity))) {
      limiting = window;
    }
  }
  return limiting;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numeric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Public JSON output of `bl usage coding-plan`; never interpret missing data as quota. */
export function parseBailianCodingUsage(value: unknown, now: number): BailianCodingUsageSnapshot | undefined {
  const data = asRecord(value);
  if (!data) return undefined;
  const windows: BailianCodingUsageWindow[] = [];
  for (const id of WINDOW_IDS) {
    const window = asRecord(data[id]);
    if (!window) continue;
    const { usedQuota, totalQuota, resetTime } = window;
    if (!numeric(totalQuota) || totalQuota <= 0 || !numeric(usedQuota) || usedQuota < 0) continue;
    let resetsAt = null;
    if (resetTime !== undefined && resetTime !== 0) {
      if (!numeric(resetTime) || !Number.isSafeInteger(resetTime) || resetTime <= now || resetTime > 8.64e15) continue;
      resetsAt = resetTime;
    }
    windows.push({ id, remaining: Math.max(0, totalQuota - usedQuota), total: totalQuota, resetsAt });
  }
  if (!windows.length) return undefined;
  const level = typeof data.instanceType === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(data.instanceType)
    ? data.instanceType : null;
  return { kind: 'bailian-coding-quota', level, windows, fetchedAt: now };
}
