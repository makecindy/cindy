import type { MinimalAgentEvent } from '../../cindy-brain/subscriptionGateway.js';
import type { TokenMeterTurnUsage, TokenMeterUsageRow } from './ledger.js';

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
  const data = ev.data as
    | { segments?: unknown; usageParts?: unknown; usageSegments?: unknown; usage?: unknown }
    | undefined;
  if (!data) return null;

  const usage = data.usage as { segments?: unknown; settlementId?: unknown } | undefined;
  // Pi：segments 是同一 settlementId 内的累计快照，同键替换才不会在续跑边界上重复累加。
  const fromPi = perRequestInputs(usage?.segments, settlementPrefix('pi', usage?.settlementId));
  if (fromPi) return { inputTokens: fromPi };

  // Claude Code 把逐请求用量放在 done 事件顶层的 usageSegments（每边界只报增量桶，
  // 元素字段名与 Pi 一致），逐边界追加。
  const fromClaudeCode = perRequestInputs(data.usageSegments);
  if (fromClaudeCode) return { inputTokens: fromClaudeCode };

  const fromAcp = perRequestInputs(data.usageParts);
  if (fromAcp) return { inputTokens: fromAcp };

  // Older or partial payloads: the turn total is the only figure available, and
  // a single row keeps a one-request turn usable without inventing a split.
  const total = (usage ?? data) as Record<string, unknown>;
  const sum =
    nonNegative(total.inputTokens ?? total.input_tokens) +
    nonNegative(total.cacheReadTokens ?? total.cache_read_input_tokens) +
    nonNegative(
      total.cacheCreateTokens ?? total.cacheCreationTokens ?? total.cache_creation_input_tokens,
    );
  if (sum <= 0) return null;
  return {
    inputTokens: [
      { key: settlementPrefix('total', usage?.settlementId ?? total.settlementId), input: sum },
    ],
  };
}

/** 累计快照行的身份键前缀；没有结算号时返回 null（按逐边界增量追加）。 */
function settlementPrefix(kind: string, settlementId: unknown): string | null {
  if (settlementId === undefined || settlementId === null || settlementId === '') return null;
  return `${kind}/${String(settlementId)}`;
}

function perRequestInputs(rows: unknown, prefix?: string | null): TokenMeterUsageRow[] | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: TokenMeterUsageRow[] = [];
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row !== 'object') return null;
    const record = row as { usage?: unknown; id?: unknown };
    const usage = record.usage ?? row;
    if (!usage || typeof usage !== 'object') return null;
    const u = usage as Record<string, unknown>;
    const total =
      nonNegative(u.inputTokens) +
      nonNegative(u.cacheReadTokens) +
      nonNegative(u.cacheCreateTokens ?? u.cacheCreationTokens ?? u.cache_creation_input_tokens);
    if (total <= 0) return null;
    const key = prefix
      ? `${prefix}/${record.id !== undefined && record.id !== null ? String(record.id) : `#${index}`}`
      : null;
    out.push({ key, input: total });
  }
  return out;
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
