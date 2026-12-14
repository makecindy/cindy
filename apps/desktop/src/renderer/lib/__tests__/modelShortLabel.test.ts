import { describe, it, expect } from 'vitest';

import { formatModelShortLabel } from '../modelShortLabel';

describe('formatModelShortLabel', () => {
  it.each([
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-haiku-4-5', 'Haiku 4.5'],
    ['claude-opus-4-8', 'Opus 4.8'],
    ['claude-opus-4-8[1m]', 'Opus 4.8'],
    ['claude-opus-4-8-20251101[1m]', 'Opus 4.8'],
    ['claude-sonnet-4-6', 'Sonnet 4.6'],
    ['claude-fable-5', 'Fable 5'],
    ['claude-fable-5-0', 'Fable 5.0'],
    ['claude-nova-5-0', 'Nova 5.0'],
    ['us.anthropic.claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['gpt-5.5', 'GPT-5.5'],
    ['gpt-5.4-mini', 'GPT-5.4 Mini'],
    ['codex/gpt-5.5', 'GPT-5.5'],
    ['openai-codex/gpt-5.5', 'GPT-5.5'],
    ['some-future-model', 'Some Future Model'],
    ['', ''],
  ])('formats %s → %s', (input, expected) => {
    expect(formatModelShortLabel(input)).toBe(expected);
  });

  it('tolerates null / undefined', () => {
    expect(formatModelShortLabel(undefined)).toBe('');
    expect(formatModelShortLabel(null)).toBe('');
  });

  it('trims surrounding whitespace', () => {
    expect(formatModelShortLabel('  claude-haiku-4-5  ')).toBe('Haiku 4.5');
  });
});
