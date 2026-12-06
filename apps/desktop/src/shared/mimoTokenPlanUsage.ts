import type { AgentKind, Provider, ProviderView, RoutingDescriptor } from '@cindy/model-providers';

export const MIMO_TOKEN_PLAN_ORIGINS = [
  'https://token-plan-cn.xiaomimimo.com',
  'https://token-plan-sgp.xiaomimimo.com',
  'https://token-plan-ams.xiaomimimo.com',
] as const;

export const MIMO_TOKEN_PLAN_DASHBOARD_URL = 'https://platform.xiaomimimo.com/#/console/plan-manage';

const MIMO_TOKEN_PLAN_ORIGIN_SET = new Set<string>(MIMO_TOKEN_PLAN_ORIGINS);
const MIMO_TOKEN_PLAN_PATHS = new Set(['/v1', '/anthropic']);

/**
 * 小米 MiMo Token Plan 个人版套餐余量快照（GET /v1/platform/token_plan）。
 * 套餐按整周期（月度/年度）分配 Credits，无 5 小时或每周滚动限额。
 */
export interface MimoTokenPlanUsageSnapshot {
  kind: 'mimo-token-plan-quota';
  /** 套餐档位标识（如 lite / standard / pro / max）；缺省时为 null。 */
  planCode: string | null;
  /** 当前计费周期开始时间（epoch ms）；缺省或无效时为 null。 */
  periodStartAt: number | null;
  /** 当前计费周期结束 / 恢复时间（epoch ms）；缺省或无效时为 null。 */
  resetsAt: number | null;
  /** 当前周期总积分额度（含补偿积分）。 */
  totalCredits: number;
  /** 当前周期已用积分额度。 */
  usedCredits: number;
  /** 当前周期剩余积分额度。 */
  remainingCredits: number;
  /** 已用百分比（0..100）。 */
  usedPercent: number;
  /** 是否开启自动续费；未返回时为 null。 */
  autoRenew: boolean | null;
  /** 查询时间（epoch ms）。 */
  fetchedAt: number;
}

export function isMimoTokenPlanPath(pathname: string): boolean {
  return MIMO_TOKEN_PLAN_PATHS.has(pathname.replace(/\/+$/, ''));
}

/** 仅认领小米 MiMo Token Plan 官方推理端点（cn / sgp / ams），绝不向第三方代理发 key。 */
export function mimoTokenPlanUsageEndpoint(upstream: string): string | null {
  try {
    const url = new URL(upstream);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) {
      return null;
    }
    if (!MIMO_TOKEN_PLAN_ORIGIN_SET.has(url.origin)) return null;
    if (!isMimoTokenPlanPath(url.pathname)) return null;
    return `${url.origin}/v1/platform/token_plan`;
  } catch {
    return null;
  }
}

export function isMimoTokenPlanUsageRoute(
  route: Pick<RoutingDescriptor, 'upstream' | 'disabled'> | undefined,
): boolean {
  return Boolean(route && !route.disabled && mimoTokenPlanUsageEndpoint(route.upstream) !== null);
}

export function hasMimoTokenPlanRoute(
  provider: Provider | ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  if (!provider || provider.auth?.method !== 'apiKey') return false;
  const routes = agent ? [provider.routing?.[agent]] : Object.values(provider.routing ?? {});
  return routes.some(isMimoTokenPlanUsageRoute);
}

export function isMimoTokenPlanUsageProvider(
  provider: Provider | ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  if (provider && 'connected' in provider && (!provider.connected || provider.suspended || provider.removed)) {
    return false;
  }
  return hasMimoTokenPlanRoute(provider, agent);
}

export function isMimoTokenPlanUsageProviderView(
  provider: ProviderView | undefined | null,
  agent?: AgentKind,
): boolean {
  return isMimoTokenPlanUsageProvider(provider, agent);
}

/** 仍在当前有效周期内的快照（周期已过期则返回 null，避免继续展示旧周期余量）。 */
export function currentMimoTokenPlanSnapshot(
  snapshot: MimoTokenPlanUsageSnapshot | null | undefined,
  nowMs: number,
): MimoTokenPlanUsageSnapshot | null {
  if (!snapshot) return null;
  if (snapshot.resetsAt !== null && snapshot.resetsAt <= nowMs) return null;
  return snapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/**
 * 解析小米官方文档定义的 UTC 时间字符串（`YYYY-MM-DD HH:mm:ss`）。
 * 无时区后缀时严格按 UTC 解析，避免 JS `Date.parse` 按本地时区偏移。
 */
export function parseMimoUtcDateTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? value : value * 1000;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const naive = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/,
  );
  if (naive) {
    const year = Number(naive[1]);
    const month = Number(naive[2]);
    const day = Number(naive[3]);
    const hour = Number(naive[4]);
    const minute = Number(naive[5]);
    const second = Number(naive[6]);
    const millisecond = naive[7] ? Number(naive[7].padEnd(3, '0')) : 0;
    const ms = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
    const check = new Date(ms);
    if (
      !Number.isFinite(ms) ||
      ms <= 0 ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day ||
      check.getUTCHours() !== hour ||
      check.getUTCMinutes() !== minute ||
      check.getUTCSeconds() !== second
    ) {
      return null;
    }
    return ms;
  }
  if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** 解析并校验小米 MiMo `/v1/platform/token_plan` 响应；核心字段不合法时抛错（invalid-response）。 */
export function parseMimoTokenPlanUsage(
  value: unknown,
  fetchedAt: number,
): MimoTokenPlanUsageSnapshot {
  if (!isRecord(value) || value.object !== 'token_plan' || !isRecord(value.quota)) {
    throw new Error('invalid MiMo Token Plan usage response');
  }
  const totalCredits = parseNonNegativeNumber(value.quota.total_credits);
  const usedCredits = parseNonNegativeNumber(value.quota.used_credits);
  const remainingCredits = parseNonNegativeNumber(value.quota.remaining_credits);
  if (totalCredits === null || usedCredits === null || remainingCredits === null) {
    throw new Error('invalid MiMo Token Plan quota numbers');
  }
  const rawPlanCode = typeof value.plan_code === 'string' ? value.plan_code.trim() : '';
  const planCode = rawPlanCode && rawPlanCode.length <= 64 ? rawPlanCode : null;
  const period = isRecord(value.period) ? value.period : null;
  let periodStartAt = period ? parseMimoUtcDateTime(period.start_at) : null;
  const resetsAt = period ? parseMimoUtcDateTime(period.end_at) : null;
  if (periodStartAt !== null && resetsAt !== null && periodStartAt > resetsAt) {
    periodStartAt = null;
  }
  const usedPercent =
    totalCredits > 0
      ? clampPercent((usedCredits / totalCredits) * 100)
      : usedCredits > 0 || remainingCredits === 0
        ? 100
        : 0;
  return {
    kind: 'mimo-token-plan-quota',
    planCode,
    periodStartAt,
    resetsAt,
    totalCredits,
    usedCredits,
    remainingCredits,
    usedPercent,
    autoRenew: typeof value.auto_renew === 'boolean' ? value.auto_renew : null,
    fetchedAt,
  };
}
