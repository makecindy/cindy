import { describe, expect, it } from 'vitest';
import { compactModelDisplayName } from '../compactModelName.js';

describe('compactModelDisplayName', () => {
  it.each([
    ['Claude Opus 5.5', 'Opus 5.5'],
    ['Anthropic Claude Opus 5.5', 'Opus 5.5'],
    ['Opus 5.5', 'Opus 5.5'],
    ['Claude Sonnet 4.6 (Thinking)', 'Sonnet 4.6'],
    ['Claude Haiku 4.5 (Fast)', 'Haiku 4.5'],
    ['Claude Fable 5.2', 'Fable 5.2'],
    ['Claude 3.5', 'Claude 3.5'],
    ['OpenAI GPT-5.5', 'GPT-5.5'],
    ['GPT-5.6-Luna (bridge)', 'GPT-5.6-Luna'],
    ['GPT-6.2-Sol', 'GPT-6.2-Sol'],
    ['Google Gemini 3.1 Pro (Preview)', 'Gemini 3.1 Pro'],
    ['Gemini 4 Neon (High)', 'Gemini 4 Neon'],
    ['Kimi K2.8 Preview', 'Kimi K2.8'],
    ['DeepSeek V4.1 Flash', 'DeepSeek V4.1 Flash'],
    ['Qwen 3.5 Max', 'Qwen 3.5 Max'],
    ['通义千问 3.5 Max', '通义千问 3.5 Max'],
    ['GLM-5.3-Flash', 'GLM-5.3-Flash'],
    ['xAI Grok 4.5', 'Grok 4.5'],
    ['Claude Opus 4.6 20260514', 'Opus 4.6'],
    ['o3', 'o3'],
    ['(Custom)', '(Custom)'],
  ])('compacts %s → %s', (input, expected) => {
    expect(compactModelDisplayName(input)).toBe(expected);
  });

  it('returns null for empty or missing input', () => {
    expect(compactModelDisplayName('')).toBeNull();
    expect(compactModelDisplayName('   ')).toBeNull();
    expect(compactModelDisplayName(null)).toBeNull();
    expect(compactModelDisplayName(undefined)).toBeNull();
  });
});
