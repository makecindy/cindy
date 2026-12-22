import { describe, expect, it } from 'vitest';

import { describeCaptureError } from '../captureErrorSummary';

describe('describeCaptureError', () => {
  it('keeps the error code and cause chain across the IPC boundary', () => {
    const cause = Object.assign(new Error('device gone'), { code: 'NotFoundError' });
    expect(describeCaptureError(new Error('Could not start audio source', { cause }))).toBe(
      'Could not start audio source <- device gone (NotFoundError)',
    );
  });

  it('carries the DOMException name as the diagnostic identity', () => {
    expect(describeCaptureError(new DOMException('Permission denied', 'NotAllowedError'))).toBe(
      'Permission denied (NotAllowedError)',
    );
  });

  it('falls back to the name when the message is empty and flattens newlines', () => {
    expect(describeCaptureError(Object.assign(new Error(''), { name: 'OverconstrainedError', code: 'x' }))).toBe(
      'Error (OverconstrainedError, x)',
    );
    expect(describeCaptureError(new Error(['multi', 'line', 'message'].join(String.fromCharCode(10))))).toBe('multi line message');
  });

  it('passes plain values through', () => {
    expect(describeCaptureError('plain string')).toBe('plain string');
    expect(describeCaptureError(new Error('boom'))).toBe('boom');
  });
});
