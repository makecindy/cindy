import { describe, expect, it } from 'vitest';
import { catalogModelIdentity } from '../catalogModelIdentity.js';
import { isGeminiModel, matchAllowedModelId, recognizedModelFamily, stripFlattenedVendor } from '../modelIdentityRules.js';

describe('matchAllowedModelId', () => {
  it('matches hyphenated Claude usage ids against dotted policy ids and the reverse', () => {
    expect(matchAllowedModelId('claude-sonnet-4-6', new Set(['claude-sonnet-4.6']))).toBe('claude-sonnet-4.6');
    expect(matchAllowedModelId('claude-sonnet-4-6-20260101', new Set(['claude-sonnet-4.6']))).toBe('claude-sonnet-4.6');
    expect(matchAllowedModelId('anthropic/claude-opus-4-5', new Set(['claude-opus-4.5']))).toBe('claude-opus-4.5');
    expect(matchAllowedModelId('claude-sonnet-4.6', new Set(['claude-sonnet-4-6']))).toBe('claude-sonnet-4-6');
  });

  it('matches region and Bedrock forms against dotted policy ids', () => {
    expect(matchAllowedModelId('us.anthropic.claude-opus-4-5', new Set(['claude-opus-4.5']))).toBe('claude-opus-4.5');
    expect(matchAllowedModelId('global.anthropic.claude-sonnet-4-6-v1:0', new Set(['claude-sonnet-4.6']))).toBe('claude-sonnet-4.6');
  });

  it('does not match a different version', () => {
    expect(matchAllowedModelId('claude-sonnet-4-5', new Set(['claude-sonnet-4.6']))).toBeUndefined();
  });
});

describe('isGeminiModel', () => {
  it('accepts Gemini ids and display names', () => {
    expect(isGeminiModel({ id: 'gemini-2.5-pro' })).toBe(true);
    expect(isGeminiModel({ id: 'google/gemini-3-pro' })).toBe(true);
    expect(isGeminiModel({ id: 'gemini' })).toBe(true);
    expect(isGeminiModel({ id: 'x', displayName: 'Gemini 3 Pro' })).toBe(true);
    expect(isGeminiModel({ id: '', displayName: 'Gemini 3 Pro' })).toBe(true);
    expect(isGeminiModel({ id: 'unknown', displayName: 'Gemini 3 Pro' })).toBe(true);
    expect(isGeminiModel({ id: '', displayName: 'Gemma 3' })).toBe(false);
    expect(isGeminiModel({ id: 'custom/gemini-2.5-pro' })).toBe(false);
    expect(isGeminiModel({ id: 'custom/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' })).toBe(true);
    expect(isGeminiModel({ id: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' })).toBe(true);
    expect(isGeminiModel({ id: 'custom/gemini-2.5-pro', displayName: 'Gemma 3' })).toBe(false);
  });

  it('rejects other Google-family models', () => {
    expect(isGeminiModel({ id: 'gemma-3-27b' })).toBe(false);
    expect(isGeminiModel({ id: 'lyria-2' })).toBe(false);
    expect(isGeminiModel({ id: 'gemma-3', displayName: 'Gemma 3' })).toBe(false);
    expect(isGeminiModel({ id: 'claude-sonnet-4-6', displayName: 'Gemini' })).toBe(false);
    expect(isGeminiModel({ id: 'gemma-3-27b', displayName: 'Gemini Gemma' })).toBe(false);
  });
});

describe('recognizedFamily', () => {
  it('ignores private namespaces so their GPT-looking tails stay unattributed', () => {
    expect(recognizedModelFamily('custom/gpt-5')).toBeUndefined();
    expect(recognizedModelFamily('byok-org/gpt-5')).toBeUndefined();
    expect(recognizedModelFamily('gpt-5')).toBe('openai');
    expect(catalogModelIdentity().recognizedFamily('custom/gpt-5')).toBeUndefined();
    expect(catalogModelIdentity().recognizedFamily('openai/gpt-5')).toBe('openai');
    expect(catalogModelIdentity().recognizedFamily('claude-sonnet-4-6')).toBe('anthropic');
  });
});
