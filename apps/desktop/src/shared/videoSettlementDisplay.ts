export type VideoSettlementDisplay =
  | { model: string; currency: 'CNY' | 'USD'; state: 'pending' }
  | { model: string; currency: 'CNY' | 'USD'; state: 'complete'; chargedAmount: string };

export function normalizeVideoSettlementDisplays(value: unknown): VideoSettlementDisplay[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: VideoSettlementDisplay[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { model, currency, state, chargedAmount } = item;
    if (typeof model !== 'string' || !model || model.length > 256 || (currency !== 'USD' && currency !== 'CNY')) continue;
    if (state === 'pending') result.push({ model, currency, state });
    else if (state === 'complete' && typeof chargedAmount === 'string' && chargedAmount.length <= 128 && /^\d+(?:\.\d+)?$/.test(chargedAmount)) {
      result.push({ model, currency, state, chargedAmount });
    }
  }
  return result.length ? result : undefined;
}
