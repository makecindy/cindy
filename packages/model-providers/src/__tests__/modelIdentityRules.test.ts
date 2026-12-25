import { describe, expect, it } from 'vitest';
import { catalogModelIdentity } from '../catalogModelIdentity.js';
import { isGeminiModel, matchAllowedModelId, modelCandidates, recognizedModelFamily, sameModelKey, stripFlattenedVendor } from '../modelIdentityRules.js';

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

  it('matches suffixed spellings to the listed vendor-prefixed model', () => {
    const editions = new Set(['qwen/qwen3.7-max', 'qwen3.7']);
    expect(matchAllowedModelId('qwen3.7-max', editions)).toBe('qwen/qwen3.7-max');
    expect(matchAllowedModelId('qwen3.7-max-high', editions)).toBe('qwen/qwen3.7-max');
    expect(matchAllowedModelId('qwen3.7-high', editions)).toBe('qwen3.7');
  });

  it('prefers an exactly listed spelling among spellings of one model', () => {
    const both = new Set(['claude-opus-5-5', 'anthropic/claude-opus-5.5']);
    expect(matchAllowedModelId('claude-opus-5.5', both)).toBe('claude-opus-5-5');
    expect(matchAllowedModelId('claude-opus-5-5', both)).toBe('claude-opus-5-5');
  });

  it('keeps exact configured ids such as OpenRouter Auto Router distinct from bare auto', () => {
    expect(sameModelKey('openrouter/auto')).toBe('openrouter/auto');
    expect(sameModelKey('auto')).toBe('auto');
    expect(matchAllowedModelId('openrouter/auto', new Set(['auto']))).toBeUndefined();
    expect(matchAllowedModelId('openrouter/auto', new Set(['openrouter/auto']))).toBe('openrouter/auto');
    expect(matchAllowedModelId('openrouter/anthropic/claude-sonnet-4', new Set(['claude-sonnet-4']))).toBe('claude-sonnet-4');
  });

  it('keeps suffixed spellings of exact configured ids on the configured model', () => {
    const both = new Set(['auto', 'openrouter/auto']);
    expect(modelCandidates('openrouter/auto:online')).toEqual({ aliases: ['openrouter/auto'], primary: ['openrouter/auto'], secondary: [] });
    expect(modelCandidates('openrouter/auto-high')).toEqual({ aliases: ['openrouter/auto'], primary: ['openrouter/auto'], secondary: [] });
    expect(modelCandidates('openrouter/auto-fast')).toEqual({ aliases: ['openrouter/auto'], primary: ['openrouter/auto'], secondary: [] });
    expect(modelCandidates('xd/auto-high')).toEqual({ aliases: ['xd/auto'], primary: ['xd/auto'], secondary: [] });
    expect(sameModelKey('openrouter/auto:online')).toBe('openrouter/auto');
    expect(sameModelKey('openrouter/auto-high')).toBe('openrouter/auto');
    expect(matchAllowedModelId('openrouter/auto:online', new Set(['auto']))).toBeUndefined();
    expect(matchAllowedModelId('openrouter/auto-high', new Set(['auto']))).toBeUndefined();
    expect(matchAllowedModelId('openrouter/auto:online', both)).toBe('openrouter/auto');
    expect(matchAllowedModelId('openrouter/auto-high', both)).toBe('openrouter/auto');
    expect(matchAllowedModelId('openrouter/auto-fast', both)).toBe('openrouter/auto');
    expect(matchAllowedModelId('xd/auto-high', new Set(['auto', 'xd/auto']))).toBe('xd/auto');
    expect(matchAllowedModelId('openrouter/auto:online', new Set(['openrouter/auto:online']))).toBe('openrouter/auto:online');
  });
});

describe('catalogModelIdentity', () => {
  it('keeps exact configured ids out of vendor-prefix stripping', () => {
    const identity = catalogModelIdentity();
    expect(identity.candidates('openrouter/auto')).toEqual({ aliases: ['openrouter/auto'], primary: ['openrouter/auto'], secondary: [] });
    expect(identity.candidates('openrouter/auto:online')).toEqual({ aliases: ['openrouter/auto'], primary: ['openrouter/auto'], secondary: [] });
    expect(identity.matchAllowed('openrouter/auto', new Set(['auto']))).toBeUndefined();
    expect(identity.matchAllowed('openrouter/auto', new Set(['auto', 'openrouter/auto']))).toBe('openrouter/auto');
    expect(identity.matchAllowed('openrouter/auto:online', new Set(['auto', 'openrouter/auto']))).toBe('openrouter/auto');
    expect(identity.matchAllowed('openrouter/auto-high', new Set(['auto', 'openrouter/auto']))).toBe('openrouter/auto');
    expect(identity.matchAllowed('xd/auto-high', new Set(['auto', 'xd/auto']))).toBe('xd/auto');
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
