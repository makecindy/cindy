import { describe, expect, it } from 'vitest';

import { isPiRequestSizeError } from '../manualCompactFeedback';

describe('manual compaction after a rejected Pi request', () => {
  it.each([
    'PI_REQUEST_BODY_RECOVERY_EXHAUSTED: Pi cannot compact the request',
    '400 Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes',
    'HTTP 400: decoded body exceeds 1024 bytes',
    'OpenAI API error (400): decoded body exceeds 1024 bytes',
    'HTTP 413',
    'HTTP/1.1 413',
    '413 Payload Too Large',
    '413 length limit exceeded',
    'Failed to buffer the request body: length limit exceeded',
    '400 {"error":{"message":"Exceeded limit on max bytes to request body : 16777216","type":"BadRequest.TooLarge"}}',
    '400 {"error":{"message":"Bad Request","type":"BadRequest.TooLarge"}}',
    '{"error":{"type":"request_too_large"}}',
  ])('recognizes %s', (error) => {
    expect(isPiRequestSizeError('pi', { error, lastStopWasSideTask: false })).toBe(true);
  });

  it.each([null, '', 'Nothing to compact', 'context_length_exceeded', 'HTTP 4130', 'request ID 413'])(
    'does not infer an oversized request from %s',
    (error) => {
      expect(isPiRequestSizeError('pi', { error, lastStopWasSideTask: false })).toBe(false);
    },
  );

  it.each(['', 'HTTP 500: ', '4000 ', 'OpenAI API error (403): '])(
    'requires a 400 response for a decoded body limit (%s)',
    (prefix) => {
      const error = prefix + 'decoded body exceeds 50331648 bytes';
      expect(isPiRequestSizeError('pi', { error, lastStopWasSideTask: false })).toBe(false);
    },
  );

  it('ignores errors from a side task', () => {
    expect(isPiRequestSizeError('pi', { error: 'HTTP 413', lastStopWasSideTask: true })).toBe(false);
  });

  it.each(['codex', 'acp', null, undefined])('leaves %s feedback alone', (agentKind) => {
    expect(isPiRequestSizeError(agentKind, { error: 'HTTP 413', lastStopWasSideTask: false })).toBe(false);
  });
});
