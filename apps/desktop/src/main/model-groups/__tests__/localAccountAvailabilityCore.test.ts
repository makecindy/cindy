import { describe, expect, it } from 'vitest';
import { localAccountAvailability } from '../localAccountAvailabilityCore.js';

const NOW = Date.UTC(2026, 11, 23, 22);
const RESET = NOW + 3 * 24 * 3_600_000;
const base = { usable: true, cooling: false, coolingScopes: undefined, model: 'claude-opus-5-6', now: NOW };

describe('localAccountAvailability', () => {
  it('keeps a healthy account selectable', () => {
    expect(localAccountAvailability(base)).toEqual({ available: true });
  });

  it('reports when an exhausted account recovers for the requested model', () => {
    expect(localAccountAvailability({
      ...base, cooling: true, coolingScopes: { 'claude:opus': RESET, 'claude:haiku': RESET + 1 },
    })).toEqual({ available: false, quotaLimit: { untilMs: RESET } });
  });

  it('does not call a short failure cooldown out of quota', () => {
    expect(localAccountAvailability({
      ...base, cooling: true, coolingScopes: { '': NOW + 2 * 60_000 },
    })).toEqual({ available: false });
  });

  it('uses only the quota reset when a failure cooldown is also active', () => {
    expect(localAccountAvailability({
      ...base, cooling: true, coolingScopes: { '': NOW + 2 * 60_000, 'claude:opus': RESET },
    })).toEqual({ available: false, quotaLimit: { untilMs: RESET } });
  });

  it('does not claim exhaustion when no cooldown can be read', () => {
    expect(localAccountAvailability({ ...base, cooling: true })).toEqual({ available: false });
  });

  it('ignores an expired quota scope', () => {
    expect(localAccountAvailability({
      ...base, cooling: true, coolingScopes: { 'claude:opus': NOW - 1 },
    })).toEqual({ available: false });
  });

  it('does not describe a signed-out account as out of quota', () => {
    expect(localAccountAvailability({
      ...base, usable: false, cooling: true, coolingScopes: { 'claude:opus': RESET },
    })).toEqual({ available: false });
  });
});
