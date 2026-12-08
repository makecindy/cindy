import { describe, expect, it } from 'vitest';

import {
  normalizeBotContextWindowBudgetCapability,
  normalizeBotModelCapabilitiesOrThrow,
} from '../botProfileWriterCore';

describe('buddy context window budget write boundary', () => {
  it('keeps a plausible budget', () => {
    expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: 262_144 }))
      .toEqual({ contextWindowBudget: 262_144 });
    expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: 900_000_000 }))
      .toEqual({ contextWindowBudget: 100_000_000 });
  });

  it('drops unusable values instead of failing the whole save', () => {
    for (const invalid of [0, -1, -250_000, Number.NaN, Number.POSITIVE_INFINITY, 999, 'big', null, {}, []]) {
      expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: invalid, memory: true }))
        .toEqual({ memory: true });
    }
  });

  it('leaves an absent field absent and keeps every other capability untouched', () => {
    expect(normalizeBotContextWindowBudgetCapability({ memory: false })).toEqual({ memory: false });
    expect(normalizeBotContextWindowBudgetCapability({ contextWindowBudget: 300_000, memory: false }))
      .toEqual({ contextWindowBudget: 300_000, memory: false });
  });

  it('runs inside the main-owned capabilities normalization', () => {
    const next = normalizeBotModelCapabilitiesOrThrow({ contextWindowBudget: 1_048_576, memory: true });
    expect(next.contextWindowBudget).toBe(1_048_576);
    expect(normalizeBotModelCapabilitiesOrThrow({ contextWindowBudget: -5 }).contextWindowBudget)
      .toBeUndefined();
  });
});
