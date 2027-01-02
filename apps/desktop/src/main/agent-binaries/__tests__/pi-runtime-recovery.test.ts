import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { Maker, createConsoleLogger, type BaseAgent } from '@cindy/maker-core';

import {
  createPiRuntimeRecovery,
  prepareOptionalPiRuntime,
  PI_RUNTIME_RECOVERY_RETRY_DELAYS_MS,
  type PiRuntimeRecovery,
} from '../pi-runtime-recovery.js';
import { createHeldRequests, loadHostConnectivity } from '../../maker-ipc/__tests__/hostConnectivityHarness.js';
import type { PrepareResult } from '../types.js';

function createDesktopPiRecovery(outboundFetch: () => Promise<{ status: number }>, reportedOnline = false) {
  const source = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8');
  const marker = 'createPiRecovery: () => createPiRuntimeRecovery(';
  const start = source.indexOf(marker);
  const end = source.indexOf('startBackgroundUpdates:', start);
  if (start < 0 || end < 0) throw new Error('Missing Pi recovery wiring');
  const body = transpileModule('return ({' + source.slice(start, end) + '}).createPiRecovery();', {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  const net = { isOnline: () => reportedOnline };
  const prepare = vi.fn(async (): Promise<PrepareResult> => ({ ready: true, path: '/managed/pi', downloaded: true }));
  const register = vi.fn(() => true);
  const ports = {
    createPiRuntimeRecovery, net,
    checkHostOutboundConnectivity: loadHostConnectivity({ net, outboundFetch }).check,
    binaryPrepare: prepare, registerPiAgentIfAvailable: register,
    PI_AGENT_INSTALL_STARTUP_DEADLINE_MS: 60_000,
    console: { info: vi.fn(), warn: vi.fn() },
  };
  const recovery = new Function(...Object.keys(ports), body)(...Object.values(ports)) as PiRuntimeRecovery;
  return { recovery, prepare, register };
}

describe('desktop Pi recovery while the system reports offline', () => {
  it('repairs Pi on the first scheduled retry when the network actually works', async () => {
    vi.useFakeTimers();
    const outboundFetch = vi.fn(async () => ({ status: 200 }));
    const { recovery, prepare, register } = createDesktopPiRecovery(outboundFetch);
    try {
      recovery.markUnavailable('manifest_failed');
      await vi.advanceTimersByTimeAsync(PI_RUNTIME_RECOVERY_RETRY_DELAYS_MS[0]);
      expect(prepare).toHaveBeenCalledOnce();
      expect(register).toHaveBeenCalledOnce();
      expect(outboundFetch).toHaveBeenCalledOnce();
      expect(recovery.isDisabled()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it('only checks the network on the existing backoff during a real outage, then repairs Pi once', async () => {
    vi.useFakeTimers();
    let reachable = false;
    const outboundFetch = vi.fn(async () => {
      if (!reachable) throw new Error('ENOTFOUND');
      return { status: 200 };
    });
    const { recovery, prepare } = createDesktopPiRecovery(outboundFetch);
    try {
      recovery.markUnavailable('manifest_failed');
      await vi.advanceTimersByTimeAsync(30_000 + 60_000 + 120_000);
      expect(outboundFetch).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(3_600_000 - 210_000);
      expect(outboundFetch).toHaveBeenCalledTimes(14);
      expect(prepare).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      reachable = true;
      await vi.advanceTimersByTimeAsync(300_000);
      expect(prepare).toHaveBeenCalledOnce();
      expect(outboundFetch).toHaveBeenCalledTimes(15);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it('does not check, prepare or move the next retry when the window is focused repeatedly', async () => {
    vi.useFakeTimers();
    const outboundFetch = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    const { recovery, prepare } = createDesktopPiRecovery(outboundFetch);
    try {
      recovery.markUnavailable('manifest_failed');
      for (let second = 1; second < 30; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(recovery.retryNow('window-focus')).resolves.toBe(false);
      }
      expect(outboundFetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(outboundFetch).toHaveBeenCalledOnce();
      await recovery.retryNow('window-focus');
      await vi.advanceTimersByTimeAsync(59_999);
      expect(outboundFetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(outboundFetch).toHaveBeenCalledTimes(2);
      expect(prepare).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it('lets a focus join the scheduled check and still backs off when it fails', async () => {
    vi.useFakeTimers();
    const { requests, outboundFetch } = createHeldRequests();
    const { recovery, prepare } = createDesktopPiRecovery(outboundFetch);
    try {
      recovery.markUnavailable('manifest_failed');
      await vi.advanceTimersByTimeAsync(30_000);
      const focused = recovery.retryNow('window-focus');
      requests[0].reject(new Error('ENOTFOUND'));
      await expect(focused).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(outboundFetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(outboundFetch).toHaveBeenCalledTimes(2);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['disposed', 'permanently unavailable'] as const)('does not prepare Pi when it becomes %s during the check', async (change) => {
    vi.useFakeTimers();
    const { requests, outboundFetch } = createHeldRequests();
    const { recovery, prepare } = createDesktopPiRecovery(outboundFetch);
    try {
      recovery.markUnavailable('manifest_failed');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(outboundFetch).toHaveBeenCalledOnce();
      const joined = recovery.retryNow('window-focus');
      if (change === 'disposed') recovery.dispose();
      else recovery.markUnavailable('asset_missing');
      requests[0].resolve({ status: 200 });
      await expect(joined).resolves.toBe(false);
      expect(prepare).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it('does not add a network check when the system reports online', async () => {
    const outboundFetch = vi.fn(async () => ({ status: 200 }));
    const { recovery, prepare } = createDesktopPiRecovery(outboundFetch, true);
    try {
      recovery.markUnavailable('manifest_failed');
      await expect(recovery.retryNow('window-focus')).resolves.toBe(true);
      expect(prepare).toHaveBeenCalledOnce();
      expect(outboundFetch).not.toHaveBeenCalled();
    } finally {
      recovery.dispose();
    }
  });
});

describe('Pi runtime recovery', () => {
  it('retries after the network returns and registers Pi once', async () => {
    let online = false;
    let prepareCalls = 0;
    let registered = false;
    const onRegistered = vi.fn();
    const recovery = createPiRuntimeRecovery({
      isOnline: () => online,
      prepare: async () => {
        prepareCalls += 1;
        return { ready: true, path: '/tmp/pi' };
      },
      register: () => {
        if (registered) return false;
        registered = true;
        return true;
      },
      onRegistered,
      retryDelayMs: 60_000,
      setTimeout: (() => 0) as unknown as typeof setTimeout,
      clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
    });

    recovery.markUnavailable('manifest_failed');
    expect(await recovery.retryNow('offline')).toBe(false);
    online = true;
    expect(await recovery.retryNow('online')).toBe(true);
    expect(await recovery.retryNow('duplicate')).toBe(false);
    expect(prepareCalls).toBe(1);
    expect(onRegistered).toHaveBeenCalledOnce();
    expect(recovery.isDisabled()).toBe(false);
    recovery.dispose();
  });

  it('deduplicates concurrent recovery and keeps retryable failure disabled', async () => {
    let resolvePrepare!: (value: { ready: boolean; path?: string; error?: string }) => void;
    const prepare = vi.fn(
      () =>
        new Promise<{ ready: boolean; path?: string; error?: string }>((resolve) => {
          resolvePrepare = resolve;
        }),
    );
    const recovery = createPiRuntimeRecovery({
      isOnline: () => true,
      prepare,
      register: () => true,
      onRegistered: vi.fn(),
      retryDelayMs: 60_000,
      setTimeout: (() => 0) as unknown as typeof setTimeout,
      clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
    });

    recovery.markUnavailable('manifest_failed');
    const focusStart = performance.now();
    const first = recovery.retryNow('window-focus');
    expect(performance.now() - focusStart).toBeLessThan(100);
    const second = recovery.retryNow();
    expect(first).toBe(second);
    expect(prepare).toHaveBeenCalledOnce();
    resolvePrepare({ ready: false, error: 'still_offline' });
    expect(await first).toBe(false);
    expect(recovery.isDisabled()).toBe(true);
    recovery.dispose();
  });

  it('does not schedule retries for permanent prepare errors', async () => {
    const prepare = vi.fn(async () => ({ ready: true, path: '/tmp/pi' }));
    const schedule = vi.fn(() => 0);
    const recovery = createPiRuntimeRecovery({
      isOnline: () => true,
      prepare,
      register: () => true,
      onRegistered: vi.fn(),
      setTimeout: schedule as unknown as typeof setTimeout,
      clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
    });

    recovery.markUnavailable('asset_missing');
    expect(schedule).not.toHaveBeenCalled();
    expect(await recovery.retryNow('permanent')).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
    recovery.dispose();
  });

  it('stops an existing retry loop when a later prepare becomes permanent', async () => {
    const prepare = vi.fn(async () => ({ ready: false, error: 'asset_missing' }));
    const schedule = vi.fn(() => 0);
    const cancel = vi.fn();
    const recovery = createPiRuntimeRecovery({
      isOnline: () => true,
      prepare,
      register: () => true,
      onRegistered: vi.fn(),
      setTimeout: schedule as unknown as typeof setTimeout,
      clearTimeout: cancel as unknown as typeof clearTimeout,
    });

    recovery.markUnavailable('manifest_failed');
    expect(schedule).toHaveBeenCalledOnce();
    expect(await recovery.retryNow('permanent-after-transient')).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledOnce();
    expect(recovery.isDisabled()).toBe(true);
    recovery.dispose();
  });

  it('backs off consecutive timer failures, while immediate triggers keep the current step', async () => {
    vi.useFakeTimers();
    let ready = false;
    const prepare = vi.fn(async () =>
      ready ? { ready: true, path: '/tmp/pi' } : { ready: false, error: 'manifest_failed' },
    );
    const recovery = createPiRuntimeRecovery({
      isOnline: () => true,
      prepare,
      register: () => true,
      onRegistered: vi.fn(),
    });

    try {
      recovery.markUnavailable('manifest_failed');
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(prepare).toHaveBeenCalledTimes(1);
      const focused = recovery.retryNow('window-focus');
      expect(prepare).toHaveBeenCalledTimes(2);
      await expect(focused).resolves.toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(120_000);
      await vi.advanceTimersByTimeAsync(300_000);
      await vi.advanceTimersByTimeAsync(300_000);

      expect(prepare).toHaveBeenCalledTimes(6);
      expect(PI_RUNTIME_RECOVERY_RETRY_DELAYS_MS).toEqual([30_000, 60_000, 120_000, 300_000]);

      ready = true;
      await vi.advanceTimersByTimeAsync(299_999);
      expect(prepare).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(prepare).toHaveBeenCalledTimes(7);
      expect(vi.getTimerCount()).toBe(0);

      ready = false;
      recovery.markUnavailable('manifest_failed');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(prepare).toHaveBeenCalledTimes(8);
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it('shares an in-flight timer attempt and does not register after disposal', async () => {
    let resolvePrepare!: (value: { ready: boolean; path: string }) => void;
    const prepare = vi.fn(
      () =>
        new Promise<{ ready: boolean; path: string }>((resolve) => {
          resolvePrepare = resolve;
        }),
    );
    const register = vi.fn(() => true);
    const recovery = createPiRuntimeRecovery({
      isOnline: () => true,
      prepare,
      register,
      onRegistered: vi.fn(),
      retryDelayMs: 1,
    });

    recovery.markUnavailable('manifest_failed');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    const focused = recovery.retryNow('window-focus');
    recovery.dispose();
    resolvePrepare({ ready: true, path: '/tmp/pi' });

    await expect(focused).resolves.toBe(false);
    expect(register).not.toHaveBeenCalled();
  });
});

describe('optional Pi startup', () => {
  it('recovers failed startup registration after successful preparation', async () => {
    vi.useFakeTimers();
    const maker = new Maker({
      agents: {},
      storage: {
        create: vi.fn(), get: vi.fn(), list: vi.fn(), update: vi.fn(),
        compareAndClearSdkSessionId: vi.fn(), delete: vi.fn(),
      },
      logger: createConsoleLogger('pi-registration-recovery-test'),
    });
    const pi = {} as BaseAgent;
    const prepare = vi.fn(async () => ({ ready: true, path: '/managed/pi' }));
    const register = vi.fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockImplementation(() => maker.registerAgent('pi', pi));
    const onRegistered = vi.fn();
    const recovery = createPiRuntimeRecovery({
      isOnline: () => true,
      prepare,
      register,
      onRegistered,
    });

    try {
      const result = await prepareOptionalPiRuntime({ prepare, register });
      expect(result).toEqual({ status: 'failed', error: 'registration_failed' });
      if (result.status === 'failed') recovery.markUnavailable(result.error);
      expect(recovery.isDisabled()).toBe(true);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(maker.listAvailableAgents()).toEqual([]);
      expect(onRegistered).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(maker.listAvailableAgents()).toEqual(['pi']);
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(recovery.isDisabled()).toBe(false);
      expect(onRegistered).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      await expect(recovery.retryNow('duplicate')).resolves.toBe(false);
      expect(register).toHaveBeenCalledTimes(3);
    } finally {
      recovery.dispose();
      vi.useRealTimers();
    }
  });

  it('registers an already-created Maker only after managed preparation succeeds', async () => {
    let resolvePrepare!: (result: { ready: boolean; path: string }) => void;
    const maker = new Maker({
      agents: {},
      storage: {
        create: vi.fn(), get: vi.fn(), list: vi.fn(), update: vi.fn(),
        compareAndClearSdkSessionId: vi.fn(), delete: vi.fn(),
      },
      logger: createConsoleLogger('pi-startup-test'),
    });
    const pi = {
      getBinaryPath: () => '/managed/pi',
      getAuthState: async () => ({ authenticated: true }),
    } as unknown as BaseAgent;
    const register = vi.fn(() => maker.listAvailableAgents().includes('pi') || maker.registerAgent('pi', pi));
    const startup = prepareOptionalPiRuntime({
      prepare: () => new Promise((resolve) => { resolvePrepare = resolve; }),
      register,
    });
    await expect(maker.getAgentStatus('pi')).resolves.toMatchObject({ binaryReady: false });
    expect(register).not.toHaveBeenCalled();
    resolvePrepare({ ready: true, path: '/managed/pi' });
    await expect(startup).resolves.toEqual({ status: 'passed', path: '/managed/pi' });
    await expect(maker.getAgentStatus('pi')).resolves.toMatchObject({
      binaryReady: true, binaryPath: '/managed/pi', authReady: true,
    });
    await expect(prepareOptionalPiRuntime({
      prepare: async () => ({ ready: true, path: '/managed/pi' }),
      register,
    })).resolves.toEqual({ status: 'passed', path: '/managed/pi' });
    expect(maker.listAvailableAgents()).toEqual(['pi']);
    expect(register.mock.results.map((result) => result.value)).toEqual([true, true]);
  });

  it('keeps a prepared runtime available when Maker has not been constructed yet', async () => {
    const register = vi.fn(() => true);
    await expect(prepareOptionalPiRuntime({
      prepare: async () => ({ ready: true, path: '/managed/pi' }),
      register,
    })).resolves.toEqual({ status: 'passed', path: '/managed/pi' });
    expect(register).toHaveBeenCalledOnce();
  });

  it.each([
    { ready: false, error: 'manifest_failed' },
    { ready: true },
    new Error('NETWORK'),
  ])('does not register an unavailable runtime: %j', async (result) => {
    const register = vi.fn(() => true);
    const info = await prepareOptionalPiRuntime({
      prepare: async () => { if (result instanceof Error) throw result; return result; },
      register,
    });
    expect(info).toEqual({
      status: 'failed',
      error: result instanceof Error ? result.message : result.error ?? 'pi binary not available',
    });
    expect(register).not.toHaveBeenCalled();
  });
});
