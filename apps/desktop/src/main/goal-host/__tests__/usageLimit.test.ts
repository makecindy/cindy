import { describe, expect, it } from 'vitest';

import {
  MAX_CONSECUTIVE_OVERLOAD_TURNS,
  OVERLOAD_RESUME_DELAY_MS,
  classifyTurnOverload,
  classifyTurnUsageLimit,
  readStructuredUsageResetAt,
  readTurnUsageResetAt,
} from '../usageLimit';

describe('classifyTurnUsageLimit', () => {
  it('matches Claude structured sdkError rate_limit', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'rate_limit', message: 'Too many requests' })).toBe(true);
  });

  it('does NOT match Claude billing_error (out of credit, no reset → stays blocked)', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'billing_error', message: 'credit balance too low' })).toBe(false);
  });

  it('matches Codex rate-limit via message text (no structured tag)', () => {
    expect(classifyTurnUsageLimit({ message: 'rate limit reached, retry later' })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'usage limit exceeded' })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'quota exhausted' })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'HTTP 429: Too Many Requests' })).toBe(true);
  });

  it('matches a preserved non-secret rate-limit status after message redaction', () => {
    expect(classifyTurnUsageLimit({ message: 'Authorization: [REDACTED]', errorStatus: 429 })).toBe(true);
    expect(classifyTurnUsageLimit({ message: 'Authorization: [REDACTED]', errorStatus: 529 })).toBe(true);
  });

  it('matches a preserved quota marker after message redaction', () => {
    expect(classifyTurnUsageLimit({ message: 'Authorization: [REDACTED]', usageLimit: true })).toBe(true);
  });

  it('does NOT match ordinary errors', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'server_error', message: 'boom' })).toBe(false);
    expect(classifyTurnUsageLimit({ message: 'tool failed: file not found' })).toBe(false);
  });

  it('handles non-object / empty input', () => {
    expect(classifyTurnUsageLimit(null)).toBe(false);
    expect(classifyTurnUsageLimit(undefined)).toBe(false);
    expect(classifyTurnUsageLimit('rate limit')).toBe(false);
    expect(classifyTurnUsageLimit({})).toBe(false);
  });
});

describe('classifyTurnOverload', () => {
  it('matches the Codex capacity rejection Codex itself never retries', () => {
    expect(
      classifyTurnOverload({ message: 'Selected model is at capacity. Please try a different model.' }),
    ).toBe(true);
  });

  it('matches Anthropic 529 by status and by error code', () => {
    expect(classifyTurnOverload({ message: 'Authorization: [REDACTED]', errorStatus: 529 })).toBe(true);
    expect(classifyTurnOverload({ message: 'overloaded_error: Overloaded' })).toBe(true);
  });

  it('matches the upstream wording that only says the engine is overloaded', () => {
    expect(
      classifyTurnOverload({
        message: 'rate limit exceeded: The engine is currently overloaded, please try again later',
      }),
    ).toBe(true);
    expect(classifyTurnOverload({ message: 'The engine is currently overloaded' })).toBe(true);
    expect(classifyTurnOverload({ message: 'Currently overloaded, retry shortly' })).toBe(true);
  });

  it('does NOT match a real account rate limit (different recovery timing)', () => {
    expect(classifyTurnOverload({ sdkError: 'rate_limit', message: 'rate limit reached' })).toBe(false);
    expect(classifyTurnOverload({ message: 'HTTP 429: Too Many Requests', errorStatus: 429 })).toBe(false);
  });

  it('does NOT match implementation copy that merely contains "capacity"', () => {
    expect(classifyTurnOverload({ message: 'buffer capacity dropping → replayLossy' })).toBe(false);
    expect(classifyTurnOverload({ message: 'increase the cache capacity to 256' })).toBe(false);
  });

  it('does NOT match ordinary errors', () => {
    expect(classifyTurnOverload({ sdkError: 'server_error', message: 'boom' })).toBe(false);
    expect(classifyTurnOverload({ message: 'tool failed: file not found' })).toBe(false);
  });

  it('handles non-object / empty input', () => {
    expect(classifyTurnOverload(null)).toBe(false);
    expect(classifyTurnOverload(undefined)).toBe(false);
    expect(classifyTurnOverload('at capacity')).toBe(false);
    expect(classifyTurnOverload({})).toBe(false);
  });

  it('结构化 codexErrorInfo 命中时不依赖文案措辞', () => {
    expect(
      classifyTurnOverload({
        message: 'The upstream declined this request.',
        codexErrorInfo: 'serverOverloaded',
      }),
    ).toBe(true);
    expect(classifyTurnOverload({ codexErrorInfo: 'serverOverloaded' })).toBe(true);
  });

  it('结构化 reason=upstream-overload 命中时不依赖文案，大写展示态 reason 不触发重试判定', () => {
    expect(
      classifyTurnOverload({
        message: 'The upstream declined this request.',
        reason: 'upstream-overload',
      }),
    ).toBe(true);
    expect(
      classifyTurnOverload({
        message: 'stream disconnected before completion',
        reason: 'UPSTREAM_OVERLOADED',
      }),
    ).toBe(false);
  });

  it('非过载的结构化 tag 不误判成过载', () => {
    expect(classifyTurnOverload({ message: 'boom', codexErrorInfo: 'usageLimitExceeded' })).toBe(false);
    expect(classifyTurnOverload({ message: 'boom', codexErrorInfo: 'contextWindowExceeded' })).toBe(false);
    expect(
      classifyTurnOverload({ message: 'stream gone', codexErrorInfo: 'responseStreamDisconnected' }),
    ).toBe(false);
  });

  it('529 命中两条判定，靠调用方优先判过载来消歧', () => {
    const data = { message: 'Authorization: [REDACTED]', errorStatus: 529 };
    expect(classifyTurnOverload(data)).toBe(true);
    expect(classifyTurnUsageLimit(data)).toBe(true);
  });

  it('过载续跑窗口保持在分钟级', () => {
    expect(OVERLOAD_RESUME_DELAY_MS).toBe(60_000);
  });

  it('连续过载上限保持在小数值', () => {
    expect(MAX_CONSECUTIVE_OVERLOAD_TURNS).toBe(3);
  });
});

describe('classifyTurnUsageLimit (billing depletion)', () => {
  it('never treats billing depletion as a periodic limit, even with quota wording', () => {
    expect(classifyTurnUsageLimit({ sdkError: 'billing_error', message: 'quota exceeded' })).toBe(false);
    expect(classifyTurnUsageLimit({ errorStatus: 429, message: 'insufficient_quota: quota exceeded' })).toBe(false);
    expect(classifyTurnUsageLimit({ message: 'Credit balance too low; usage limit reached' })).toBe(false);
  });
});

describe('classifyTurnUsageLimit (Codex structured tag)', () => {
  it('matches codexErrorInfo usageLimitExceeded even without limit wording', () => {
    expect(classifyTurnUsageLimit({ codexErrorInfo: 'usageLimitExceeded', message: 'Upgrade to Pro' })).toBe(true);
  });

  it('matches ACP plugin structured usage-limit and overload reasons', () => {
    expect(classifyTurnUsageLimit({ reason: 'acp-usage-limit', message: 'upstream text' })).toBe(true);
    expect(
      classifyTurnUsageLimit({
        message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
      }),
    ).toBe(true);
    expect(classifyTurnOverload({ reason: 'acp-overloaded', message: 'upstream text' })).toBe(true);
    expect(classifyTurnOverload({ reason: 'acp-usage-limit', message: 'upstream text' })).toBe(false);
    expect(classifyTurnUsageLimit({ reason: 'acp-policy-refusal', message: 'Policy refused: quota exceeded and rate limit reached' })).toBe(false);
    expect(classifyTurnOverload({ reason: 'acp-policy-refusal', message: 'Policy refused: currently overloaded_error at capacity' })).toBe(false);
    expect(readTurnUsageResetAt({ reason: 'acp-policy-refusal', message: 'Policy refused: usage limit reached. Try again in ~12 min.' })).toBeNull();
  });

  it('excludes acp-action-required even when plugin prose mentions overload, quota, or reset timing', () => {
    const now = Date.parse('2026-01-24T10:00:00.000Z');
    const failure = {
      reason: 'acp-action-required',
      errorStatus: 529,
      message: 'HTTP 529 overloaded_error. Usage limit reached, quota exceeded, credit balance too low. Try again in ~12 min.',
    };
    expect(classifyTurnUsageLimit(failure)).toBe(false);
    expect(classifyTurnOverload(failure)).toBe(false);
    expect(readTurnUsageResetAt(failure, now)).toBeNull();
  });
});

describe('readTurnUsageResetAt', () => {
  it('falls back to the reset time written in the error text', () => {
    const now = Date.parse('2026-01-24T10:00:00.000Z');
    expect(
      readTurnUsageResetAt(
        { message: 'You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.' },
        now,
      ),
    ).toBe(now + 12 * 60_000);
  });

  it('reads the reset time carried by the error', () => {
    expect(readTurnUsageResetAt({ sdkError: 'rate_limit', usageResetAt: 1_791_202_800_000 })).toBe(1_791_202_800_000);
  });

  it('returns null when absent or malformed', () => {
    expect(readTurnUsageResetAt({ sdkError: 'rate_limit' })).toBeNull();
    expect(readTurnUsageResetAt({ usageResetAt: '1791202800000' })).toBeNull();
    expect(readTurnUsageResetAt({ usageResetAt: 0 })).toBeNull();
    expect(readTurnUsageResetAt(null)).toBeNull();
  });
});

describe('readStructuredUsageResetAt', () => {
  it('only reads the structured field, never the error text', () => {
    expect(readStructuredUsageResetAt({ usageResetAt: 1_791_202_800_000 })).toBe(1_791_202_800_000);
    expect(readStructuredUsageResetAt({ errorStatus: 429, message: 'Try again in ~2 min.' })).toBeNull();
  });
});
