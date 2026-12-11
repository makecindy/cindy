import { describe, expect, it } from 'vitest';

import { deriveFollowUpUsage, suggestFollowUpRoute, type FollowUpRouteInput } from '../followUpRoute.js';

const OPUS = { harness: 'claude', model: 'claude-opus-5-5', providerId: 'anthropic' } as const;
const SOL = { harness: 'codex', model: 'gpt-6.1-sol', providerId: 'openai' } as const;
const GEMINI = { harness: 'pi', model: 'gemini-3-pro', providerId: 'google' } as const;
const WINDOWS: Record<string, number> = { 'claude-opus-5-5': 1_000_000, 'gpt-6.1-sol': 272_000, 'gemini-3-pro': 1_000_000 };

function input(overrides: Partial<FollowUpRouteInput> = {}): FollowUpRouteInput {
  return {
    chain: [OPUS, SOL, GEMINI],
    current: OPUS,
    failure: { phase: 'usage-limit', error: '已达用量上限', errorReason: null },
    visitedRoutes: [],
    sameHarnessOnly: false,
    contextTokens: 40_000,
    currentContextWindow: 1_000_000,
    windowOf: (route) => WINDOWS[route.model] ?? null,
    ...overrides,
  };
}

describe('follow-up route suggestion', () => {
  it('suggests no other companion route even when the task hit a usage limit with room to spare', () => {
    expect(suggestFollowUpRoute(input())).toBeNull();
    expect(suggestFollowUpRoute(input({ chain: [OPUS] }))).toBeNull();
    expect(suggestFollowUpRoute(input({ current: SOL }))).toBeNull();
  });

  it('gives no suggestion for failures a different model cannot fix', () => {
    const errored = (error: string, errorReason: string | null) =>
      suggestFollowUpRoute(input({ failure: { phase: 'errored', error, errorReason } }));
    expect(errored('任务因重复工具调用形成循环而中断', 'tool_use_loop_detected')).toBeNull();
    expect(errored('prompt is too long', 'context-overflow')).toBeNull();
    expect(errored('', null)).toBeNull();
    const withSdk = (sdkError: string, errorStatus?: number) => suggestFollowUpRoute(input({
      failure: { phase: 'errored', error: 'API Error', errorReason: null, sdkError, errorStatus },
    }));
    expect(withSdk('invalid_request', 400)).toBeNull();
    expect(withSdk('max_output_tokens')).toBeNull();
    expect(suggestFollowUpRoute(input({
      failure: { phase: 'errored', error: 'turn failed', errorReason: null, codexErrorInfo: 'badRequest' },
    }))).toBeNull();
    expect(errored('authentication_failed: OAuth token has expired', null)).toBeNull();
  });

  it('leaves a task whose model the owner chose alone instead of jumping to the companion primary route', () => {
    const ownerChoice = { harness: 'claude', model: 'claude-fable-5-1', providerId: 'anthropic' } as const;
    expect(suggestFollowUpRoute(input({ current: ownerChoice }))).toBeNull();
    expect(suggestFollowUpRoute(input({ current: { ...OPUS, providerId: 'xd' } }))).toBeNull();
  });
});

describe('follow-up usage derivation', () => {
  const reading = (contextTokens: number, contextWindow = 1_000_000) => ({ contextTokens, contextWindow });

  it.each([
    ['新 runtime 的占位 0 不盖掉上一段关闭时的读数', reading(0), reading(220_000), 0, 220_000],
    ['占位 0 被固化进关闭缓存、库里也是 0:未知', reading(0), reading(0), 0, null],
    ['库值低报时运行时读数为准', reading(40_000), null, 220_000, 220_000],
    ['运行时读数更大时取运行时', reading(220_000), null, 40_000, 220_000],
    ['没有运行时读数:库值不能单独证明缩窗安全', null, null, 220_000, null],
    ['什么读数都没有:未知', null, null, null, null],
  ] as const)('%s', (_case, live, closed, dbContextTokens, expected) => {
    expect(deriveFollowUpUsage({ live, closed, dbContextTokens }).contextTokens).toBe(expected);
  });

  it('prefers the current runtime window and falls back to the closed one', () => {
    expect(deriveFollowUpUsage({ live: reading(0, 0), closed: reading(1, 272_000), dbContextTokens: null }).contextWindow)
      .toBe(272_000);
    expect(deriveFollowUpUsage({ live: reading(0, 1_000_000), closed: reading(1, 272_000), dbContextTokens: null })
      .contextWindow).toBe(1_000_000);
    expect(deriveFollowUpUsage({ live: null, closed: null, dbContextTokens: 5 }).contextWindow).toBeNull();
  });
});
