import { describe, expect, it } from 'vitest';
import { resolveModelImageInputSupport } from '../modelImageInputSupport.js';

describe('resolveModelImageInputSupport', () => {
  it('prefers an explicit declaration over every other layer', () => {
    expect(resolveModelImageInputSupport({
      id: 'deepseek/deepseek-v4-pro',
      supportsImageInput: true,
    })).toBe(true);
    expect(resolveModelImageInputSupport({
      id: 'gpt-5.5',
      supportsImageInput: false,
    })).toBe(false);
  });

  it('reads declared modalities before model family knowledge', () => {
    expect(resolveModelImageInputSupport({
      id: 'mystery-model',
      modalities: { input: ['text', 'image'], output: ['text'] },
    })).toBe(true);
    expect(resolveModelImageInputSupport({
      id: 'gpt-5.5',
      modalities: { input: ['text'], output: ['text'] },
    })).toBe(false);
  });

  it.each([
    ['deepseek/deepseek-v4-pro', false],
    ['deepseek-v4-flash', true],
    ['deepseek/deepseek-v4-flash', true],
    ['glm-5.2', false],
    ['gpt-5.5', true],
    ['chatgpt/gpt-5.6-sol', true],
    ['claude-opus-5-5', true],
    ['xai/grok-4.6', true],
    ['qwen3-vl-plus', true],
    ['deepseek-v4.1-flash', true],
  ])('fills %s from model family knowledge', (id, expected) => {
    expect(resolveModelImageInputSupport({ id })).toBe(expected);
  });

  it('leaves unknown families undecided', () => {
    expect(resolveModelImageInputSupport({ id: 'acme-private-model' })).toBeUndefined();
    expect(resolveModelImageInputSupport(undefined)).toBeUndefined();
  });

  it('classifies by the canonical id when a wire alias is passed', () => {
    expect(resolveModelImageInputSupport(
      { id: 'private-alias' },
      'deepseek/deepseek-v4-pro',
    )).toBe(false);
  });
});
