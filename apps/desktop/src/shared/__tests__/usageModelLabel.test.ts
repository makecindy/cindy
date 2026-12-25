import { describe, expect, it } from 'vitest';
import { createUsageModelResolver, formatModelShort, usageModelIdentity } from '../usageModelLabel';

describe('usage model labels for exact configured ids', () => {
  it('resolves suffixed spellings of OpenRouter Auto Router as its own model', () => {
    const resolve = createUsageModelResolver([
      { id: 'auto', name: 'Auto' },
      { id: 'openrouter/auto', name: 'Auto Router' },
    ]);
    expect(resolve('openrouter/auto')).toEqual({ model: 'openrouter/auto', modelLabel: 'Auto Router' });
    expect(resolve('openrouter/auto:online')).toEqual({ model: 'openrouter/auto', modelLabel: 'Auto Router' });
    expect(resolve('openrouter/auto-high')).toEqual({ model: 'openrouter/auto', modelLabel: 'Auto Router' });
    expect(resolve('auto')).toEqual({ model: 'auto', modelLabel: 'Auto' });
    expect(formatModelShort('openrouter/auto:online')).toBe('openrouter/auto');
    expect(formatModelShort('openrouter/auto-high')).toBe('openrouter/auto');
    expect(usageModelIdentity('openrouter/auto:online')).toBe('openrouter/auto');
  });
});
