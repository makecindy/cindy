// The host write/owner guard must survive the runtime's own async launch
// boundary (reconcile/probe/copied-login snapshot/spawn), not only the checks
// in ExternalChromeBackend.startInRoute. These tests drive the production
// backend + real copied-login wrapper with a controllable fake probe and a
// fake launch boundary that consults the production guard shim: Chrome is never
// started and no real profile or keychain is touched.

import { describe, expect, it, vi } from 'vitest';

import type {
  BrowserControlCallOptions,
  BrowserControlRequest,
  BrowserControlResult,
  BrowserProxyRoute,
} from '@cindy/browser-control-runtime';

import { ExternalChromeBackend } from '../external-chrome-backend.js';
import { wrapRuntimeWithRealProfile } from '../../browser-real-profile/launch.js';

function fakeLogger() {
  return { warn: vi.fn() };
}

function statusOnlyRuntime() {
  return {
    call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
      ok: true,
      action: req.action,
      status: 200,
      data: { running: false },
    })),
  };
}

interface Counts {
  innerStarts: number;
  innerStops: number;
  launches: number;
}

function guardedInner(counts: Counts, onStart?: () => void) {
  let running = false;
  const call = vi.fn(async (
    req: BrowserControlRequest,
    options?: BrowserControlCallOptions,
  ): Promise<BrowserControlResult> => {
    if (req.action === 'status') {
      return { ok: true, action: 'status', status: 200, data: { running } };
    }
    if (req.action === 'stop') {
      counts.innerStops += 1;
      running = false;
      return { ok: true, action: 'stop', status: 200, data: { stopped: true } };
    }
    if (req.action === 'start') {
      counts.innerStarts += 1;
      // Same boundary as the vendored launcher (profile write + spawn), which
      // the desktop runtime re-checks through the host guard.
      options?.assertBeforeStart?.();
      onStart?.();
      running = true;
      counts.launches += 1;
      return { ok: true, action: 'start', status: 200, data: { ok: true } };
    }
    return { ok: true, action: req.action, status: 200, data: {} };
  });
  return { call };
}

function createHarness(counts: Counts) {
  const discard = vi.fn();
  const snapshot = vi.fn(async () => ({
    destDir: '/tmp/unused',
    sourceKind: 'chrome' as const,
    sourceProfile: 'Default',
    filesCopied: [] as string[],
    discard,
  }));
  const applyConfig = vi.fn();
  const cleanup = vi.fn();
  let resolveProbe: (port: number) => void = () => {};
  const probe = () => new Promise<number>((resolve) => { resolveProbe = resolve; });
  const inner = guardedInner(counts);
  const wrapped = wrapRuntimeWithRealProfile(inner, {
    isolatedCdpPort: 18800,
    isEnabled: () => true,
    getRuntimeDir: () => '/tmp/cindy-test-runtime',
    applyConfig,
    resolveSource: () => ({
      kind: 'chrome',
      executablePath: '/fake/chrome',
      userDataDir: '/fake/user-data',
    }),
    snapshot,
    cleanup,
    platform: 'linux',
    pickCdpPort: () => probe(),
    readRememberedCdpPort: () => null,
  });
  const created: BrowserProxyRoute[] = [];
  const backend = new ExternalChromeBackend(statusOnlyRuntime(), fakeLogger(), {
    createRuntime: (route) => {
      created.push(route);
      return wrapped;
    },
    isBrowserGone: vi.fn(async () => true),
    managedUserDataDir: '/managed/browser/Cindy/user-data',
  });
  return {
    backend,
    inner,
    snapshot,
    applyConfig,
    cleanup,
    discard,
    created,
    resolveProbe: (port: number) => resolveProbe(port),
  };
}

function controllableGuard() {
  const state = {
    allow: true,
    error: new Error('PROFILE_HELD'),
    assert: () => {
      if (!state.allow) throw state.error;
    },
  };
  return state;
}

describe('ExternalChromeBackend launch guard', () => {
  it('refuses before the copied-login write when the guard changes during port probing', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    // The real CDP port probe is pending: revoke the profile hold/owner here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    guard.allow = false;
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(counts.innerStarts).toBe(0);
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);
  });

  it('refuses the launch when the guard changes while the copied-login snapshot completes', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    harness.snapshot.mockImplementation(async () => {
      // Account switch while login databases are copied: the snapshot started
      // under the old generation, the process must not.
      guard.allow = false;
      return {
        destDir: '/tmp/unused',
        sourceKind: 'chrome' as const,
        sourceProfile: 'Default',
        filesCopied: [] as string[],
        discard: harness.discard,
      };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(harness.applyConfig).not.toHaveBeenCalled();
    expect(harness.cleanup).not.toHaveBeenCalled();
    expect(harness.discard).toHaveBeenCalledOnce();
    expect(counts.innerStarts).toBe(0);
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);
  });

  it('rethrows the host error from the runtime launch boundary without stopping the browser', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    // The guard passes the port probe and the pre-start check, then the owner
    // generation changes inside the runtime launch itself (the fake boundary
    // re-checks the same guard the vendored launcher consults).
    harness.inner.call.mockImplementation(async (req, options) => {
      if (req.action === 'status') {
        return { ok: true, action: 'status', status: 200, data: { running: false } };
      }
      if (req.action === 'start') {
        counts.innerStarts += 1;
        guard.allow = false;
        options?.assertBeforeStart?.();
        counts.launches += 1;
        return { ok: true, action: 'start', status: 200, data: { ok: true } };
      }
      return { ok: true, action: req.action, status: 200, data: {} };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).rejects.toBe(guard.error);
    expect(counts.innerStarts).toBe(1);
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);
    expect(harness.discard).toHaveBeenCalledOnce();
    await expect(harness.backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('launches normally when the guard stays valid', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    const startOptions: Array<BrowserControlCallOptions | undefined> = [];
    harness.inner.call.mockImplementation(async (req, options) => {
      startOptions.push(options);
      if (req.action === 'status') {
        return { ok: true, action: 'status', status: 200, data: { running: false } };
      }
      counts.innerStarts += 1;
      options?.assertBeforeStart?.();
      counts.launches += 1;
      return { ok: true, action: 'start', status: 200, data: { ok: true } };
    });

    const starting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18801);

    await expect(starting).resolves.toMatchObject({ ok: true, action: 'start' });
    expect(harness.snapshot).toHaveBeenCalledTimes(1);
    expect(counts.launches).toBe(1);
    // The same guard is threaded into the runtime start call.
    expect(startOptions.some((options) => options?.assertBeforeStart !== undefined)).toBe(true);
  });
});
