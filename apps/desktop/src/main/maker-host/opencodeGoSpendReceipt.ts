/** Parse the final OpenCode Chat Completions usage record received by the host.
 * The provider response reports charges and quota in different units. */
export interface OpenCodeGoSpendReceipt {
  providerReceiptId: string;
  billingSource: 'free' | 'balance' | 'go' | 'go-plus';
  balanceMicrousd: number;
  allowanceMicrousd: number | null;
}

interface OpenCodeUsageChunk {
  id?: unknown;
  usage?: {
    cost?: unknown;
    opencode?: { billing_source?: unknown; estimated?: unknown; allowance?: unknown };
  } | null;
}

function microusd(dollars: unknown): number | null {
  if (typeof dollars !== 'number' || !Number.isFinite(dollars) || dollars < 0) return null;
  const scaled = dollars * 1_000_000;
  const nearest = Math.round(scaled);
  // 供应商给的金额带亚微美元小数（实测 allowance 0.0048114），按微美元四舍五入，
  // 不因小数位拒绝整条回执；越界的数值仍然丢弃。
  return Number.isSafeInteger(nearest) && nearest <= 1e12 ? nearest : null;
}

export function readOpenCodeGoSpendReceipt(chunk: OpenCodeUsageChunk): OpenCodeGoSpendReceipt | null {
  const { id, usage } = chunk;
  const details = usage?.opencode;
  const source = details?.billing_source;
  if (typeof id !== 'string' || !id.trim() || details?.estimated ||
      (source !== 'free' && source !== 'balance' && source !== 'go' && source !== 'go-plus')) return null;
  const amount = microusd(usage?.cost);
  const allowance = microusd(details?.allowance);
  if (amount === null || ((source === 'go' || source === 'go-plus') && (amount !== 0 || allowance === null)) ||
      (source === 'free' && amount !== 0) || (details?.allowance !== undefined && allowance === null)) return null;
  return {
    providerReceiptId: id,
    billingSource: source,
    balanceMicrousd: amount,
    allowanceMicrousd: allowance,
  };
}
