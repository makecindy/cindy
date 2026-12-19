import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppStateStatus } from 'react-native';

vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'background',
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

import { createBackgroundConnection } from '@/device-link/backgroundConnection';
import type { NativeForegroundState } from '@/notifications/backgroundWork';
import {
  BACKGROUND_TOUCH_SETTLE_MS,
  NATIVE_PROBE_THROTTLE_MS,
  RECONCILED_SUSPENSION_GAP_MS,
  RECONCILED_WATCHDOG_INTERVAL_MS,
  createAppForegroundStateController,
  isNativeForegroundActive,
} from '@/platform/appForegroundState';

function createFixture(initialState: AppStateStatus = 'background') {
  let rawState: AppStateStatus = initialState;
  const rawListeners = new Set<(state: AppStateStatus) => void>();
  const readNativeForegroundState = vi.fn<() => Promise<NativeForegroundState | null>>(async () => null);
  const log = vi.fn<(event: string, data?: Record<string, unknown>) => void>();

  const controller = createAppForegroundStateController({
    getRawState: () => rawState,
    addRawListener: (listener) => {
      rawListeners.add(listener);
      return { remove: () => rawListeners.delete(listener) };
    },
    readNativeForegroundState,
    log,
  });

  const emitRaw = (next: AppStateStatus) => {
    rawState = next;
    for (const listener of [...rawListeners]) {
      listener(next);
    }
  };

  return {
    controller,
    readNativeForegroundState,
    log,
    setRawOnly: (next: AppStateStatus) => { rawState = next; },
    emitRaw,
  };
}

describe('appForegroundState reconciliation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['active application state with no window scene attached', { appState: 'active', windowSceneState: 'none', hasVisibleWindow: false, hasKeyWindow: false }, true],
    ['foregroundActive UIWindowScene even when UIApplication lags in background', { appState: 'background', windowSceneState: 'foregroundActive', hasVisibleWindow: true, hasKeyWindow: true }, true],
    ['backgrounded UIWindowScene even if legacy UIApplication.applicationState still lags active', { appState: 'active', windowSceneState: 'background', hasVisibleWindow: true, hasKeyWindow: true }, false],
    ['background scene keeping visible key window (normal iOS backgrounded app)', { appState: 'background', windowSceneState: 'background', hasVisibleWindow: true, hasKeyWindow: true }, false],
    ['foregroundInactive scene', { appState: 'background', windowSceneState: 'foregroundInactive', hasVisibleWindow: true, hasKeyWindow: true }, false],
    ['headless background launch (no UIWindowScene)', { appState: 'background', windowSceneState: 'none', hasVisibleWindow: false, hasKeyWindow: false }, false],
    ['old native binary (null snapshot)', null, false],
  ] as const)('classifies passive native foreground proof safely: %s', (_label, snapshot, expected) => {
    expect(isNativeForegroundActive(snapshot as NativeForegroundState | null)).toBe(expected);
  });

  it('reconciles a stuck background launch to active immediately when native UIWindowScene is foregroundActive', async () => {
    const f = createFixture('background');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));

    f.readNativeForegroundState.mockResolvedValueOnce({
      appState: 'background',
      windowSceneState: 'foregroundActive',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    });

    const reconciled = await f.controller.reconcileFromNative('device-link-init', { force: true });
    expect(reconciled).toBe(true);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(seen).toEqual(['active']);
    expect(f.log).toHaveBeenCalledWith(
      'app state reconciled',
      expect.objectContaining({
        source: 'native:device-link-init',
        rawAppState: 'background',
        windowSceneState: 'foregroundActive',
      }),
    );

    sub.remove();
    f.controller.dispose();
  });

  const foreground: NativeForegroundState = {
    appState: 'background', windowSceneState: 'foregroundActive', hasVisibleWindow: true, hasKeyWindow: true,
  };

  it.each(['network', 'touch', 'watchdog'])('rejects a stale %s snapshot before the next watchdog tick', async (source) => {
    const f = createFixture();
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribeScene(state => seen.push(state));
    const pending = Promise.withResolvers<NativeForegroundState | null>();
    if (source === 'watchdog') {
      f.readNativeForegroundState.mockResolvedValueOnce({ ...foreground, appState: 'active', windowSceneState: 'none' });
      await f.controller.reconcileFromNative('device-link-init');
    }
    f.readNativeForegroundState.mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ ...foreground, windowSceneState: 'background' });
    if (source === 'network') void f.controller.reconcileFromNative('network-path');
    if (source === 'touch') f.controller.noteUserForegroundInteraction('touch');
    if (source === 'watchdog') await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);
    vi.setSystemTime(Date.now() + RECONCILED_SUSPENSION_GAP_MS + 1);
    pending.resolve(foreground);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).not.toContain('active');
    expect(f.controller.getSceneState()).toBe('background');
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(source === 'watchdog' ? 3 : 2);
    sub.remove();
    f.controller.dispose();
  });

  it('accepts only a fresh foreground recheck and bounds consecutive stale probes', async () => {
    const f = createFixture();
    const stale = async () => {
      vi.setSystemTime(Date.now() + RECONCILED_SUSPENSION_GAP_MS + 1);
      return foreground;
    };
    f.readNativeForegroundState.mockImplementationOnce(stale).mockImplementationOnce(stale);
    expect(await f.controller.reconcileFromNative('network-path')).toBe(false);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(2);
    expect(f.controller.getSceneState()).toBe('background');
    f.readNativeForegroundState.mockImplementationOnce(stale).mockResolvedValueOnce(foreground);
    expect(await f.controller.reconcileFromNative('network-path')).toBe(true);
    expect(f.controller.getSceneState()).toBe('active');
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(4);
    f.controller.dispose();
  });

  it('requires a foreground scene for guarded recovery and reports its loss only once', async () => {
    const f = createFixture();
    const states: AppStateStatus[] = [];
    const sub = f.controller.subscribeScene((state) => states.push(state));
    const snapshot: NativeForegroundState = {
      appState: 'active', windowSceneState: 'none', hasVisibleWindow: false, hasKeyWindow: false,
    };
    f.readNativeForegroundState.mockResolvedValue(snapshot);
    expect(await f.controller.reconcileFromNative('device-link-init')).toBe(true);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(f.controller.getSceneState()).toBe('background');
    expect(states).toEqual([]);
    for (const windowSceneState of ['foregroundActive', 'foregroundActive', 'foregroundInactive', 'background'] as const) {
      f.readNativeForegroundState.mockResolvedValue({ ...snapshot, windowSceneState });
      await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);
    }
    expect(states).toEqual(['active', 'inactive', 'background']);
    expect(f.controller.getSceneState()).toBe('background');
    sub.remove();
    f.emitRaw('active');
    expect(states).toHaveLength(3);
    f.controller.dispose();
  });

  it.each(['touch', 'network'])('discards late scene proof after another background event during %s recovery', async (source) => {
    const f = createFixture();
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribeScene((state) => seen.push(state));
    const pending = Promise.withResolvers<NativeForegroundState | null>();
    f.readNativeForegroundState.mockReturnValueOnce(pending.promise);
    if (source === 'touch') expect(f.controller.noteUserForegroundInteraction('touch')).toBe(true);
    else void f.controller.reconcileFromNative('network-path');
    expect(f.controller.getSceneState()).toBe('background');
    f.emitRaw('background');
    pending.resolve({
      appState: 'background', windowSceneState: 'foregroundActive', hasVisibleWindow: true, hasKeyWindow: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['background']);
    expect(f.controller.getSceneState()).toBe('background');
    sub.remove();
    f.controller.dispose();
  });

  it('does not falsely wake a real background launch and throttles repeated passive probes', async () => {
    const f = createFixture('background');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));

    f.readNativeForegroundState.mockResolvedValue({
      appState: 'background',
      windowSceneState: 'background',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    });

    expect(await f.controller.reconcileFromNative('network-path')).toBe(false);
    expect(await f.controller.reconcileFromNative('network-path')).toBe(false);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(NATIVE_PROBE_THROTTLE_MS);
    expect(await f.controller.reconcileFromNative('network-path')).toBe(false);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(2);
    expect(f.controller.getEffectiveState()).toBe('background');
    expect(seen).toEqual([]);

    sub.remove();
    f.controller.dispose();
  });

  it('recovers a stopped backgroundConnection on human touch (old binary without native probe) and stops again on real background exit', async () => {
    const f = createFixture('background');
    const stop = vi.fn();
    const connect = vi.fn();
    const lifecycle = createBackgroundConnection({
      isBackground: () => f.controller.getEffectiveState() === 'background',
      releaseTopics: () => [],
      stop,
      connect,
      graceMs: 2_500,
      releaseWaitMs: 1_000,
      suspendMs: 10_000,
    });
    const sub = f.controller.subscribe((next) => {
      if (next === 'active') lifecycle.active();
      if (next === 'background') lifecycle.background();
    });

    lifecycle.background();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();

    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(true);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenLastCalledWith('active');

    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);

    f.emitRaw('inactive');
    f.emitRaw('background');
    expect(f.controller.getEffectiveState()).toBe('background');
    expect(f.controller.isReconciledActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(stop).toHaveBeenCalledTimes(2);

    sub.remove();
    lifecycle.dispose();
    f.controller.dispose();
  });

  it('ignores stale touches arriving right after a real foreground-to-background transition', () => {
    const f = createFixture('active');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));

    f.emitRaw('inactive');
    f.emitRaw('background');
    seen.length = 0;

    vi.advanceTimersByTime(BACKGROUND_TOUCH_SETTLE_MS - 1);
    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(false);
    expect(f.controller.getEffectiveState()).toBe('background');
    expect(seen).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(true);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(seen).toEqual(['active']);

    sub.remove();
    f.controller.dispose();
  });

  it('stops device-link when the native scene moves to background while JS keeps running', async () => {
    const f = createFixture('background');
    const stop = vi.fn();
    const lifecycle = createBackgroundConnection({
      isBackground: () => f.controller.getEffectiveState() === 'background',
      releaseTopics: () => [],
      stop,
      connect: vi.fn(),
      graceMs: 2_500,
      releaseWaitMs: 1_000,
      suspendMs: 10_000,
    });
    const sub = f.controller.subscribe((next) => {
      if (next === 'active') lifecycle.active();
      if (next === 'background') lifecycle.background();
    });
    const foreground: NativeForegroundState = {
      appState: 'background',
      windowSceneState: 'foregroundActive',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    };
    f.readNativeForegroundState.mockResolvedValue(foreground);
    expect(await f.controller.reconcileFromNative('device-link-init')).toBe(true);
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(stop).not.toHaveBeenCalled();

    f.readNativeForegroundState.mockResolvedValue({ ...foreground, windowSceneState: 'background' });
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);
    expect(f.controller.getEffectiveState()).toBe('background');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(stop).toHaveBeenCalledTimes(1);

    const probes = f.readNativeForegroundState.mock.calls.length;
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(probes);
    sub.remove();
    lifecycle.dispose();
    f.controller.dispose();
  });

  it('revokes a touch override when its immediate native snapshot confirms background', async () => {
    const f = createFixture('background');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));
    f.readNativeForegroundState.mockResolvedValue({
      appState: 'active',
      windowSceneState: 'background',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    });

    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.controller.getEffectiveState()).toBe('background');
    expect(seen).toEqual(['active', 'background']);
    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(false);

    sub.remove();
    f.controller.dispose();
  });

  it('expires touch-reconciled foreground state after OS process suspension without leaving background connections alive', async () => {
    const f = createFixture('background');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));

    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(true);
    expect(seen).toEqual(['active']);

    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS * 6);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(seen).toEqual(['active']);

    vi.setSystemTime(Date.now() + RECONCILED_SUSPENSION_GAP_MS + 5_000);
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);

    expect(f.controller.isReconciledActive()).toBe(false);
    expect(f.controller.getEffectiveState()).toBe('background');
    expect(seen).toEqual(['active', 'background']);
    expect(f.log).toHaveBeenCalledWith(
      'app state reconciliation expired',
      expect.objectContaining({ reason: 'suspended' }),
    );

    sub.remove();
    f.controller.dispose();
  });

  it.each([
    ['unavailable', false, false],
    ['stale foreground', true, false],
    ['fresh foreground', true, true],
  ] as const)('rechecks suspension observed during an in-flight watchdog probe: %s', async (_label, before, after) => {
    const f = createFixture('background');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));
    const pending = Promise.withResolvers<NativeForegroundState | null>();
    const foreground: NativeForegroundState = {
      appState: 'background',
      windowSceneState: 'foregroundActive',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    };
    f.readNativeForegroundState
      .mockResolvedValueOnce(foreground)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(after ? foreground : null);

    expect(await f.controller.reconcileFromNative('device-link-init')).toBe(true);
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + RECONCILED_SUSPENSION_GAP_MS);
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS * 2);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(2);

    pending.resolve(before ? foreground : null);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.readNativeForegroundState).toHaveBeenCalledTimes(3);
    expect(f.controller.getEffectiveState()).toBe(after ? 'active' : 'background');
    expect(seen).toEqual(after ? ['active'] : ['active', 'background']);

    sub.remove();
    f.controller.dispose();
  });

  it('keeps reconciled state after a wall-clock jump if native probe confirms UIWindowScene is still foregroundActive', async () => {
    const f = createFixture('background');
    const seen: AppStateStatus[] = [];
    const sub = f.controller.subscribe((next) => seen.push(next));

    f.readNativeForegroundState.mockResolvedValue({
      appState: 'background',
      windowSceneState: 'foregroundActive',
      hasVisibleWindow: true,
      hasKeyWindow: true,
    });

    expect(f.controller.noteUserForegroundInteraction('touch')).toBe(true);
    await Promise.resolve();

    vi.setSystemTime(Date.now() + RECONCILED_SUSPENSION_GAP_MS + 5_000);
    await vi.advanceTimersByTimeAsync(RECONCILED_WATCHDOG_INTERVAL_MS);

    expect(f.controller.isReconciledActive()).toBe(true);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(seen).toEqual(['active']);

    sub.remove();
    f.controller.dispose();
  });
});
