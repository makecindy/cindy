import { expect, it, vi } from 'vitest';
import { createBrowserControlRuntime, createWindowsChromeProxyGuard } from '../index.js';

const probe = vi.hoisted(() => ({
  loads: 0,
  playwrightLoads: 0,
  dispatch: vi.fn(async () => ({ status: 200, body: {} })),
}));
vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', () => {
  probe.loads++;
  return { dispatchBrowserControlRequest: probe.dispatch };
});
vi.mock('../_generated/extension/src/browser/playwright-core.runtime.js', () => {
  probe.playwrightLoads++;
  return { playwrightCore: {} };
});

it('keeps the public entry lazy through proxy validation and shares the first valid dispatch load', async () => {
  expect(probe.loads).toBe(0);
  expect(createWindowsChromeProxyGuard()).toBeUndefined();
  const runtime = createBrowserControlRuntime();
  const invalid = await runtime.call({ action: 'status', proxyServer: 'http://localhost' });
  expect(invalid.errorCode).toBe('BROWSER_RUNTIME_INVALID_REQUEST');
  expect(probe.loads).toBe(0);
  expect(probe.playwrightLoads).toBe(0);
  const results = await Promise.all([runtime.call({ action: 'status' }), runtime.call({ action: 'profiles' })]);
  expect(results.map(result => result.ok)).toEqual([true, true]);
  expect(probe.loads).toBe(1);
  expect(probe.dispatch).toHaveBeenCalledTimes(2);
});
