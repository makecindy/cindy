import { describe, expect, it } from 'vitest';

import {
  classifyVisionCapability,
  isKnownNoVisionModel,
  normalizeVisionModelId,
} from '../visionCapability.js';

describe('normalizeVisionModelId', () => {
  it('strips [1m] suffix', () => {
    expect(normalizeVisionModelId('deepseek/deepseek-v4-flash[1m]')).toBe(
      'deepseek/deepseek-v4-flash',
    );
  });

  it('strips codex/ prefix', () => {
    expect(normalizeVisionModelId('codex/gpt-5.5')).toBe('gpt-5.5');
    expect(normalizeVisionModelId('openai-codex/gpt-6.1-sol')).toBe('gpt-6.1-sol');
  });
});

describe('classifyVisionCapability', () => {
  it.each([
    'deepseek-flash',
    'deepseek/deepseek-flash',
    'deepseek-v4-flash',
    'deepseek/deepseek-v4-flash',
    'deepseek/deepseek-v4-flash[1m]',
    'openai-codex/DeepSeek/DeepSeek-V4-Flash[1m]',
    'deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash',
    'codex/DeepSeek-V4.1-Flash[1m]',
    'deepseek-v4.1-flash-1214',
    'deepseek-v4-1-flash-261214',
    'openai-codex/DeepSeek-V4-1-Flash-261214[1m]',
    'deepseek-v4-1-flash-economy-261214',
    'deepseek-v4.1-flash-1017',
    'deepseek/deepseek-v4.1-flash-1017',
    'deepseek/deepseek-v4-1-flash-261214',
    'deepseek-v4.1-flash:batch',
    'deepseek-v4.1-flash:1017',
    'deepseek-v4.1-flash-fast',
    'deepseek-v4.1-flash-ultra-fast',
    'deepseek-v4.1-flash-free',
    'DeepSeek-V4.1-Flash-Ultra-Fast[1m]',
    'deepseek/DeepSeek-V4-1-Flash-Economy-261214:batch',
    'deepseek-ai/deepseek-v4.1-flash',
    'deepseek-ai/DeepSeek-V4.1-Flash',
    'deepseek-ai/deepseek-v4-flash',
    'deepseek-ai/deepseek-v4-1-flash-261214',
    'deepseek-ai/DeepSeek-V4-1-Flash-Economy-261214:batch',
    'codex/deepseek-ai/DeepSeek-V4.1-Flash[1m]',
  ])('recognizes image input for %s', (id) => {
    expect(classifyVisionCapability(id)).toBe('vision');
  });

  it('keeps deepseek-ai/ text-only variants out of the Flash aliases', () => {
    expect(classifyVisionCapability('deepseek-ai/deepseek-v4-pro')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-ai/deepseek-v4.1-flash-text')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-ai/deepseek-v4-flash-260425')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-ai/deepseek-v4-1-flash-270101')).toBe('no-vision');
  });

  it('keeps other DeepSeek V4 models and text-only variants out of the Flash aliases', () => {
    expect(classifyVisionCapability('deepseek/deepseek-v4-pro')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek/deepseek-v4-pro[1m]')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4-pro')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek/deepseek-v4-flash-text')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek/deepseek-v4-flash-text[1m]')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4.1-flash-text')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4-1-flash-261214-text')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4-flash-260425')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4-flash-0731')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4-1-flash-270101')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek-v4.1-flash-270101')).toBe('no-vision');
  });

  it.each([
    ['gpt-oss-120b-medium', 'no-vision'],
    ['openai/gpt-oss-20b', 'no-vision'],
    ['codex/gpt-3.5-turbo[32k]', 'no-vision'],
    ['gpt-4', 'no-vision'],
    ['gpt-4-0613', 'no-vision'],
    ['gpt-4-turbo-preview', 'no-vision'],
    ['gpt-4-turbo', 'vision'],
    ['openai/gpt-4o-mini', 'vision'],
    ['gpt-4.1', 'vision'],
    ['codex/gpt-6.1-sol', 'vision'],
    ['codex/gpt-5.5:auto', 'vision'],
    ['openai-codex/gpt-5.5:auto', 'vision'],
    ['openai/gpt-4o:batch', 'vision'],
    ['openai/gpt-3.5-turbo:batch', 'no-vision'],
    ['gpt-custom-engine:auto', 'unknown'],
    ['gpt-custom-engine', 'unknown'],
  ])('infers %s as %s without reported image metadata', (id, expected) => {
    expect(classifyVisionCapability(id)).toBe(expected);
  });

  it('classifies known vision models', () => {
    expect(classifyVisionCapability('anthropic/claude-opus-4-8')).toBe('vision');
    expect(classifyVisionCapability('openai/gpt-5.5')).toBe('vision');
    expect(classifyVisionCapability('google/gemini-3.5-flash')).toBe('vision');
    expect(classifyVisionCapability('xai/grok-4.5')).toBe('vision');
  });

  it('classifies glm-5.2 as no-vision (namespace + bare + suffix)', () => {
    expect(classifyVisionCapability('z-ai/glm-5.2')).toBe('no-vision');
    expect(classifyVisionCapability('glm-5.2')).toBe('no-vision');
    expect(classifyVisionCapability('glm-5.2[1m]')).toBe('no-vision');
  });

  it('lets an explicit vision marker override the family-level no-vision verdict', () => {
    expect(classifyVisionCapability('deepseek/deepseek-vl2')).toBe('vision');
    expect(classifyVisionCapability('deepseek/deepseek-v4-flash-vision-exp')).toBe('vision');
    expect(classifyVisionCapability('deepseek-v4-flash-vision-exp')).toBe('vision');
    expect(classifyVisionCapability('z-ai/glm-5.2-vision')).toBe('vision');
    expect(classifyVisionCapability('deepseek/deepseek-v4-pro')).toBe('no-vision');
    expect(classifyVisionCapability('z-ai/glm-5.2')).toBe('no-vision');
    expect(classifyVisionCapability('deepseek/deepseek-vl2[1m]')).toBe('vision');
  });

  it('does not treat vision / vl inside a longer word as a marker', () => {
    expect(classifyVisionCapability('deepseek/deepseek-vllm-runtime')).toBe('no-vision');
    expect(classifyVisionCapability('foo/invision-model')).toBe('unknown');
    expect(classifyVisionCapability('foo/bar-vlad')).toBe('unknown');
  });

  it('classifies unknown models as unknown', () => {
    expect(classifyVisionCapability('foo/bar-model')).toBe('unknown');
    expect(classifyVisionCapability('qwen/qwen3.7-max')).toBe('unknown');
  });

  it('isKnownNoVisionModel helper', () => {
    expect(isKnownNoVisionModel('deepseek/deepseek-v4-flash')).toBe(false);
    expect(isKnownNoVisionModel('deepseek/deepseek-v4-pro')).toBe(true);
    expect(isKnownNoVisionModel('anthropic/claude-opus-4-8')).toBe(false);
  });
});
