import { expect, it, vi } from 'vitest';
import { createBrowserControlRuntime } from '../runtime.js';

const probe = vi.hoisted(() => ({ loads: 0, dispatch: vi.fn(async () => ({ status: 200, body: {} })) }));
vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', () => {
  probe.loads++;
  return { dispatchBrowserControlRequest: probe.dispatch };
});

it('rejects invalid proxy requests before loading dispatch and shares the first valid load', async () => {
  const runtime = createBrowserControlRuntime();
  const invalid = await runtime.call({ action: 'status', proxyServer: 'http://localhost' });
  expect(invalid.errorCode).toBe('BROWSER_RUNTIME_INVALID_REQUEST');
  expect(probe.loads).toBe(0);
  const results = await Promise.all([runtime.call({ action: 'status' }), runtime.call({ action: 'profiles' })]);
  expect(results.map(result => result.ok)).toEqual([true, true]);
  expect(probe.loads).toBe(1);
  expect(probe.dispatch).toHaveBeenCalledTimes(2);
});
