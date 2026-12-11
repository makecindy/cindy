import { describe, expect, it, beforeEach } from 'vitest';

import { DEFAULT_USAGE_CURRENCY } from '../../../shared/regionalMoney';
import {
  LEDGER_CURRENCY_FALLBACK,
  __resetActiveLedgerCurrencyForTesting,
  currentLedgerCurrency,
  hydrateLastKnownLedgerCurrency,
  isLedgerCurrencyKnown,
  resetLedgerCurrencyForAccountSwitch,
  setActiveLedgerCurrency,
} from '../ledgerCurrency';

describe('ledger currency fallback chain', () => {
  beforeEach(() => {
    __resetActiveLedgerCurrencyForTesting();
  });

  it('falls back to USD rather than the build region when nothing is known', () => {
    expect(isLedgerCurrencyKnown()).toBe(false);
    expect(currentLedgerCurrency()).toBe('USD');
    expect(LEDGER_CURRENCY_FALLBACK).toBe('USD');
  });

  it('keeps the last known currency when a sync fails to confirm one', () => {
    setActiveLedgerCurrency('CNY');
    expect(currentLedgerCurrency()).toBe('CNY');

    setActiveLedgerCurrency(null);
    expect(currentLedgerCurrency()).toBe('CNY');
    expect(isLedgerCurrencyKnown()).toBe(true);
  });

  it('lets a newly confirmed currency win over the last known one', () => {
    setActiveLedgerCurrency('CNY');
    setActiveLedgerCurrency('USD');
    expect(currentLedgerCurrency()).toBe('USD');
  });

  it('hydrates a persisted currency only while nothing is known yet', () => {
    hydrateLastKnownLedgerCurrency('CNY');
    expect(currentLedgerCurrency()).toBe('CNY');

    setActiveLedgerCurrency('USD');
    hydrateLastKnownLedgerCurrency('CNY');
    setActiveLedgerCurrency(null);
    expect(currentLedgerCurrency()).toBe('USD');
  });

  it('ignores a null hydrate', () => {
    hydrateLastKnownLedgerCurrency(null);
    expect(isLedgerCurrencyKnown()).toBe(false);
    expect(currentLedgerCurrency()).toBe('USD');
  });

  it('drops the last known currency at an account boundary', () => {
    setActiveLedgerCurrency('CNY');
    resetLedgerCurrencyForAccountSwitch();
    expect(isLedgerCurrencyKnown()).toBe(false);
    expect(currentLedgerCurrency()).toBe('USD');
  });

  it('does not read the build region at all', () => {
    if (DEFAULT_USAGE_CURRENCY === 'CNY') {
      expect(currentLedgerCurrency()).not.toBe(DEFAULT_USAGE_CURRENCY);
    }
    expect(currentLedgerCurrency()).toBe('USD');
  });
});
