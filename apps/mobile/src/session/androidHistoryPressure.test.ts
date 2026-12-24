import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  os: 'android',
  appState: 'active',
  native: null as Record<string, unknown> | null,
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return env.os;
    },
  },
  AppState: {
    get currentState() {
      return env.appState;
    },
  },
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'CindyHistoryPressure' ? env.native : null),
}));

vi.mock('@/debug/runtimePressure', () => ({ readHeapContext: () => ({}) }));

import { observeAndroidHistoryPressure } from './androidHistoryPressure';
import { createHistoryPressureMonitor } from './historyMemoryPressure';

describe('observeAndroidHistoryPressure', () => {
  beforeEach(() => {
    env.os = 'android';
    env.appState = 'active';
    env.native = null;
  });

  it('returns undefined on non-Android platforms or when the native module is absent', () => {
    env.os = 'ios';
    expect(observeAndroidHistoryPressure(vi.fn(), vi.fn())).toBeUndefined();
    env.os = 'android';
    expect(observeAndroidHistoryPressure(vi.fn(), vi.fn())).toBeUndefined();
  });

  it('gracefully degrades to background-only trimming on older native builds without consumeForegroundTrim', () => {
    const listeners = new Map<string, (event: { id: number }) => void>();
    const removed: string[] = [];
    const consumeTrim = vi.fn(() => true);
    env.native = {
      addListener: vi.fn((name: string, listener: (event: { id: number }) => void) => {
        listeners.set(name, listener);
        return { remove: () => removed.push(name) };
      }),
      consumeTrim,
    };
    const trim = vi.fn();
    const trimForeground = vi.fn();
    const handle = observeAndroidHistoryPressure(trim, trimForeground);

    expect(handle).toBeDefined();
    expect([...listeners.keys()]).toEqual(['onHistoryTrim']);

    env.appState = 'background';
    listeners.get('onHistoryTrim')?.({ id: 7 });
    expect(consumeTrim).toHaveBeenCalledExactlyOnceWith(7);
    expect(trim).toHaveBeenCalledTimes(1);
    expect(trimForeground).not.toHaveBeenCalled();

    handle?.remove();
    expect(removed).toEqual(['onHistoryTrim']);
  });

  it('handles foreground critical events independently from background trim and drops stale cross-state events', () => {
    const listeners = new Map<string, (event: { id: number }) => void>();
    const removed: string[] = [];
    const consumeTrim = vi.fn(() => true);
    const consumeForegroundTrim = vi.fn(() => true);
    env.native = {
      addListener: vi.fn((name: string, listener: (event: { id: number }) => void) => {
        listeners.set(name, listener);
        return { remove: () => removed.push(name) };
      }),
      consumeTrim,
      consumeForegroundTrim,
    };
    const trim = vi.fn();
    const trimForeground = vi.fn();
    const handle = observeAndroidHistoryPressure(trim, trimForeground)!;

    expect([...listeners.keys()].sort()).toEqual(['onForegroundMemoryCritical', 'onHistoryTrim']);

    listeners.get('onForegroundMemoryCritical')?.({ id: 1 });
    expect(consumeForegroundTrim).toHaveBeenCalledExactlyOnceWith(1);
    expect(trimForeground).toHaveBeenCalledTimes(1);
    expect(trim).not.toHaveBeenCalled();

    consumeForegroundTrim.mockReturnValueOnce(false);
    listeners.get('onForegroundMemoryCritical')?.({ id: 2 });
    expect(trimForeground).toHaveBeenCalledTimes(1);

    env.appState = 'inactive';
    listeners.get('onForegroundMemoryCritical')?.({ id: 3 });
    expect(trimForeground).toHaveBeenCalledTimes(1);
    env.appState = 'background';
    handle.sync('background');
    env.appState = 'active';
    handle.sync('active');
    expect(consumeForegroundTrim).toHaveBeenCalledTimes(2);
    expect(trimForeground).toHaveBeenCalledTimes(1);

    env.appState = 'inactive';
    listeners.get('onForegroundMemoryCritical')?.({ id: 4 });
    handle.sync('inactive');
    expect(trimForeground).toHaveBeenCalledTimes(1);
    env.appState = 'active';
    handle.sync('active');
    expect(consumeForegroundTrim).toHaveBeenLastCalledWith(4);
    expect(trimForeground).toHaveBeenCalledTimes(2);

    handle.remove();
    expect(removed.sort()).toEqual(['onForegroundMemoryCritical', 'onHistoryTrim']);
    listeners.get('onForegroundMemoryCritical')?.({ id: 5 });
    expect(consumeForegroundTrim).toHaveBeenCalledTimes(3);
    expect(trimForeground).toHaveBeenCalledTimes(2);
  });

  it('reuses the single monitor.trim entry point and shares cooldown across foreground critical, background trim, and heap sampling', () => {
    const listeners = new Map<string, (event: { id: number }) => void>();
    const consumeTrim = vi.fn(() => true);
    const consumeForegroundTrim = vi.fn(() => true);
    env.native = {
      addListener: vi.fn((name: string, listener: (event: { id: number }) => void) => {
        listeners.set(name, listener);
        return { remove: vi.fn() };
      }),
      consumeTrim,
      consumeForegroundTrim,
    };

    let now = 0;
    const release = vi.fn(() => ({ messageCacheMiBTotal: 4, evictedCount: 1 }));
    const monitor = createHistoryPressureMonitor(release, () => ({ usedMb: 1600, heapMb: 1700 }), () => now);
    const handle = observeAndroidHistoryPressure(monitor.trim)!;

    listeners.get('onForegroundMemoryCritical')?.({ id: 1 });
    expect(consumeForegroundTrim).toHaveBeenCalledExactlyOnceWith(1);
    expect(release).toHaveBeenCalledTimes(1);

    now = 30_000;
    monitor.sample();
    env.appState = 'background';
    handle.sync('background');
    listeners.get('onHistoryTrim')?.({ id: 2 });
    expect(consumeTrim).toHaveBeenCalledExactlyOnceWith(2);
    expect(release).toHaveBeenCalledTimes(1);

    now = 300_000;
    env.appState = 'active';
    handle.sync('active');
    listeners.get('onForegroundMemoryCritical')?.({ id: 3 });
    expect(consumeForegroundTrim).toHaveBeenLastCalledWith(3);
    expect(release).toHaveBeenCalledTimes(2);

    handle.remove();
  });
});
