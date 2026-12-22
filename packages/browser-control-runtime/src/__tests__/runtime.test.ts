import { describe, expect, it } from 'vitest';

import { createBrowserControlRuntime, planDispatch } from '../runtime.js';
import { createUnavailableBrowserRuntime } from '../unavailable.js';
import { resolveActionTargetIds } from '../shim/browser-action-targets.js';

describe('resolved action target identity', () => {
  it.each([undefined, 'google-play-review-status', 'raw-tab-id'])(
    'executes an action on the selected tab when its target is %s', (targetId) => {
      expect(resolveActionTargetIds({ kind: 'wait', timeMs: 1, targetId }, 'google-play-review-status', 'raw-tab-id'))
        .toEqual({ kind: 'wait', timeMs: 1, targetId: 'raw-tab-id' });
    },
  );

  it('normalizes nested batches without allowing a different target or mutating the request', () => {
    const action = {
      kind: 'batch' as const,
      targetId: 'aws-ce',
      actions: [{ kind: 'batch' as const, actions: [{ kind: 'wait' as const, timeMs: 1, targetId: 'aws-ce' }] }],
    };
    expect(resolveActionTargetIds(action, 'aws-ce', 'raw-id')).toMatchObject({
      targetId: 'raw-id', actions: [{ targetId: 'raw-id', actions: [{ targetId: 'raw-id' }] }],
    });
    expect(action.actions[0].actions[0].targetId).toBe('aws-ce');
    action.actions[0].actions[0].targetId = 'different-tab';
    expect(() => resolveActionTargetIds(action, 'aws-ce', 'raw-id')).toThrow('targetId must match');
  });
});

describe('createUnavailableBrowserRuntime', () => {
  it('reports BROWSER_RUNTIME_NOT_CONFIGURED for any action', async () => {
    const rt = createUnavailableBrowserRuntime();
    const res = await rt.call({ action: 'status' });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('BROWSER_RUNTIME_NOT_CONFIGURED');
  });
});

describe('createBrowserControlRuntime — request planning + dispatch', () => {
  it('rejects an unknown action with INVALID_REQUEST', async () => {
    const rt = createBrowserControlRuntime();
    const res = await rt.call({ action: 'bogus' as never });
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('BROWSER_RUNTIME_INVALID_REQUEST');
  });

  it('forwards snapshot maxChars + timeoutMs into the /snapshot query (not silently dropped)', () => {
    const plan = planDispatch({ action: 'snapshot', targetId: 't1', maxChars: 500, timeoutMs: 9000 });
    expect(plan.path).toBe('/snapshot');
    expect(plan.query).toMatchObject({ targetId: 't1', maxChars: 500, timeoutMs: 9000 });
  });

  it('opens agent pages in the background unless the host marks them user-initiated', () => {
    expect(planDispatch({ action: 'open', url: 'https://example.com' }).body).toEqual({
      url: 'https://example.com',
      label: undefined,
      background: true,
    });
    expect(planDispatch({
      action: 'open',
      url: 'about:blank',
      background: false,
    }).body).toEqual({
      url: 'about:blank',
      label: undefined,
      background: false,
    });
  });

  it('accepts proxyServer only for start and does not forward it to the vendored route', () => {
    expect(planDispatch({ action: 'start', proxyServer: 'http://proxy.test:8080' })).toEqual({
      method: 'POST',
      path: '/start',
      body: {},
    });
    expect(() => planDispatch({ action: 'status', proxyServer: 'http://proxy.test:8080' }))
      .toThrow(/only valid for action=start/);
  });

  it('rejects a credentialed proxyServer at the planning layer', () => {
    expect(() => planDispatch({ action: 'start', proxyServer: 'http://u:p@proxy.test:8080' }))
      .toThrow(/authenticated proxies are not supported/);
  });

  it('validates and does not forward proxy navigation policy', () => {
    expect(planDispatch({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['*.example.com'],
    })).toEqual({
      method: 'POST',
      path: '/start',
      body: {},
    });
    expect(() => planDispatch({
      action: 'status',
      proxyAllowedHostnames: ['*.example.com'],
    })).toThrow(/only valid for action=start/);
  });

  it('forwards act timeoutMs into the /act body (top-level, or nested wins)', () => {
    const top = planDispatch({ action: 'act', timeoutMs: 7000, request: { kind: 'click', selector: '.x' } });
    expect(top.path).toBe('/act');
    expect(top.body).toMatchObject({ timeoutMs: 7000 });
    const nested = planDispatch({ action: 'act', timeoutMs: 7000, request: { kind: 'evaluate', fn: 'x', timeoutMs: 3000 } });
    expect((nested.body as { timeoutMs?: number }).timeoutMs).toBe(3000);
  });

  it('drives the dispatcher for a real action and returns a structured result', async () => {
    const rt = createBrowserControlRuntime({
      config: { browser: { enabled: true } },
    });
    const res = await rt.call({ action: 'status' });
    expect(res.action).toBe('status');
    expect(typeof res.ok).toBe('boolean');
    expect(res).toHaveProperty('ok');
  });
});
