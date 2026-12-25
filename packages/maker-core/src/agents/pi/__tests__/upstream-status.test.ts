import { describe, expect, it } from 'vitest';

import { PI_REQUEST_BODY_LIMIT_400, piUpstreamStatus } from '../upstream-status.js';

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

describe('PI_REQUEST_BODY_LIMIT_400', () => {
  it.each([
    '400 {"error":{"message":"Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes"}}',
    '400: {"error":{"message":"BadRequest.TooLarge"}}',
    'fixture API error (400): {"error":{"message":"Exceeded limit on max bytes to request body : 16777216"}}',
    '400: Failed to buffer the request body: length limit exceeded',
  ])('matches known HTTP 400 request-body limits: %s', (error) => {
    expect(PI_REQUEST_BODY_LIMIT_400.test(error)).toBe(true);
  });

  it.each([
    '502: Upstream request failed: decoded body exceeds 50331648 bytes',
    '502: Upstream request failed: BadRequest.TooLarge',
    '413: length limit exceeded',
    '400: {"error":{"param":"prompt_cache_retention","message":"Unsupported parameter: prompt_cache_retention"}}',
    '400: {"error":{"message":"invalid parameter"}}',
  ])('does not match non-400 or ordinary 400 errors: %s', (error) => {
    expect(PI_REQUEST_BODY_LIMIT_400.test(error)).toBe(false);
  });
});
