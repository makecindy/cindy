import { describe, expect, it } from 'vitest';

import { isQuotaExhaustedErrorMessage, providerLimitFromMessage } from '@/utils/quotaError';

describe('providerLimitFromMessage', () => {
  const bridgeError = (message: string) => 'API Error: 429 ' + JSON.stringify({
    type: 'error',
    error: { type: 'rate_limit_error', message },
  });

  it.each([
    { error: { code: 'credit_balance_exhausted' } },
    { error: { type: 'insufficient_quota' } },
    { code: 'organization_spend_limit_exceeded', error: { message: 'Credit unavailable' } },
  ])('preserves a structured billing signal inside a Responses bridge error: %j', upstream => {
    expect(providerLimitFromMessage(bridgeError(JSON.stringify(upstream)))).toBe('QUOTA_EXCEEDED');
  });

  const codexError = (message: string) => JSON.stringify({
    error: { code: 'upstream_error', type: 'rate_limit_error', message },
  });

  it.each([
    { error: { type: 'insufficient_balance_error' } },
    { code: 'credit_balance_exhausted' },
  ])('keeps the upstream account limit in a Codex bridge response: %j', upstream => {
    expect(providerLimitFromMessage(codexError(JSON.stringify(upstream)))).toBe('QUOTA_EXCEEDED');
  });

  it.each(['ExceededBudget', 'budget_exceeded'])('preserves the structured gateway receipt %s in both bridge formats', error => {
    const receipt = JSON.stringify({ error, spend: 12, budget: 10 });
    expect(providerLimitFromMessage(codexError(receipt))).toBe('QUOTA_EXCEEDED');
    expect(providerLimitFromMessage(bridgeError(receipt))).toBe('QUOTA_EXCEEDED');
  });

  it.each([
    codexError(JSON.stringify({ error: 'Too Many Requests', spend: 12, budget: 10 })),
    codexError(JSON.stringify({ error: 'unrelated ExceededBudget message' })),
    bridgeError(JSON.stringify({ message: 'ExceededBudget' })),
    bridgeError(JSON.stringify({ code: 'rate_limit_exceeded', error: 'budget_exceeded' })),
    codexError(JSON.stringify({ error: { code: 'rate_limit_exceeded' } })),
    codexError('budget_exceeded'),
    codexError('{"error":{"code":"budget_exceeded"'),
    codexError(codexError(JSON.stringify({ code: 'budget_exceeded' }))),
    JSON.stringify({ error: { code: 'other', type: 'rate_limit_error', message: JSON.stringify({ code: 'budget_exceeded' }) } }),
    bridgeError(JSON.stringify({ error: { code: 'rate_limit_exceeded', type: 'insufficient_quota' } })),
    bridgeError(JSON.stringify({ metadata: { code: 'budget_exceeded' } })),
    bridgeError('Request quota exceeded for this minute'),
    bridgeError('{"error":{"code":"insufficient_quota"'),
    JSON.stringify({ error: { type: 'rate_limit_error', message: JSON.stringify({ code: 'budget_exceeded' }) } }),
  ])('does not use incidental message text as a billing code: %s', message => {
    expect(providerLimitFromMessage(message)).toBe('RATE_LIMITED');
  });

  it.each(['insufficient_quota', 'budget_exceeded', 'credit_balance_exhausted', 'project_spend_limit_exceeded'])(
    'keeps the explicit billing code %s ahead of a throttle type at either level', code => {
      const throttle = { type: 'rate_limit_error' };
      expect(providerLimitFromMessage(JSON.stringify({ code, error: throttle }))).toBe('QUOTA_EXCEEDED');
      expect(providerLimitFromMessage('HTTP 429: ' + JSON.stringify({ error: { code, ...throttle } }))).toBe('QUOTA_EXCEEDED');
    },
  );

  it.each([
    'HTTP 429: {"type":"rate_limit_error"}',
    'OpenAI API error (429): {"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}',
    'API Error: Request rejected (429) · {"error":{"type":"rate_limit_error"}}',
    '{"error":{"type":"rate_limit_exceeded"}}',
    JSON.stringify({ code: 429, error: { type: 'rate_limit_error' } }),
    JSON.stringify({ code: 'vendor_warning', error: { type: 'rate_limit_error' } }),
    JSON.stringify({ code: 'budget_exceeded', error: { code: 'rate_limit_exceeded', type: 'insufficient_quota' } }),
    JSON.stringify({ error: { code: '429', type: 'rate_limit_error' } }),
    JSON.stringify({ code: 10240, error: { code: 'rate_limit_exceeded' } }),
    '429: {"error":{"code":"rate_limit_exceeded"}} (rate-limit-retry 1/2) (HTTP 429)',
  ])('recognizes a structured throttle response: %s', message => {
    expect(providerLimitFromMessage(message)).toBe('RATE_LIMITED');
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
    JSON.stringify({ status: 503, error: { code: 'rate_limit_exceeded' } }),
    JSON.stringify({ error: { code: 'rate_limit_exceeded', status: 403 } }),
    '429: {"error":{"message":"rate_limit_error","code":"insufficient_quota"}}',
    '429: {"error":{"code":"rate_limit_exceeded"',
    'Unrelated text {"type":"rate_limit_error"}',
  ])('leaves billing errors and unrelated or incomplete data alone: %s', message => {
    expect(providerLimitFromMessage(message)).not.toBe('RATE_LIMITED');
  });
});

describe('isQuotaExhaustedErrorMessage', () => {
  const rateLimit = '{"error":{"type":"insufficient_quota","code":"rate_limit_exceeded"}}';

  it.each([
    rateLimit,
    `OpenAI API error (429): ${rateLimit}`,
    `429: ${rateLimit} (rate-limit-retry 1/2) (HTTP 429)`,
    `${rateLimit} (HTTP 429) (rate-limit-retry 1/2)`,
    'HTTP 429: {"code":"rate_limit_exceeded","message":"budget_exceeded"}',
  ])('respects a structured rate-limit code in %s', message => {
    expect(isQuotaExhaustedErrorMessage(message)).toBe(false);
  });

  it.each([
    `HTTP 402: ${rateLimit}`,
    `${rateLimit} (HTTP 402)`,
    `OpenAI API error (400): ${rateLimit}`,
    'HTTP 429: {"error":{"code":"insufficient_quota","message":"rate_limit_exceeded"}}',
    'HTTP 429: {"error":{"type":"insufficient_quota","metadata":{"code":"rate_limit_exceeded"}}}',
    'HTTP 429: {"error":{"type":"insufficient_quota","metadata":{"code":"rate_limit_exceeded"}}',
    '429 Too Many Requests: insufficient_quota',
  ])('keeps payment and quota evidence in %s', message => {
    expect(isQuotaExhaustedErrorMessage(message)).toBe(true);
  });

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
