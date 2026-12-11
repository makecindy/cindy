import { eq } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import type { MoneyCurrency, RegionalMoney } from '../../shared/regionalMoney.js';
import { currentLedgerCurrency } from '../usage/ledgerCurrency.js';

export async function readSessionModelForUsage(sessionId: string): Promise<string> {
  try {
    const row = await getDbClient()
      .drizzle.select({ model: sessions.model })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    return row?.model || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function unpricedSubscriptionValueMarker(
  currency: MoneyCurrency = currentLedgerCurrency(),
): RegionalMoney {
  return {
    amount: 0,
    currency,
    approximate: true,
    kind: 'value-estimate',
    estimateReasons: ['subscription-value', 'reference-price'],
  };
}
