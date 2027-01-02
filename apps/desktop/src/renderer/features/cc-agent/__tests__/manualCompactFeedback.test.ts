import { describe, expect, it } from 'vitest';

import { isPiRequestSizeError } from '../manualCompactFeedback';

describe('manual compaction after a rejected Pi request', () => {
  it.each([
    'PI_REQUEST_BODY_RECOVERY_EXHAUSTED: Pi cannot compact the request',
    '400 Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes',
    'HTTP 400: decoded body exceeds 1024 bytes',
    'OpenAI API error (400): decoded body exceeds 1024 bytes',
    'Request body too large',
    'The upstream request is too large.',
    '{"error":{"type":"proxy_error","reason":"recovered_body_too_large"}}',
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

  it('uses only a visible, undisposed tail error when no live error takes priority', () => {
    const tail = { clientId: 'failed', text: 'HTTP 413' };
    const message = { clientId: tail.clientId, role: 'error', content: tail.text, timestamp: 1 } as const;
    const state = { error: null, lastStopWasSideTask: false, messages: [message] };
    expect(isPiRequestSizeError('pi', state, tail)).toBe(true);
    expect(isPiRequestSizeError('pi', state, null)).toBe(false);
    expect(isPiRequestSizeError('pi', { ...state, error: 'unrelated' }, tail)).toBe(false);
    expect(isPiRequestSizeError('pi', { ...state, disposedErrorPersistId: tail.clientId }, tail)).toBe(false);
    expect(isPiRequestSizeError('pi', { ...state, messages: [{ ...message, errorDismissed: true }] }, tail)).toBe(false);
    expect(isPiRequestSizeError('pi', { ...state, messages: [message, { ...message, role: 'user' }] }, tail)).toBe(false);
  });

  it('ignores errors from a side task', () => {
    expect(isPiRequestSizeError('pi', { error: 'HTTP 413', lastStopWasSideTask: true })).toBe(false);
  });

  it.each(['codex', 'acp', null, undefined])('leaves %s feedback alone', (agentKind) => {
    expect(isPiRequestSizeError(agentKind, { error: 'HTTP 413', lastStopWasSideTask: false })).toBe(false);
  });
});
