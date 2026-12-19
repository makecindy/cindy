import { describe, expect, it } from 'vitest';

import { classifyProviderError, isProviderClientAdmissionRejectedText } from '../providerErrors';

const OFFICIAL_CLIENT_REJECTION_BODY = JSON.stringify({
  error: {
    message:
      'litellm.BadRequestError: NovaException - {"error":{"message":"This account only allows Codex official clients","type":"invalid_request_error","param":null,"code":"provider_invalid_request"}}',
    type: null,
    param: null,
    code: '422',
  },
});

describe('classifyProviderError — provider client admission rejection', () => {
  it('classifies the Codex official-client rejection on 422', () => {
    const result = classifyProviderError({ status: 422, bodyText: OFFICIAL_CLIENT_REJECTION_BODY });
    expect(result.code).toBe('PROVIDER_CLIENT_ADMISSION_REJECTED');
    expect(result.retryable).toBe(false);
  });

  it('classifies the rejection on 403 and in Chinese', () => {
    expect(
      classifyProviderError({ status: 403, bodyText: 'This account only allows Codex official clients' }).code,
    ).toBe('PROVIDER_CLIENT_ADMISSION_REJECTED');
    expect(
      classifyProviderError({
        status: 422,
        bodyText: '{"error":{"message":"该账号仅允许 Codex 官方客户端使用"}}',
      }).code,
    ).toBe('PROVIDER_CLIENT_ADMISSION_REJECTED');
  });

  it('keeps unrelated responses on their existing classification', () => {
    expect(
      classifyProviderError({ status: 422, bodyText: '{"error":{"message":"invalid parameter foo"}}' }).code,
    ).toBe('UNKNOWN');
    expect(
      classifyProviderError({ status: 401, bodyText: 'This account only allows Codex official clients' }).code,
    ).toBe('AUTH_INVALID');
  });

  it('redacts credentials from the reported detail', () => {
    const result = classifyProviderError({
      status: 422,
      bodyText: 'This account only allows Codex official clients; api_key=sk-secret1234567890',
    });
    expect(result.detail).toContain('This account only allows Codex official clients');
    expect(result.detail).not.toContain('sk-secret1234567890');
  });
});

describe('isProviderClientAdmissionRejectedText', () => {
  it('matches the rejection phrase and ignores unrelated text', () => {
    expect(
      isProviderClientAdmissionRejectedText(
        'unexpected status 422 Unprocessable Entity: This account only allows Codex official clients',
      ),
    ).toBe(true);
    expect(isProviderClientAdmissionRejectedText('rate limit exceeded')).toBe(false);
    expect(isProviderClientAdmissionRejectedText(undefined)).toBe(false);
  });
});
