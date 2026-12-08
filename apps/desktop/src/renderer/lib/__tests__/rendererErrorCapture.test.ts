// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installRendererErrorCapture,
  sanitizeRendererRoute,
} from '../rendererErrorCapture';

describe('rendererErrorCapture', () => {
  const reportRendererError = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { reportRendererError },
    });
  });

  afterEach(() => {
    window.location.hash = '';
  });

  it('sanitizes dynamic route IDs and strips query parameters', () => {
    expect(
      sanitizeRendererRoute(
        '#/cc-agent/12345678-90ab-4cde-8123-456789abcdef?token=secret',
      ),
    ).toBe('/cc-agent/:id');
    expect(sanitizeRendererRoute('#/settings/about')).toBe('/settings/about');
  });

  it('captures window error and unhandledrejection events without leaking error text', () => {
    window.location.hash = '#/cc-agent/12345678-90ab-4cde-8123-456789abcdef';
    const dispose = installRendererErrorCapture(window);
    try {
      const err = new TypeError('User secret prompt text');
      window.dispatchEvent(new ErrorEvent('error', { error: err, message: err.message }));
      expect(reportRendererError).toHaveBeenCalledTimes(1);
      const firstPayload = reportRendererError.mock.calls[0][0];
      expect(firstPayload.domain).toBe('renderer');
      expect(firstPayload.code).toBe('WINDOW_ERROR');
      expect(firstPayload.errorName).toBe('TypeError');
      expect(firstPayload.context).toEqual({ route: '/cc-agent/:id' });
      expect(JSON.stringify(firstPayload)).not.toContain('User secret prompt text');

      const rejection = new Event('unhandledrejection') as PromiseRejectionEvent;
      Object.defineProperty(rejection, 'reason', {
        value: Object.assign(new Error('private details'), { code: 'E_SYNC' }),
      });
      window.dispatchEvent(rejection);
      expect(reportRendererError).toHaveBeenCalledTimes(2);
      expect(reportRendererError.mock.calls[1][0]).toMatchObject({
        domain: 'renderer',
        code: 'E_SYNC',
        component: 'window',
      });
    } finally {
      dispose();
    }
  });
});
