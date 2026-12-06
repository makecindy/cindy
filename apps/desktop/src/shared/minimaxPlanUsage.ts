import type { AgentKind, Provider, ProviderView } from '@cindy/model-providers';

export const MINIMAX_PLAN_ORIGINS = ['https://api.minimax.io', 'https://api.minimaxi.com', 'https://api.minimax.cn'] as const;

export interface MiniMaxPlanWindow {
  id: 'current' | 'weekly';
  remainingPercent: number;
  resetsAt: number | null;
  durationMs: number | null;
}

export interface MiniMaxPlanUsageSnapshot {
  kind: 'minimax-plan-quota';
  windows: MiniMaxPlanWindow[];
  fetchedAt: number;
}

export function minimaxPlanUsageEndpoint(upstream: string): string | null {
  const url = URL.parse(upstream);
  if (!url || url.username || url.password || url.search || url.hash
    || !MINIMAX_PLAN_ORIGINS.some(origin => origin === url.origin)
    || !/^\/(v1|anthropic)\/?$/.test(url.pathname)) return null;
  const host = url.origin === MINIMAX_PLAN_ORIGINS[0] ? 'www.minimax.io' : 'www.minimaxi.com';
  return `https://${host}/v1/token_plan/remains`;
}

export function isMiniMaxPlanProvider(provider: Provider | ProviderView | null | undefined, agent?: AgentKind): boolean {
  if (provider?.auth?.method !== 'apiKey') return false;
  if ('connected' in provider && (!provider.connected || provider.removed || provider.suspended)) return false;
  const routes = agent ? [provider.routing[agent]] : Object.values(provider.routing);
  const active = routes.filter(route => route && !route.disabled);
  return active.length > 0 && active.every(route => route && minimaxPlanUsageEndpoint(route.upstream) !== null);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function epoch(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= 1e12 && value <= 8.64e15 ? value : null;
}

export function parseMiniMaxPlanUsage(value: unknown, fetchedAt: number): MiniMaxPlanUsageSnapshot {
  const payload = record(value);
  if (record(payload?.base_resp)?.status_code !== 0 || !Array.isArray(payload?.model_remains)) {
    throw new Error('Invalid MiniMax plan response');
  }
  const rows = payload.model_remains.map(record);
  // Only the shared text bucket is relevant to tasks. Never substitute a media bucket.
  const currentRows = rows.filter(row => row?.model_name === 'general');
  const textRows = currentRows.length ? currentRows : rows.filter(row => row?.model_name === 'MiniMax-M*');
  const windows: MiniMaxPlanWindow[] = [];
  if (textRows.length === 1 && textRows[0]) {
    const row = textRows[0];
    for (const id of ['current', 'weekly'] as const) {
      const weekly = id === 'weekly';
      const prefix = weekly ? 'current_weekly' : 'current_interval';
      const percent = row[`${prefix}_remaining_percent`];
      const status = row[`${prefix}_status`];
      if ((status != null && status !== 1 && status !== 2) || row[`${prefix}_total_count`] === 0
        || typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
      const resetsAt = epoch(row[weekly ? 'weekly_end_time' : 'end_time']);
      const startsAt = epoch(row[weekly ? 'weekly_start_time' : 'start_time']);
      windows.push({ id, remainingPercent: percent, resetsAt,
        durationMs: startsAt !== null && resetsAt !== null && resetsAt > startsAt ? resetsAt - startsAt : null });
    }
  }
  return { kind: 'minimax-plan-quota', windows, fetchedAt };
}
