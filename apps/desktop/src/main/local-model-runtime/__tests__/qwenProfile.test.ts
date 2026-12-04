import { describe, expect, it } from 'vitest';

import {
  applyQwen38NativeOverlay,
  applyQwen4NativeOverlay,
  shouldApplyQwen38Overlay,
  shouldApplyQwen4Overlay,
} from '../qwenProfile.js';

describe('qwenProfile', () => {
  it('only matches Cindy-verified Qwen3.8 tags', () => {
    expect(shouldApplyQwen38Overlay('qwen3.8:27b-mxfp8')).toBe(true);
    expect(shouldApplyQwen38Overlay('qwen3.8:27b-mlx')).toBe(true);
    expect(shouldApplyQwen38Overlay('qwen3.8:latest')).toBe(false);
    expect(shouldApplyQwen38Overlay('llama3.2')).toBe(false);
  });

  it('exposes a single thinking level and clamps maxTokens', () => {
    const overlay = applyQwen38NativeOverlay({
      id: 'qwen3.8:27b-mlx',
      contextWindow: 32_768,
    });
    expect(overlay.reasoning).toBe(true);
    expect(overlay.thinkingLevelMap).toMatchObject({
      off: 'off',
      low: null,
      medium: null,
      xhigh: 'xhigh',
    });
    expect(overlay.maxTokens).toBe(16_000);
    expect(applyQwen38NativeOverlay({ id: 'qwen3.8:27b-mlx', contextWindow: 2048 }).maxTokens).toBe(
      2047,
    );
    expect(overlay.samplingParams).toMatchObject({ temperature: 1, top_p: 0.95 });
    expect(overlay.compat).toMatchObject({ thinkingFormat: 'qwen-chat-template' });
  });

  // 测试价值
  // - 生产入口与可观察结果：shouldApplyQwen4Overlay / applyQwen4NativeOverlay 决定 Pi 走托管 Ollama 调用 Qwen4-35B-A3B 时的多模态输入、思考档位映射与采样参数。
  // - Bug／规则依据：Qwen4 官方支持 off/low/high/xhigh 四档 reasoning_effort、原生图文输入及 1M 上下文，不能套用 Qwen3.8 单档 xhigh 与 qwen-chat-template 覆盖。
  // - 现有覆盖缺口：原测试仅覆盖 Qwen3.8 27B。
  // - 最小失败输入：qwen4:35b-a3b-nvfp4 与无 tag 的 qwen4 走 applyQwen4NativeOverlay。
  // - tier：unit（纯函数）。
  it('applies Qwen4 multimodal and 4-level reasoning_effort overlay for curated Qwen4 tags', () => {
    expect(shouldApplyQwen4Overlay('qwen4:35b-a3b-nvfp4')).toBe(true);
    expect(shouldApplyQwen4Overlay('qwen4:35b-a3b-q4_K_M')).toBe(true);
    expect(shouldApplyQwen4Overlay('qwen4')).toBe(true);
    expect(shouldApplyQwen4Overlay('qwen3.8:27b-mlx')).toBe(false);
    const overlay = applyQwen4NativeOverlay({
      id: 'qwen4:35b-a3b-nvfp4',
      contextWindow: 1_048_576,
    });
    expect(overlay.input).toEqual(['text', 'image']);
    expect(overlay.reasoning).toBe(true);
    expect(overlay.thinkingLevelMap).toEqual({
      off: 'off',
      minimal: 'low',
      low: 'low',
      medium: 'high',
      high: 'high',
      xhigh: 'xhigh',
      max: 'xhigh',
    });
    expect(overlay.maxTokens).toBe(32_768);
    expect(overlay.compat).toMatchObject({
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
    });
    expect(overlay.samplingParams).toMatchObject({
      temperature: 1,
      top_p: 0.95,
      top_k: 20,
      min_p: 0,
      presence_penalty: 0,
    });
  });
});
