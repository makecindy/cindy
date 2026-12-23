import { createLogger } from '../logger.js';

const log = createLogger('gatewayVideoSettlement');
const diagnosedHeaders = new WeakSet<Headers>();

export type GatewayVideoSettlementCurrency = 'CNY' | 'USD';

export type GatewayVideoSettlement =
  | { ref: string; currency: GatewayVideoSettlementCurrency; state: 'pending' }
  | {
      ref: string;
      state: 'complete';
      settlementId: string;
      chargedAmount: string;
      currency: GatewayVideoSettlementCurrency;
      outcome: string;
    };

export type GatewayVideoBillingProjection =
  | { mode: 'unknown' | 'legacy' }
  | { mode: 'final'; settlement: GatewayVideoSettlement | null };

function settlementHeader(headers: Headers, name: string): string | null {
  const current = headers.get(`Cindy-${name}`);
  const previous = headers.get(`X-Xindong-${name}`);
  if (current !== null && previous !== null && current !== previous && !diagnosedHeaders.has(headers)) {
    diagnosedHeaders.add(headers);
    log.warn('Conflicting Gateway video settlement headers', { field: name });
  }
  return current ?? previous;
}

function opaqueHeader(value: string | null): string | null {
  if (!value || value.length > 1024 || value.includes(',')) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return null;
  }
  return value;
}

function decimalAmount(value: string | null): string | null {
  if (!value || value.length > 128 || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  return value;
}

export function readGatewayVideoBilling(
  response: Pick<Response, 'status' | 'headers'>,
  source: 'lookup' | 'creation' = 'lookup',
): GatewayVideoBillingProjection {
  if (response.status === 401 || response.status === 403) return { mode: 'unknown' };
  const { headers } = response;
  const mode = settlementHeader(headers, 'Billing-Mode');
  if (mode !== 'final') return { mode: mode === 'legacy' ? 'legacy' : 'unknown' };
  const ref = opaqueHeader(settlementHeader(headers, 'Settlement-Ref'));
  const state = settlementHeader(headers, 'Settlement-State');
  const currency = settlementHeader(headers, 'Currency');
  if (!ref || (currency !== 'CNY' && currency !== 'USD')) return { mode: 'final', settlement: null };
  const pending: GatewayVideoSettlement = { ref, currency, state: 'pending' };
  if (state === 'pending') return { mode: 'final', settlement: pending };
  const incomplete = source === 'creation' && response.status >= 200 && response.status < 300 ? pending : null;
  if (state !== 'complete') return { mode: 'final', settlement: incomplete };
  const chargedAmount = decimalAmount(settlementHeader(headers, 'Charged-Amount'));
  const settlementId = opaqueHeader(settlementHeader(headers, 'Settlement-Id'));
  const outcome = opaqueHeader(settlementHeader(headers, 'Settlement-Outcome'));
  if (chargedAmount === null || !settlementId || !outcome) {
    return { mode: 'final', settlement: incomplete };
  }
  return { mode: 'final', settlement: { ref, state, settlementId, chargedAmount, currency, outcome } };
}

export function mergeGatewayVideoBilling(
  previous: GatewayVideoBillingProjection,
  incoming: GatewayVideoBillingProjection,
): GatewayVideoBillingProjection {
  if (previous.mode !== 'final') {
    return incoming.mode === 'unknown' ? previous : incoming;
  }
  if (incoming.mode !== 'final' || !incoming.settlement) return previous;
  if (previous.settlement?.state === 'complete') return previous;
  if (previous.settlement && (previous.settlement.ref !== incoming.settlement.ref ||
      previous.settlement.currency !== incoming.settlement.currency)) return previous;
  if (previous.settlement?.state === 'pending' && incoming.settlement.state === 'pending') return previous;
  return incoming;
}
