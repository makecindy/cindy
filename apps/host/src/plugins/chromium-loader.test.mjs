import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

test('Host plugin setup defers Playwright until a probe, retries loading and shares the first launch', async t => {
  let loads = 0;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'playwright-core' && ++loads === 1) throw new Error('Playwright load failed');
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { createHostChromiumRuntime } = await import('./chromium-readiness.ts');
  await import('./chromium-sandbox.ts');
  await import('./package-file-peer.ts');
  const launch = t.mock.fn(async () => ({ async close() {} }));
  const runtime = createHostChromiumRuntime({ packaged: false, chromiumExecutable: null }, { launch });
  const missing = createHostChromiumRuntime({ packaged: true, chromiumExecutable: null });
  assert.equal((await missing.probe()).code, 'CHROMIUM_START_FAILED');
  assert.equal(loads, 0);
  await assert.rejects(runtime.probe(), /Playwright load failed/);
  assert.equal(loads, 1);
  const results = await Promise.all([runtime.probe(), runtime.probe()]);
  assert.deepEqual(results, [{ available: true }, { available: true }]);
  assert.equal(loads, 2);
  assert.equal(launch.mock.callCount(), 1);
  const { chromium } = await import('playwright-core');
  assert.equal(runtime.executablePath, chromium.executablePath());
  assert.equal(launch.mock.calls[0].arguments[0].executablePath, runtime.executablePath);
  assert.equal(launch.mock.calls[0].arguments[0].chromiumSandbox, true);
});
