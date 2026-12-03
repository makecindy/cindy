import type { MinimalAgentEvent } from '../../cindy-brain/subscriptionGateway.js';
import type { TokenMeterTurnUsage } from './ledger.js';

/**
 * Per-request input tokens for one settled turn.
 *
 * Both harnesses already report one row per upstream request, so the meter can
 * pair its own record with the provider's count instead of guessing from turn
 * totals. Field names differ: Pi pushes `UsageSegment`, ACP keeps prompt
 * receipts that wrap `usage`.
 */
export function tokenMeterTurnUsageOf(ev: MinimalAgentEvent): TokenMeterTurnUsage | null {
  if (ev.type !== 'done') return null;
  const data = ev.data as { segments?: unknown; usageParts?: unknown; usage?: unknown } | undefined;
  if (!data) return null;

  const fromPi = perRequestInputs(
    (data.usage as { segments?: unknown } | undefined)?.segments,
    'inputTokens',
    'cacheReadTokens',
    'cacheCreateTokens',
  );
  if (fromPi) return { inputTokens: fromPi };

  const fromAcp = perRequestInputs(
    data.usageParts,
    'inputTokens',
    'cacheReadTokens',
    'cacheCreationTokens',
  );
  if (fromAcp) return { inputTokens: fromAcp };

  // Older or partial payloads: the turn total is the only figure available, and
  // a single row keeps a one-request turn usable without inventing a split.
  const total = (data.usage ?? data) as {
    inputTokens?: unknown;
    cacheReadTokens?: unknown;
    cacheCreationTokens?: unknown;
    cacheCreateTokens?: unknown;
  };
  const sum =
    nonNegative(total.inputTokens) +
    nonNegative(total.cacheReadTokens) +
    nonNegative(total.cacheCreationTokens ?? total.cacheCreateTokens);
  return sum > 0 ? { inputTokens: [sum] } : null;
}

function perRequestInputs(
  rows: unknown,
  input: string,
  cacheRead: string,
  cacheCreate: string,
): number[] | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: number[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') return null;
    const usage = (row as { usage?: unknown }).usage ?? row;
    if (!usage || typeof usage !== 'object') return null;
    const u = usage as Record<string, unknown>;
    const total = nonNegative(u[input]) + nonNegative(u[cacheRead]) + nonNegative(u[cacheCreate]);
    if (total <= 0) return null;
    out.push(total);
  }
  return out;
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
