export type RemoteMoneyCurrency = 'CNY' | 'USD';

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

function projectTurnMoney(
  money: unknown,
  legacyUsd: unknown,
  isEstimateFlag: boolean,
): Pick<RemoteTurnCost, 'turnMoney' | 'turnCostUsd'> | null {
  const normalized = normalizeRemoteMoney(money);
  if (normalized && normalized.amount > 0) {
    const isEstimate = isEstimateFlag || normalized.kind === 'value-estimate';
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

export function remoteMessageCompletesTurn(
  message: RemoteTurnMessage,
  turnCost = readTurnCost(message),
): boolean {
  if (message.agentMeta?.failedSamplingAttempt) return false;
  return message.role === 'assistant' && (
    message.agentMeta?.turnCompleted === true
    || (turnCost.turnMoney?.amount ?? 0) > 0
    || turnCost.turnTotalTokens !== undefined
  );
}

export function readTurnCost(message: RemoteTurnMessage): RemoteTurnCost {
  if (message.role !== 'assistant') return {};
  const details = message.agentMeta?.turnUsageDetails as { totalTokens?: unknown } | null;
  const totalTokens = readNumber(details?.totalTokens);
  const usage: Pick<RemoteTurnCost, 'turnTotalTokens'> =
    totalTokens !== null && totalTokens > 0 ? { turnTotalTokens: totalTokens } : {};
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
