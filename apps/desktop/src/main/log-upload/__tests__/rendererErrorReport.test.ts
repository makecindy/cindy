import { describe, expect, it, vi } from 'vitest';

import { createRendererErrorReporter } from '../rendererErrorReport';

describe('createRendererErrorReporter', () => {
  it('validates sender trust, strips secrets/paths, and writes structured diag-error lines', () => {
    const writes: Array<{ severity: string; message: string }> = [];
    const handler = createRendererErrorReporter({
      isTrustedEvent: (event) => event === 'trusted',
      now: () => 1_000,
      write: (severity, message) => writes.push({ severity, message }),
    });

    handler('untrusted', { domain: 'renderer', code: 'BOOM' });
    expect(writes).toHaveLength(0);

    handler('trusted', {
      domain: 'renderer',
      code: 'WINDOW_ERROR',
      severity: 'error',
      component: 'main',
      errorName: 'TypeError',
      stackFrames: ['at submit (/Users/alice/app/src/App.tsx:10:2)'],
      context: {
        route: '/cc-agent/:id',
        prompt: 'private user prompt',
        token: 'sk-ant-secret1234567890',
      },
    });

    expect(writes).toHaveLength(1);
    expect(writes[0].severity).toBe('error');
    expect(writes[0].message).toContain('"code":"WINDOW_ERROR"');
    expect(writes[0].message).toContain('submit@src/App.tsx:10:2');
    expect(writes[0].message).not.toContain('alice');
    expect(writes[0].message).not.toContain('private user prompt');
    expect(writes[0].message).not.toContain('sk-ant-');
  });

  it('deduplicates identical errors within 5 seconds and enforces per-minute rate limit', () => {
    let clock = 10_000;
    const write = vi.fn();
    const handler = createRendererErrorReporter({
      isTrustedEvent: () => true,
      now: () => clock,
      write,
    });

    handler('ok', { domain: 'renderer', code: 'LOOP_ERR', component: 'list' });
    handler('ok', { domain: 'renderer', code: 'LOOP_ERR', component: 'list' });
    expect(write).toHaveBeenCalledTimes(1);

    clock += 5_001;
    handler('ok', { domain: 'renderer', code: 'LOOP_ERR', component: 'list' });
    expect(write).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 80; i += 1) {
      handler('ok', { domain: 'renderer', code: `ERR_${i}`, component: 'flood' });
    }
    expect(write).toHaveBeenCalledTimes(60);

    clock += 60_001;
    handler('ok', { domain: 'renderer', code: 'AFTER_WINDOW', component: 'flood' });
    expect(write).toHaveBeenCalledTimes(61);
  });
});
