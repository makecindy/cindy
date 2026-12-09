import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type {
  BrowserControlCallOptions,
  BrowserControlRequest,
  BrowserControlResult,
  BrowserProxyRoute,
} from '@cindy/browser-control-runtime';

import { ExternalChromeBackend } from '../external-chrome-backend.js';
import { wrapRuntimeWithRealProfile } from '../../browser-real-profile/launch.js';
import { cleanupRealProfileSnapshots } from '../../browser-real-profile/snapshot.js';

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

function createHarness(counts: Counts, options: { runtimeDir?: string; cleanup?: (runtimeDir: string) => void } = {}) {
  const discard = vi.fn();
  const snapshot = vi.fn(async () => ({
    destDir: '/tmp/unused',
    sourceKind: 'chrome' as const,
    sourceProfile: 'Default',
    filesCopied: [] as string[],
    discard,
  }));
  const applyConfig = vi.fn();
  const cleanup = vi.fn(options.cleanup);
  let resolveProbe: (port: number) => void = () => {};
  const probe = () => new Promise<number>((resolve) => { resolveProbe = resolve; });
  const inner = guardedInner(counts);
  const wrapped = wrapRuntimeWithRealProfile(inner, {
    isolatedCdpPort: 18800,
    isEnabled: () => true,
    getRuntimeDir: () => options.runtimeDir ?? '/tmp/cindy-test-runtime',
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

  it('restores the isolated profile when a refusal lands after the real config was applied', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const harness = createHarness(counts);
    const guard = controllableGuard();
    harness.inner.call.mockImplementation(async (req, options) => {
      if (req.action === 'status') {
        return { ok: true, action: 'status', status: 200, data: { running: false } };
      }
      if (req.action === 'start') {
        counts.innerStarts += 1;
        if (counts.innerStarts === 1) guard.allow = false;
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
    expect(harness.discard).toHaveBeenCalledOnce();
    expect(harness.cleanup).not.toHaveBeenCalled();
    expect(harness.applyConfig).toHaveBeenLastCalledWith({ useRealProfile: false, cdpPort: 18800 });
    expect(counts.launches).toBe(0);
    expect(counts.innerStops).toBe(0);

    guard.allow = true;
    const restarting = harness.backend.call({ action: 'start' }, { assertBeforeStart: guard.assert });
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.resolveProbe(18802);

    await expect(restarting).resolves.toMatchObject({ ok: true, action: 'start' });
    expect(harness.snapshot).toHaveBeenCalledTimes(2);
    expect(harness.applyConfig.mock.calls).toEqual([
      [{ useRealProfile: true, executablePath: '/fake/chrome', cdpPort: 18801 }],
      [{ useRealProfile: false, cdpPort: 18800 }],
      [{ useRealProfile: true, executablePath: '/fake/chrome', cdpPort: 18802 }],
    ]);
    expect(counts.launches).toBe(1);
  });

  it('keeps a successor snapshot when a refusal lands after the real config was applied', async () => {
    const counts: Counts = { innerStarts: 0, innerStops: 0, launches: 0 };
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-profile-refusal-'));
    try {
      const successorMarker = path.join(
        runtimeDir, 'browser', 'Cindy-real', 'user-data', '.cindy-real-profile-complete',
      );
      fs.mkdirSync(path.dirname(successorMarker), { recursive: true });
      fs.writeFileSync(successorMarker, '{}', 'utf8');
      const harness = createHarness(counts, { runtimeDir, cleanup: cleanupRealProfileSnapshots });
      const guard = controllableGuard();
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
      expect(fs.existsSync(successorMarker)).toBe(true);
      expect(fs.readdirSync(path.dirname(successorMarker))).toEqual(['.cindy-real-profile-complete']);
      expect(harness.cleanup).not.toHaveBeenCalled();
      expect(harness.discard).toHaveBeenCalledOnce();
      expect(harness.applyConfig).toHaveBeenLastCalledWith({ useRealProfile: false, cdpPort: 18800 });
      expect(counts.launches).toBe(0);
      expect(counts.innerStops).toBe(0);
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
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
    expect(startOptions.some((options) => options?.assertBeforeStart !== undefined)).toBe(true);
  });
});
