import { describe, expect, it } from 'vitest';
import { chatCompatibilityCapabilities } from '../chat';
import { resolveProviderCompatibilityProfile } from '../profiles';
import { mapReasoningEffort } from '../upstream/reasoning-effort';
import type { OcxProviderConfig } from '../upstream/types/provider';

const base = 'https://api-inference.modelscope.cn/v1';
const route = { harness: 'codex' as const, protocol: 'openai-chat' as const, upstreamBase: base, model: 'Qwen/Qwen3.8-27B', authMode: 'api-key' as const };

describe('ModelScope chat compatibility profile', () => {
  it('maps Codex reasoning efforts onto the levels ModelScope documents per model', () => {
    const profile = resolveProviderCompatibilityProfile(route)!;
    expect(profile).toMatchObject({ id: 'cindy-modelscope-chat', baseUrl: base, adapter: 'openai-chat' });
    const wire = (model: string, requested: string) => mapReasoningEffort({ ...profile, adapter: 'openai-chat' } as unknown as OcxProviderConfig, model, requested);
    expect(wire('Qwen/Qwen3.8-27B', 'low')).toBe('low');
    expect(wire('Qwen/Qwen3.8-27B', 'medium')).toBe('medium');
    expect(wire('Qwen/Qwen3.8-27B', 'high')).toBe('medium');
    expect(wire('Qwen/Qwen3.8-27B', 'xhigh')).toBe('xhigh');
    expect(wire('Qwen/Qwen3.8-27B', 'max')).toBe('xhigh');
    expect(wire('Qwen/Qwen3.8-27B', 'none')).toBe('none');
    expect(wire('Qwen/Qwen3.8-Flash-Next', 'xhigh')).toBe('xhigh');
    expect(wire('Qwen/Qwen4-35B-A3B', 'medium')).toBe('high');
    expect(wire('Qwen/Qwen4-35B-A3B', 'max')).toBe('xhigh');
    expect(wire('deepseek-ai/DeepSeek-V4.1-Flash-1214', 'medium')).toBe('high');
    expect(wire('deepseek-ai/DeepSeek-V4.1-Flash-1017', 'xhigh')).toBe('max');
    expect(wire('deepseek-ai/DeepSeek-V4.1-Flash-1214', 'max')).toBe('max');
  });

  it('applies the same levels to hosted vendor ids and leaves unknown models to the default clamp', () => {
    const profile = resolveProviderCompatibilityProfile(route)!;
    expect(mapReasoningEffort({ ...profile, adapter: 'openai-chat' } as unknown as OcxProviderConfig, 'Qwen/Qwen3.8-27B:DashScope', 'max')).toBe('xhigh');
    expect(mapReasoningEffort({ ...profile, adapter: 'openai-chat' } as unknown as OcxProviderConfig, 'Qwen/Qwen3.5-27B', 'high')).toBe('high');
  });

  it('enables the reasoning_effort field for the chat bridge only on the official host', () => {
    expect(chatCompatibilityCapabilities(route)).toMatchObject({ reasoningField: 'reasoning_effort' });
    expect(resolveProviderCompatibilityProfile({ ...route, upstreamBase: 'https://api-inference.modelscope.cn.evil.example/v1' })).toBeNull();
    expect(resolveProviderCompatibilityProfile({ ...route, protocol: 'openai-responses' })).toBeNull();
  });
});
