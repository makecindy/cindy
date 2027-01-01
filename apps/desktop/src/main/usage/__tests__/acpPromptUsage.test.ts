import type { AgentEvent } from '@cindy/maker-core';
import { describe, expect, it } from 'vitest';
import { acpCompanyTokens, parseAcpTurnUsage } from '../acpPromptUsage';

const usage = { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreationTokens: 40 };
const half = { inputTokens: 5, outputTokens: 10, cacheReadTokens: 15, cacheCreationTokens: 20 };

function promptEnd(data: Record<string, unknown> = {}, event: Partial<AgentEvent> = {}): AgentEvent {
  return { type: 'done', data: { type: 'acp/prompt_end', usageModel: ' gemini ', usage, ...data }, ...event };
}

describe('ACP turn usage parsing', () => {
  it.each(['done', 'error'] as const)('reads a foreground %s receipt with the provider-reported model', type => {
    const parsed = parseAcpTurnUsage(promptEnd({ isTerminal: true }, { type }));
    expect(parsed?.isPromptEnd).toBe(true);
    expect(acpCompanyTokens(parsed!.usageDeltas)).toEqual([
      { model: 'gemini', input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
    ]);
  });

  it('preserves multiple models when each counter reconciles to the turn total', () => {
    const parts = [{ usageModel: 'gemini', usage: half }, { usageModel: 'other', usage: half }];
    const parsed = parseAcpTurnUsage(promptEnd({ usageParts: parts }));
    expect(acpCompanyTokens(parsed!.usageDeltas)).toEqual([
      { model: 'gemini', input: 5, output: 10, cacheRead: 15, cacheWrite: 20 },
      { model: 'other', input: 5, output: 10, cacheRead: 15, cacheWrite: 20 },
    ]);
  });

  it('falls back to an unpriced unknown model when the splits do not reconcile', () => {
    const usageParts = [{ usageModel: 'other', usage: half }];
    const unpriced = parseAcpTurnUsage(promptEnd({ usageParts }));
    expect(unpriced?.usageDeltas).toEqual([expect.objectContaining({ model: 'unknown', cacheCreateTokensDelta: 40 })]);
    expect(acpCompanyTokens(unpriced!.usageDeltas)).toEqual([]);
    const priced = parseAcpTurnUsage(promptEnd({ usageParts, usagePrice: {} }));
    expect(acpCompanyTokens(priced!.usageDeltas)).toEqual([
      { model: 'gemini', input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
    ]);
  });

  it.each([undefined, 'unknown', '   '])('filters unknown company models (%s)', usageModel => {
    const parsed = parseAcpTurnUsage(promptEnd({ usageModel }));
    expect(parsed?.total.model).toBe('unknown');
    expect(acpCompanyTokens(parsed!.usageDeltas)).toEqual([]);
  });

  it.each([-1, Infinity, NaN, '4', undefined])('rejects a malformed counter (%s)', cacheCreationTokens => {
    expect(parseAcpTurnUsage(promptEnd({ usage: { ...usage, cacheCreationTokens } }))).toBeUndefined();
  });

  it('ignores runtime recovery, background completions and non-terminal errors', () => {
    expect(parseAcpTurnUsage(promptEnd({}, { runtimeRecovery: true }))).toBeUndefined();
    expect(parseAcpTurnUsage(promptEnd({}, { turnScope: 'background' }))).toBeUndefined();
    expect(parseAcpTurnUsage(promptEnd({ isTerminal: false }, { type: 'error' }))).toBeUndefined();
  });

  it('distinguishes compaction accounting from a company-eligible prompt end', () => {
    const parsed = parseAcpTurnUsage(promptEnd({ type: 'acp/compact_usage' }, { type: 'account_usage' }));
    expect(parsed).toMatchObject({ isPromptEnd: false, total: { model: 'gemini', cacheCreateTokensDelta: 40 } });
  });
});
