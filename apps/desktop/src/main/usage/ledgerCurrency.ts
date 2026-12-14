import type { MoneyCurrency } from '../../shared/regionalMoney.js';

export const LEDGER_CURRENCY_FALLBACK: MoneyCurrency = 'USD';

let active: MoneyCurrency | null = null;
let lastKnown: MoneyCurrency | null = null;

export function setActiveLedgerCurrency(currency: MoneyCurrency | null): void {
  active = currency;
  if (currency) lastKnown = currency;
}

export function hydrateLastKnownLedgerCurrency(currency: MoneyCurrency | null): void {
  if (currency && !lastKnown) lastKnown = currency;
}

export function resetLedgerCurrencyForAccountSwitch(): void {
  active = null;
  lastKnown = null;
}

export function currentLedgerCurrency(): MoneyCurrency {
  return active ?? lastKnown ?? LEDGER_CURRENCY_FALLBACK;
}

export function isLedgerCurrencyKnown(): boolean {
  return active !== null || lastKnown !== null;
}

export function __resetActiveLedgerCurrencyForTesting(): void {
  active = null;
  lastKnown = null;
}
