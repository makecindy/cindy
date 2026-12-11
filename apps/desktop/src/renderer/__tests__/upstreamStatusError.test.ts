import { describe, it, expect } from 'vitest';

import { parseUpstreamStatusError } from '@/utils/upstreamStatusError';

describe('parseUpstreamStatusError', () => {
  it.each([
    ['550 status code (no body)', '550'],
    ['Error: 550 status code (no body)', '550'],
    ['upstream returned 502 status code', '502'],
    ['503 status code', '503'],
    ['HTTP 500 status code from upstream', '500'],
  ])('reads the upstream status from: %s', (message, status) => {
    expect(parseUpstreamStatusError(message)).toEqual({ status });
  });

  it.each([
    '400 status code (no body)',
    '429 status code',
    '404 status code',
    'expecting 200 status code',
    'the model returned no content',
    '550 status codes were seen earlier',
  ])('ignores a non-upstream-5xx message: %s', (message) => {
    expect(parseUpstreamStatusError(message)).toBeNull();
  });
});
