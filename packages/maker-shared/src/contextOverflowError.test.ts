import { describe, expect, it } from 'vitest';

import { isRequestBodyTooLargeRejection } from './contextOverflowError.js';

describe('isRequestBodyTooLargeRejection', () => {
  it.each([
    '413:Payload Too Large',
    '  hTtP\t413 ::\r\nrequest_too_large: details  ',
    'HTTP 413\n{\n  "error": {"type":"request_too_large"}\n}',
    '413\u00a0Request Entity Too Large.',
  ])('recognizes a 413 rejection in %s', (message) => {
    expect(isRequestBodyTooLargeRejection(message)).toBe(true);
  });

  it.each([
    '413',
    'HTTP 413:::',
    '413Payload Too Large',
    'HTTP 4130: Payload Too Large',
    'HTTP 400: Payload Too Large',
    'prefix 413: request_too_large',
    '413: request_too_large_extra',
    '413: Payload Too Large\nother details',
  ])('rejects an unrelated or incomplete status in %s', (message) => {
    expect(isRequestBodyTooLargeRejection(message)).toBe(false);
  });

  it('handles long separator runs with and without a recognized body', () => {
    const prefix = 'HTTP 413' + ' :\t:'.repeat(65_536);
    expect(isRequestBodyTooLargeRejection(prefix)).toBe(false);
    expect(isRequestBodyTooLargeRejection(prefix + 'unrelated')).toBe(false);
    expect(isRequestBodyTooLargeRejection(prefix + 'Payload Too Large')).toBe(true);
  });
});
