import { describe, expect, it } from 'vitest';

import { piUpstreamStatus } from '../upstream-status.js';

describe('piUpstreamStatus', () => {
  it.each([
    ['550 status code (no body)', 550],
    ['502 status code', 502],
    ['Error: 404 status code (no body)', 404],
    ['HTTP 503 status code from upstream', 503],
  ])('reads the status from: %s', (error, status) => {
    expect(piUpstreamStatus(error)).toBe(status);
  });

  it.each([
    undefined,
    '',
    'RPC response exceeded 16 MiB and was discarded.',
    'the model returned no content',
    'status code was not a number',
  ])('has no status for a non-status error: %s', (error) => {
    expect(piUpstreamStatus(error)).toBeUndefined();
  });
});
