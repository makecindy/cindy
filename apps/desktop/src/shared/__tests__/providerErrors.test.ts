import { describe, expect, it } from 'vitest';
import { classifyStreamedProviderError } from '../providerErrors.js';

describe('classifyStreamedProviderError', () => {
  it('keeps the structured rate-limit code beyond the diagnostic text limit', () => {
    const error = { type: 'insufficient_quota', message: 'x'.repeat(5000), code: 'rate_limit_exceeded' };
    expect(classifyStreamedProviderError(error)).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
  });

  it.each([
    [{ status: 401, type: 'rate_limit_error' }, 'AUTH_INVALID', false],
    [{ status_code: 402, code: 'rate_limit_exceeded' }, 'QUOTA_EXCEEDED', false],
    [{ code: 503, type: 'rate_limit_error' }, 'UPSTREAM_ERROR', true],
    [{ type: 'rate_limit_exceeded' }, 'RATE_LIMITED', true],
    [{ type: 'rate_limit_error', code: 'insufficient_quota' }, 'QUOTA_EXCEEDED', false],
    [{ message: 'rate_limit_exceeded' }, 'UNKNOWN', false],
    [{ type: 'overloaded_error' }, 'UPSTREAM_ERROR', true],
  ] as const)('classifies %j as %s', (error, code, retryable) => {
    expect(classifyStreamedProviderError(error)).toMatchObject({ code, retryable });
  });
});
