import { describe, expect, it } from 'vitest';

import { isProviderRateLimitError, isQuotaExhaustedErrorMessage } from '@/utils/quotaError';

describe('isProviderRateLimitError', () => {
  it.each([
    'HTTP 429: {"type":"rate_limit_error"}',
    'OpenAI API error (429): {"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}',
    'API Error: Request rejected (429) · {"error":{"type":"rate_limit_error"}}',
    '{"error":{"type":"rate_limit_exceeded"}}',
    JSON.stringify({ code: 429, error: { type: 'rate_limit_error' } }),
    JSON.stringify({ error: { code: '429', type: 'rate_limit_error' } }),
    JSON.stringify({ code: 10240, error: { code: 'rate_limit_exceeded' } }),
  ])('recognizes a structured throttle response: %s', message => {
    expect(isProviderRateLimitError(message)).toBe(true);
  });

  it.each([
    '402: {"error":{"type":"rate_limit_error"}}',
    '429: {"error":{"code":"insufficient_quota","type":"rate_limit_error"}}',
    '429: {"error":{"code":"credit_balance_exhausted","type":"rate_limit_error"}}',
    '{"status":403,"error":{"type":"rate_limit_error"}}',
    JSON.stringify({ code: 402, error: { code: 'rate_limit_exceeded' } }),
    JSON.stringify({ error: { code: '402', type: 'rate_limit_error' } }),
    JSON.stringify({ code: 429, error: { code: 503, type: 'rate_limit_error' } }),
    JSON.stringify({ code: '403', type: 'rate_limit_exceeded' }),
    '429: {"error":{"message":"rate_limit_error","code":"insufficient_quota"}}',
    '429: {"error":{"code":"rate_limit_exceeded"',
    'Unrelated text {"type":"rate_limit_error"}',
  ])('leaves billing errors and unrelated or incomplete data alone: %s', message => {
    expect(isProviderRateLimitError(message)).toBe(false);
  });
});

describe('isQuotaExhaustedErrorMessage', () => {
  it('认得上游明确的余额 / 配额措辞', () => {
    expect(isQuotaExhaustedErrorMessage('insufficient_quota')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('Your credit balance is insufficient balance')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('quota exceeded for this key')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('账户余额不足，请充值')).toBe(true);
  });

  it('结构化信息丢了以后仍认带上下文的 402 状态码', () => {
    expect(isQuotaExhaustedErrorMessage('HTTP 402 Payment Required')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('request failed with status 402')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('upstream error (402)')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('code: 402')).toBe(true);
    expect(isQuotaExhaustedErrorMessage('402 Payment Required')).toBe(true);
  });

  it('不误伤网络类 / 过载类 / 鉴权类错误', () => {
    expect(isQuotaExhaustedErrorMessage('fetch failed: ECONNREFUSED')).toBe(false);
    expect(isQuotaExhaustedErrorMessage('Selected model is at capacity.')).toBe(false);
    expect(isQuotaExhaustedErrorMessage('401 Unauthorized')).toBe(false);
    expect(isQuotaExhaustedErrorMessage('used 4021 tokens')).toBe(false);
  });

  it('正文里恰好出现的独立 402 不算状态码 —— 必须带 http/status/code 等上下文', () => {
    expect(isQuotaExhaustedErrorMessage('processed 402 rows before failing')).toBe(false);
    expect(isQuotaExhaustedErrorMessage('账单金额 402 元,写入失败')).toBe(false);
    expect(isQuotaExhaustedErrorMessage('line 402: unexpected token')).toBe(false);
  });
});
