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
    | {
        segments?: unknown;
        usageParts?: unknown;
        usageSegments?: unknown;
        usageSegmentsComplete?: unknown;
        usage?: unknown;
      }
    | undefined;
  if (!data) return null;

  const usage = data.usage as
    { segments?: unknown; settlementId?: unknown; segmentsComplete?: unknown } | undefined;
  // Pi：segments 在 turn 开始时重置并随请求累积；带 settlementId 时同一结算号内
  // 重投递/重报是累计快照（同键替换），没有结算号就当逐边界增量（追加+数量核对保护）。
  // segmentsComplete=false 是引擎的 fail-closed 信号：行不完整，照常配对但不进训练。
  const piPrefix = settlementPrefix('pi', usage?.settlementId);
  const fromPi = perRequestInputs(usage?.segments, piPrefix);
  if (fromPi) {
    return {
      inputTokens: fromPi.rows,
      mode: piPrefix ? 'snapshot' : 'window',
      calibratable: usage?.segmentsComplete !== false && !fromPi.boundaryUnknown,
    };
  }

  // Claude Code 把逐请求用量放在 done 事件顶层的 usageSegments（每边界只报增量桶，
  // 元素字段名与 Pi 一致），逐边界追加。CC 子请求可并发重叠：派发序≠响应序，
  // 计量侧看不到响应流，无法证明顺序 → CC 窗口一律不进训练（估计照常发布，
  // saved 只靠先验与无截距差值，不受影响）。
  const fromClaudeCode = perRequestInputs(data.usageSegments);
  if (fromClaudeCode) {
    return {
      inputTokens: fromClaudeCode.rows,
      mode: 'window',
      calibratable: false,
    };
  }

  const fromAcp = perRequestInputs(data.usageParts);
  if (fromAcp)
    return { inputTokens: fromAcp.rows, mode: 'window', calibratable: !fromAcp.boundaryUnknown };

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
  // Older or partial payloads: the turn total is the only figure available.
  // 语义未知（回合总量），不用于校准，也不据此发布每请求结算。
  return {
    inputTokens: [
      { key: settlementPrefix('total', usage?.settlementId ?? total.settlementId), input: sum },
    ],
    mode: 'unknown',
  };
}

/** 累计快照行的身份键前缀；没有结算号时返回 null（按逐边界增量追加）。 */
function settlementPrefix(kind: string, settlementId: unknown): string | null {
  if (settlementId === undefined || settlementId === null || settlementId === '') return null;
  return `${kind}/${String(settlementId)}`;
}

function perRequestInputs(
  rows: unknown,
  prefix?: string | null,
): { rows: TokenMeterUsageRow[]; boundaryUnknown: boolean } | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const out: TokenMeterUsageRow[] = [];
  let boundaryUnknown = false;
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
    // requestBoundaryUnknown=true 的行无法归属到具体请求（如 Codex 拆分累计增量
    // 失败时的单行累计），照常配对发布估计，但不进训练。
    if (u.requestBoundaryUnknown === true) boundaryUnknown = true;
    const key = prefix
      ? `${prefix}/${record.id !== undefined && record.id !== null ? String(record.id) : `#${index}`}`
      : null;
    out.push({ key, input: total });
  }
  return { rows: out, boundaryUnknown };
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
