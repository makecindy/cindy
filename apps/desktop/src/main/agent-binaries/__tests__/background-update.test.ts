import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Manifest } from '../../manifestService';

const mocks = vi.hoisted(() => ({
  packaged: true,
  personal: false,
  observe: undefined as ((manifest: Manifest) => void) | undefined,
  unsubscribe: vi.fn(),
  prefetch: vi.fn(),
  hotUpdate: vi.fn(),
  prepare: vi.fn(),
  getReadyBinaryPath: vi.fn(),
  once: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock('electron', () => ({ app: {
  get isPackaged() { return mocks.packaged; },
  once: mocks.once,
  removeListener: vi.fn(),
} }));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => mocks.personal }));
vi.mock('../../manifestService.js', () => ({
  getCachedManifest: () => ({ app: { version: '1.0.0' } }),
  onManifestFetched: (callback: (manifest: Manifest) => void) => {
    mocks.subscribe(callback);
    mocks.observe = callback;
    return mocks.unsubscribe;
  },
}));
vi.mock('../index.js', () => ({
  prefetch: mocks.prefetch,
  hotUpdate: mocks.hotUpdate,
  prepare: mocks.prepare,
  getReadyBinaryPath: mocks.getReadyBinaryPath,
  isManagedCliDisabled: () => false,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { startBinaryBackgroundUpdates, stopBinaryBackgroundUpdates } from '../background-update';

describe('binary background update lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.packaged = true;
    mocks.personal = false;
    mocks.observe = undefined;
    mocks.getReadyBinaryPath.mockReset().mockReturnValue('/runtime');
    mocks.prepare.mockReset().mockResolvedValue({ ready: true });
    mocks.prefetch.mockReset().mockResolvedValue(true);
    mocks.hotUpdate.mockReset().mockResolvedValue({ ready: true, applied: true, changed: false });
    mocks.unsubscribe.mockClear();
    mocks.once.mockClear();
    mocks.subscribe.mockClear();
  });
  afterEach(() => { stopBinaryBackgroundUpdates(); vi.useRealTimers(); });

  it('starts once after readiness without blocking startup, hot-updates claude/codex, and prefetches pi', async () => {
    expect(startBinaryBackgroundUpdates()).toBeUndefined();
    startBinaryBackgroundUpdates();
    expect(mocks.subscribe).toHaveBeenCalledOnce();
    expect(mocks.once).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(mocks.hotUpdate).not.toHaveBeenCalled();
    expect(mocks.prefetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(mocks.hotUpdate.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex']);
    expect(mocks.hotUpdate.mock.calls[0][1].manifest.app.version).toBe('1.0.0');
    expect(mocks.prefetch.mock.calls.map(([kind]) => kind)).toEqual(['pi']);
    expect(mocks.prefetch.mock.calls[0][1].manifest.app.version).toBe('1.0.0');
  });

  it('can restart and dispose without accumulating will-quit listeners or subscriptions', async () => {
    for (let cycle = 1; cycle <= 3; cycle++) {
      startBinaryBackgroundUpdates();
      startBinaryBackgroundUpdates();
      stopBinaryBackgroundUpdates();
      stopBinaryBackgroundUpdates();
      expect(mocks.subscribe).toHaveBeenCalledTimes(cycle);
      expect(mocks.unsubscribe).toHaveBeenCalledTimes(cycle);
    }
    expect(mocks.once).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(mocks.hotUpdate).not.toHaveBeenCalled();
  });

  it('retries failed updates when the app next fetches fresh metadata, without a separate polling loop', async () => {
    mocks.hotUpdate.mockResolvedValue({ ready: false, applied: false, changed: false });
    mocks.prefetch.mockResolvedValue(false);
    startBinaryBackgroundUpdates();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(mocks.hotUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.prefetch).toHaveBeenCalledTimes(1);
    const manifest = { app: { version: '2.0.0' } };
    mocks.observe?.(manifest);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.hotUpdate).toHaveBeenCalledTimes(4);
    expect(mocks.hotUpdate.mock.calls[2][1].manifest).toBe(manifest);
    expect(mocks.prefetch).toHaveBeenCalledTimes(2);
    expect(mocks.prefetch.mock.calls[1][1].manifest).toBe(manifest);
  });

  it('repairs missing engines via prepare and hot-updates ready claude/codex on later manifests', async () => {
    mocks.getReadyBinaryPath.mockImplementation(kind => kind === 'claude-code' ? undefined : '/runtime');
    startBinaryBackgroundUpdates();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(mocks.prepare).toHaveBeenCalledWith('claude-code', expect.objectContaining({ broadcastProgress: false, broadcastFailure: false }));
    expect(mocks.hotUpdate.mock.calls.map(([kind]) => kind)).toEqual(['codex']);
    expect(mocks.prefetch.mock.calls.map(([kind]) => kind)).toEqual(['pi']);
    mocks.getReadyBinaryPath.mockReturnValue('/runtime');
    mocks.observe?.({ app: { version: '2.0.0' } });
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.hotUpdate.mock.calls.map(([kind]) => kind)).toEqual(['codex', 'claude-code', 'codex']);
  });

  it('cancels in-flight work and removes the observer when quitting', async () => {
    const update = Promise.withResolvers<{ ready: boolean; applied: boolean; changed: boolean }>();
    mocks.hotUpdate.mockReturnValueOnce(update.promise);
    startBinaryBackgroundUpdates();
    await vi.advanceTimersByTimeAsync(10_001);
    const signal = mocks.hotUpdate.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    stopBinaryBackgroundUpdates();
    expect(signal.aborted).toBe(true);
    expect(mocks.unsubscribe).toHaveBeenCalledOnce();
    update.resolve({ ready: false, applied: false, changed: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.hotUpdate).toHaveBeenCalledOnce();
    expect(mocks.prefetch).not.toHaveBeenCalled();
  });

  it.each(['development', 'personal'] as const)('leaves %s builds on their existing update policy', async mode => {
    mocks.packaged = mode !== 'development';
    mocks.personal = mode === 'personal';
    startBinaryBackgroundUpdates();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.observe).toBeUndefined();
    expect(mocks.hotUpdate).not.toHaveBeenCalled();
    expect(mocks.prefetch).not.toHaveBeenCalled();
  });
});
