import type { CloudosUsageSnapshot } from './cloudosUsage';
import type { MiniMaxPlanUsageSnapshot } from './minimaxPlanUsage';
import type { VercelGatewayCreditsSnapshot } from './vercelGatewayUsage';
import { copilotUsageDashboard, type CopilotUsageSnapshot } from './copilotUsage';
import type { BailianPersonalUsageSnapshot } from './bailianPersonalUsage';
import type { QianfanPersonalUsageSnapshot } from './qianfanPersonalUsage';
import type { BailianCodingUsageSnapshot } from './bailianCodingUsage';

import type { StepFunPlanUsageSnapshot } from './stepFunPlanUsage';
import type { CommandCodeUsageSnapshot } from './commandCodeUsage';
import type { KimiCodingUsageSnapshot } from './kimiCodingUsage';
import {
  MIMO_TOKEN_PLAN_DASHBOARD_URL,
  type MimoTokenPlanUsageSnapshot,
} from './mimoTokenPlanUsage';
import type { OpenCodeGoUsageSnapshot } from './opencodeGoUsage';

import type { AgentKind, Provider } from '@cindy/model-providers';

export const ZHIPU_CODING_PLAN_ORIGINS = ['https://open.bigmodel.cn', 'https://api.z.ai'] as const;
export function isZhipuCodingPlanPath(path: string): boolean {
  return path === '/api/anthropic' || path.startsWith('/api/anthropic/') || path.startsWith('/api/coding/');
}

export function isZhipuCodingPlanRoute(route: Provider['routing'][AgentKind]): boolean {
  if (!route?.upstream || route.disabled) return false;
  const url = URL.parse(route.upstream);
  const preset = route.usagePresetId ?? route.catalogPresetId;
  if (url?.pathname.startsWith('/api/anthropic') && (preset === 'zhipu-glm-cn' || preset === 'zhipu-glm-global')) return false;
  return url !== null
    && ZHIPU_CODING_PLAN_ORIGINS.some(origin => origin === url.origin)
    && isZhipuCodingPlanPath(url.pathname);
}

export interface ProviderAccountUsageRequest {
  providerId: string;
  forceRefresh?: boolean;
  agent?: AgentKind;
}

export interface DeepSeekBalanceLine {
  currency: string;
  totalBalance: string;
  grantedBalance: string;
  toppedUpBalance: string;
}

export interface DeepSeekAccountUsageSnapshot {
  kind: 'deepseek-balance';
  isAvailable: boolean;
  balances: DeepSeekBalanceLine[];
  fetchedAt: number;
}

export type ProviderAccountUsageSnapshot =
  | CloudosUsageSnapshot
  | DeepSeekAccountUsageSnapshot
  | ZhipuCodingPlanQuotaSnapshot
  | KimiCodingUsageSnapshot
  | OpenCodeGoUsageSnapshot
  | StepFunPlanUsageSnapshot
  | CommandCodeUsageSnapshot
  | BailianPersonalUsageSnapshot
  | QianfanPersonalUsageSnapshot
  | BailianCodingUsageSnapshot
  | MimoTokenPlanUsageSnapshot
  | MiniMaxPlanUsageSnapshot
  | VercelGatewayCreditsSnapshot
  | CopilotUsageSnapshot;

export interface ZhipuCodingPlanWindow {
  usedPercent: number;
  resetsAt: number | null;
}

export interface ZhipuCodingPlanQuotaSnapshot {
  kind: 'zhipu-coding-plan-quota';
  noPlan: boolean;
  level: string | null;
  fiveHour: ZhipuCodingPlanWindow | null;
  weekly: ZhipuCodingPlanWindow | null;
  fetchedAt: number;
}

export type ProviderAccountUsageError =
  | 'bailian-confirmation-required'
  | 'official-cli-missing'
  | 'no-credentials'
  | 'updating'
  | 'auth'
  | 'rate-limited'
  | 'network'
  | 'server'
  | 'invalid-response'
  | 'throttled'
  | 'unknown';

export const PROVIDER_QUOTA_REF = Symbol();

export type ProviderAccountUsageResult = (
  | { status: 'unsupported' }
  | { status: 'unavailable'; error: ProviderAccountUsageError; retryAt?: number; usageKind?: ProviderAccountUsageSnapshot['kind'] }
  | {
      status: 'ready';
      snapshot: ProviderAccountUsageSnapshot;
      stale: boolean;
      error?: ProviderAccountUsageError;
      retryAt?: number;
      agent?: AgentKind;
    }
) & {
  [PROVIDER_QUOTA_REF]?: string;
  bailianCodingBinding?: { state: 'confirmed' | 'disconnect-required' } | { state: 'pending'; confirmationId: string };
  dashboardUrl?: string;
};

export const ZHIPU_CODING_PLAN_USAGE_URL = 'https://www.bigmodel.cn/coding-plan/personal/usage';

export function getProviderAccountUsageDashboardUrl(upstream: string): string | undefined {
  const copilotDashboard = copilotUsageDashboard(upstream);
  if (copilotDashboard) return copilotDashboard;
  try {
    switch (new URL(upstream).origin) {
      case 'https://api.kimi.com':
        return 'https://www.kimi.com/code/console';
      case 'https://api.kimi.ai':
        return 'https://www.kimi.ai/code/console';
      case 'https://api.deepseek.com':
        return 'https://platform.deepseek.com/usage';
      case 'https://open.bigmodel.cn':
        return ZHIPU_CODING_PLAN_USAGE_URL;
      case 'https://api.z.ai':
        return 'https://z.ai/manage-apikey/coding-plan/personal/my-plan';
      case 'https://api.stepfun.com':
        return 'https://platform.stepfun.com/account-overview';
      case 'https://opencode.ai':
        return 'https://opencode.ai/console';
      case 'https://token-plan-cn.xiaomimimo.com':
      case 'https://token-plan-sgp.xiaomimimo.com':
      case 'https://token-plan-ams.xiaomimimo.com':
        return MIMO_TOKEN_PLAN_DASHBOARD_URL;
    }
  } catch {
  }
  return undefined;
}

export const PROVIDER_ACCOUNT_USAGE_AGENTS: readonly AgentKind[] = [
  'claude-code',
  'codex',
  'pi',
];

export function parseKimiAccountUsageResult(value: unknown): ProviderAccountUsageResult {
  const invalid: ProviderAccountUsageResult = { status: 'unavailable', error: 'invalid-response' };
  if (!value || typeof value !== 'object') return invalid;
  const raw = value as Record<string, unknown>;
  const errors: ProviderAccountUsageError[] = ['no-credentials', 'updating', 'auth', 'rate-limited', 'network', 'server', 'invalid-response', 'throttled', 'unknown'];
  if (raw.status === 'unsupported') return { status: 'unsupported' };
  if (raw.status === 'unavailable' && errors.includes(raw.error as ProviderAccountUsageError)) {
    return { status: 'unavailable', error: raw.error as ProviderAccountUsageError };
  }
  const snapshot = raw.snapshot as KimiCodingUsageSnapshot | undefined;
  if (raw.status !== 'ready' || typeof raw.stale !== 'boolean' || !snapshot
    || snapshot.kind !== 'kimi-coding-quota' || !Number.isFinite(snapshot.fetchedAt)
    || !Array.isArray(snapshot.windows) || snapshot.windows.length > 4) return invalid;
  const ids = new Set<string>();
  const windows: KimiCodingUsageSnapshot['windows'] = [];
  for (const window of snapshot.windows) {
    if (!window || !['limit_5h', 'limit_7d', 'limit_month_total', 'limit_month_code'].includes(window.id)
      || ids.has(window.id) || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100
      || (window.resetsAt !== null && (!Number.isFinite(window.resetsAt) || window.resetsAt <= 0))) return invalid;
    ids.add(window.id);
    windows.push({ id: window.id, usedPercent: window.usedPercent, resetsAt: window.resetsAt });
  }
  return { status: 'ready', stale: raw.stale, snapshot: { kind: 'kimi-coding-quota', windows, fetchedAt: snapshot.fetchedAt } };
}

export function parseOpenCodeGoAccountUsageResult(value: unknown): ProviderAccountUsageResult {
  const invalid: ProviderAccountUsageResult = { status: 'unavailable', error: 'invalid-response' };
  if (!value || typeof value !== 'object') return invalid;
  const raw = value as Record<string, unknown>;
  const errors: ProviderAccountUsageError[] = ['no-credentials', 'updating', 'auth', 'rate-limited', 'network', 'server', 'invalid-response', 'throttled', 'unknown'];
  if (raw.status === 'unsupported') return { status: 'unsupported' };
  if (raw.status === 'unavailable' && errors.includes(raw.error as ProviderAccountUsageError)) {
    return { status: 'unavailable', error: raw.error as ProviderAccountUsageError };
  }
  const snapshot = raw.snapshot as OpenCodeGoUsageSnapshot | undefined;
  if (raw.status !== 'ready' || typeof raw.stale !== 'boolean' || !snapshot
    || snapshot.kind !== 'opencode-go-quota' || !Number.isFinite(snapshot.fetchedAt)
    || !Array.isArray(snapshot.windows) || snapshot.windows.length > 3) return invalid;
  const ids = new Set<string>();
  const windows: OpenCodeGoUsageSnapshot['windows'] = [];
  for (const window of snapshot.windows) {
    if (!window || !['rolling', 'weekly', 'monthly'].includes(window.id) || ids.has(window.id)
      || typeof window.limited !== 'boolean' || !Number.isFinite(window.usedPercent)
      || window.usedPercent < 0 || window.usedPercent > 100
      || (window.resetsAt !== null && (!Number.isFinite(window.resetsAt) || window.resetsAt <= 0))) return invalid;
    ids.add(window.id);
    windows.push({ id: window.id, usedPercent: window.usedPercent, limited: window.limited, resetsAt: window.resetsAt });
  }
  return { status: 'ready', stale: raw.stale, snapshot: { kind: 'opencode-go-quota', windows, fetchedAt: snapshot.fetchedAt } };
}

export function parseZhipuAccountUsageResult(value: unknown): ProviderAccountUsageResult {
  const invalid = { status: 'unavailable', error: 'invalid-response' } as const;
  if (!value || typeof value !== 'object') return invalid;
  const raw = value as Record<string, unknown>;
  if (raw.status === 'unsupported') return { status: 'unsupported' };
  if (raw.status === 'unavailable') return { status: 'unavailable', error: 'unknown' };
  const snapshot = raw.snapshot as ZhipuCodingPlanQuotaSnapshot | undefined;
  if (raw.status !== 'ready' || typeof raw.stale !== 'boolean' || !snapshot
    || snapshot.kind !== 'zhipu-coding-plan-quota' || typeof snapshot.noPlan !== 'boolean'
    || !Number.isSafeInteger(snapshot.fetchedAt)) return invalid;
  const window = (entry: ZhipuCodingPlanWindow | null) => {
    if (entry === null) return null;
    if (!entry || !Number.isFinite(entry.usedPercent) || entry.usedPercent < 0 || entry.usedPercent > 100
      || (entry.resetsAt !== null && (!Number.isSafeInteger(entry.resetsAt) || entry.resetsAt <= 0))) return undefined;
    return { usedPercent: entry.usedPercent, resetsAt: entry.resetsAt };
  };
  const fiveHour = window(snapshot.fiveHour);
  const weekly = window(snapshot.weekly);
  if (fiveHour === undefined || weekly === undefined) return invalid;
  const level = typeof snapshot.level === 'string' && ['lite', 'pro', 'max'].includes(snapshot.level.toLowerCase())
    ? snapshot.level.toLowerCase() : null;
  return { status: 'ready', stale: raw.stale, snapshot: {
    kind: 'zhipu-coding-plan-quota', noPlan: snapshot.noPlan, fetchedAt: snapshot.fetchedAt, fiveHour, weekly, level,
  } };
}
