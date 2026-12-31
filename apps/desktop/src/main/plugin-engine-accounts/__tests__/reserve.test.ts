import { describe, expect, it } from 'vitest';
import { pluginUsageState } from '../runtime.js';

describe('pluginUsageState minWindowLeft for reserve enforcement', () => {
  it('computes the tightest remaining percent across live applicable windows', () => {
    const now = Date.parse('2026-12-27T10:00:00Z');
    const state = pluginUsageState({
      updatedAt: now,
      windows: [
        { label: '5h', remainingPercent: 40, windowMinutes: 300, resetsAt: now + 3600_000 },
        { label: '7d', remainingPercent: 5, windowMinutes: 10080, resetsAt: now + 86_400_000 },
        { label: 'Expired', remainingPercent: 0, windowMinutes: 300, resetsAt: now - 1000 },
        { label: 'Other model', remainingPercent: 1, models: ['other-model'], resetsAt: now + 3600_000 },
      ],
    }, 'target-model', now);
    expect(state.limited).toBe(false);
    expect(state.minWindowLeft).toBe(5);
  });

  it('includes model-scoped windows without windowMinutes in minWindowLeft', () => {
    const now = Date.parse('2026-12-27T10:00:00Z');
    const state = pluginUsageState({
      updatedAt: now,
      windows: [
        { label: 'Model bucket', remainingPercent: 4, models: ['gemini-3-pro'], resetsAt: now + 3600_000 },
      ],
    }, 'gemini-3-pro', now);
    expect(state.limited).toBe(false);
    expect(state.minWindowLeft).toBe(4);
  });

  it('omits minWindowLeft when no live applicable windows exist', () => {
    const now = Date.parse('2026-12-27T10:00:00Z');
    const state = pluginUsageState({ updatedAt: now, windows: [] }, 'gemini-3-pro', now);
    expect(state.limited).toBe(false);
    expect(state.minWindowLeft).toBeUndefined();
  });
});
