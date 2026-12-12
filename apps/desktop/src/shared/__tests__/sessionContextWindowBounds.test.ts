import { describe, expect, it } from 'vitest';

import {
  isSessionContextWindowAgentKind,
  normalizeSessionContextWindowBounds,
  normalizeSessionContextWindowBoundsRoute,
} from '../sessionContextWindowBounds';

describe('normalizeSessionContextWindowBounds', () => {
  it('keeps the well-formed payload the controlled device returns', () => {
    expect(
      normalizeSessionContextWindowBounds({
        providerId: 'xd', defaultWindow: 200_000, maxWindow: 1_000_000, modelLimit: 100_000,
        budget: 250_000, budgetCustomized: true, defaultEffectiveWindow: 100_000, maxEffectiveWindow: 1_000_000,
      }),
    ).toEqual({
      providerId: 'xd', defaultWindow: 200_000, maxWindow: 1_000_000, modelLimit: 100_000,
      budget: 250_000, budgetCustomized: true, defaultEffectiveWindow: 100_000,
      maxEffectiveWindow: 1_000_000, effectiveWindowsReported: true,
    });
    expect(
      normalizeSessionContextWindowBounds({
        providerId: 'xd', defaultWindow: 200_000, maxWindow: null, modelLimit: null,
      }),
    ).toEqual({
      providerId: 'xd', defaultWindow: 200_000, maxWindow: null, modelLimit: null,
      budget: null, budgetCustomized: false, defaultEffectiveWindow: null, maxEffectiveWindow: null,
      effectiveWindowsReported: false,
    });
    expect(
      normalizeSessionContextWindowBounds({
        providerId: 'xd', defaultWindow: 200_000, maxWindow: null, modelLimit: null,
        budget: -5, budgetCustomized: 'yes', defaultEffectiveWindow: 0, maxEffectiveWindow: 0,
      }),
    ).toEqual({
      providerId: 'xd', defaultWindow: 200_000, maxWindow: null, modelLimit: null,
      budget: null, budgetCustomized: false, defaultEffectiveWindow: null, maxEffectiveWindow: null,
      effectiveWindowsReported: true,
    });
  });

  it('treats any unusable shape as unknown instead of guessing a ceiling', () => {
    expect(normalizeSessionContextWindowBounds(null)).toBeNull();
    expect(normalizeSessionContextWindowBounds(undefined)).toBeNull();
    expect(normalizeSessionContextWindowBounds('1000000')).toBeNull();
    expect(normalizeSessionContextWindowBounds({ defaultWindow: null, maxWindow: null, modelLimit: 900_000 }))
      .toBeNull();
    expect(
      normalizeSessionContextWindowBounds({
        providerId: '', defaultWindow: '200000', maxWindow: 400_000, modelLimit: -1,
      }),
    ).toEqual({
      providerId: null, defaultWindow: null, maxWindow: 400_000, modelLimit: null,
      budget: null, budgetCustomized: false, defaultEffectiveWindow: null, maxEffectiveWindow: null,
      effectiveWindowsReported: false,
    });
    expect(normalizeSessionContextWindowBounds({ defaultWindow: 0, maxWindow: Number.NaN })).toBeNull();
  });
});

describe('normalizeSessionContextWindowBoundsRoute', () => {
  it('keeps a route the caller sends for the route it is displaying', () => {
    expect(
      normalizeSessionContextWindowBoundsRoute({
        agent: 'pi', providerId: 'commandcode', model: 'deepseek/deepseek-v4.1-flash',
      }),
    ).toEqual({ agent: 'pi', providerId: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' });
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'claude-code', model: 'grok-4.6' }))
      .toEqual({ agent: 'claude-code', providerId: null, model: 'grok-4.6' });
    expect(normalizeSessionContextWindowBoundsRoute({ agent: ' pi ', providerId: ' xd ', model: ' m ' }))
      .toEqual({ agent: 'pi', providerId: 'xd', model: 'm' });
  });

  it('rejects anything that is not a complete route instead of answering half of it', () => {
    expect(normalizeSessionContextWindowBoundsRoute(null)).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute('pi')).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute(['pi', 'xd', 'm'])).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({})).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'pi' })).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ model: 'm' })).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'cc', model: 'm' })).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'pi', model: 42 })).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'pi', providerId: 7, model: 'm' })).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'pi', model: '' })).toBeNull();
    expect(normalizeSessionContextWindowBoundsRoute({ agent: 'pi', model: 'x'.repeat(300) })).toBeNull();
  });

  it('recognizes exactly the three maker-core engine kinds', () => {
    expect(isSessionContextWindowAgentKind('claude-code')).toBe(true);
    expect(isSessionContextWindowAgentKind('pi')).toBe(true);
    expect(isSessionContextWindowAgentKind('codex')).toBe(true);
    expect(isSessionContextWindowAgentKind('cc')).toBe(false);
    expect(isSessionContextWindowAgentKind(null)).toBe(false);
  });
});
