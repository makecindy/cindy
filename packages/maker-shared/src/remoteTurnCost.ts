export type RemoteMoneyCurrency = 'CNY' | 'USD';

/** Desktop 经 device-link 下发的结构化金额。 */
export interface RemoteMoney {
  amount: number;
  currency: RemoteMoneyCurrency;
  approximate: boolean;
  kind: 'actual-cost' | 'value-estimate';
}

export function normalizeRemoteMoney(value: unknown): RemoteMoney | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Partial<RemoteMoney>;
  if (
    typeof raw.amount !== 'number'
    || !Number.isFinite(raw.amount)
    || raw.amount < 0
    || (raw.currency !== 'CNY' && raw.currency !== 'USD')
    || typeof raw.approximate !== 'boolean'
    || (raw.kind !== 'actual-cost' && raw.kind !== 'value-estimate')
  ) {
    return null;
  }
  return {
    amount: raw.amount,
    currency: raw.currency,
    approximate: raw.approximate,
    kind: raw.kind,
  };
}

interface RemoteTurnMessage {
  role: string;
  agentMeta?: Record<string, unknown> | null;
}

interface RemoteTurnCost {
  turnMoney?: RemoteMoney;
  turnCostUsd?: number;
  turnTotalTokens?: number;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * agentMeta 里一对「金额 + 旧版 USD 数字 + 估算标记」→ 操作行可显示的金额投影。
 * 用户轮累计与当前 segment 走同一个实现,免得两处各写一份判据后漂移。
 */
function projectTurnMoney(
  money: unknown,
  legacyUsd: unknown,
  isEstimateFlag: boolean,
): Pick<RemoteTurnCost, 'turnMoney' | 'turnCostUsd'> | null {
  const normalized = normalizeRemoteMoney(money);
  if (normalized && normalized.amount > 0) {
    const isEstimate = isEstimateFlag || normalized.kind === 'value-estimate';
    // NormalizedRemoteMessage is a display projection, not the accounting record. Fold the
    // separate wire flag into turnMoney so visible text and accessibility cannot choose
    // different estimate semantics for mixed actual-cost + value-estimate user-turn totals.
    const displayMoney: RemoteMoney = isEstimate
      ? { ...normalized, approximate: true, kind: 'value-estimate' }
      : normalized;
    return {
      turnMoney: displayMoney,
      ...(displayMoney.currency === 'USD' ? { turnCostUsd: displayMoney.amount } : {}),
    };
  }
  const cost = readNumber(legacyUsd);
  if (cost === null || cost <= 0) return null;
  return {
    turnMoney: {
      amount: cost,
      currency: 'USD',
      approximate: isEstimateFlag,
      kind: isEstimateFlag ? 'value-estimate' : 'actual-cost',
    },
    turnCostUsd: cost,
  };
}

/** Same completion boundary for normalization and streaming-prefix invalidation. */
export function remoteMessageCompletesTurn(
  message: RemoteTurnMessage,
  turnCost = readTurnCost(message),
): boolean {
  if (message.agentMeta?.failedSamplingAttempt) return false;
  return message.role === 'assistant' && (
    message.agentMeta?.turnCompleted === true
    || (turnCost.turnMoney?.amount ?? 0) > 0
    // Usage without a price is also written only when the turn ends.
    || turnCost.turnTotalTokens !== undefined
  );
}

export function readTurnCost(message: RemoteTurnMessage): RemoteTurnCost {
  if (message.role !== 'assistant') return {};
  // 用量与金额分开读:桌面算不出报价的轮次只落 turnUsageDetails,操作行退回显示 token。
  const details = message.agentMeta?.turnUsageDetails as { totalTokens?: unknown } | null;
  const totalTokens = readNumber(details?.totalTokens);
  const usage: Pick<RemoteTurnCost, 'turnTotalTokens'> =
    totalTokens !== null && totalTokens > 0 ? { turnTotalTokens: totalTokens } : {};
  // 整轮累计优先于当前 segment(与桌面 MessageActionBar 的 displayedMoney 同口径):
  // 一次用户请求含多个自动续跑 segment 时,操作行只挂在收尾正文上,而它要承载整轮总额;
  // 收尾 segment 缺报价的轮次更是只有 userTurnCost。两者独立判定,不互为前提
  // (不变量正本见 apps/desktop/src/shared/turnCostPayload.ts)。
  const projected =
    projectTurnMoney(
      message.agentMeta?.userTurnCost,
      message.agentMeta?.userTurnCostUsd,
      message.agentMeta?.userTurnCostIsEstimate === true,
    ) ??
    projectTurnMoney(
      message.agentMeta?.turnCost,
      message.agentMeta?.turnCostUsd,
      message.agentMeta?.turnCostIsEstimate === true,
    );
  return projected ? { ...usage, ...projected } : usage;
}
