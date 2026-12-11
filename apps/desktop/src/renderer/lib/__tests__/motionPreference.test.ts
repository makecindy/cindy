// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettings } from '../../../shared/appearanceSettings';
import { useReducedMotion } from '../../hooks/useReducedMotion';
import {
  applyMotionPreference,
  getMotionPreference,
  installMotionPreferenceRuntime,
} from '../motionPreference';

interface FakeMediaController {
  setSystemReduced: (next: boolean) => void;
  nativeListenerCount: () => number;
  matchMedia: (query: string) => MediaQueryList;
}

function createFakeMatchMedia(initialReduced: boolean): FakeMediaController {
  let systemReduced = initialReduced;
  const nativeListeners = new Set<{ query: string; cb: (ev: MediaQueryListEvent) => void }>();

  const matchesFor = (query: string): boolean => {
    if (query.includes('prefers-reduced-motion: reduce')) return systemReduced;
    if (query.includes('prefers-reduced-motion: no-preference')) return !systemReduced;
    if (query.includes('prefers-color-scheme: dark')) return true;
    return false;
  };

  const matchMedia = (query: string): MediaQueryList => {
    const entries = new Map<EventListenerOrEventListenerObject, { query: string; cb: (ev: MediaQueryListEvent) => void }>();
    return {
      media: query,
      get matches() {
        return matchesFor(query);
      },
      onchange: null,
      addEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (type !== 'change' || !listener) return;
        const cb = (ev: MediaQueryListEvent) => {
          if (typeof listener === 'function') listener(ev);
          else listener.handleEvent(ev);
        };
        const entry = { query, cb };
        entries.set(listener, entry);
        nativeListeners.add(entry);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null) {
        if (type !== 'change' || !listener) return;
        const entry = entries.get(listener);
        if (entry) {
          entries.delete(listener);
          nativeListeners.delete(entry);
        }
      },
      addListener(listener) {
        if (listener) this.addEventListener('change', listener as EventListener);
      },
      removeListener(listener) {
        if (listener) this.removeEventListener('change', listener as EventListener);
      },
      dispatchEvent: () => true,
    };
  };

  return {
    matchMedia,
    nativeListenerCount: () => nativeListeners.size,
    setSystemReduced: (next: boolean) => {
      systemReduced = next;
      for (const entry of [...nativeListeners]) {
        entry.cb({ type: 'change', media: entry.query, matches: matchesFor(entry.query) } as MediaQueryListEvent);
      }
    },
  };
}

describe('motionPreference runtime', () => {
  let disposeRuntime: (() => void) | undefined;
  let originalMatchMedia: typeof window.matchMedia;

  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    applyMotionPreference('system');
  });

  afterEach(() => {
    disposeRuntime?.();
    disposeRuntime = undefined;
    applyMotionPreference('system');
    window.matchMedia = originalMatchMedia;
  });

  it('overrides prefers-reduced-motion media queries when set to always or reduce', () => {
    const fake = createFakeMatchMedia(true);
    window.matchMedia = fake.matchMedia;
    let onChanged: ((settings: AppearanceSettings) => void) | undefined;

    disposeRuntime = installMotionPreferenceRuntime({
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'always' }),
      onChanged: (cb) => {
        onChanged = cb;
        return () => {
          onChanged = undefined;
        };
      },
    });

    expect(getMotionPreference()).toBe('always');
    expect(document.documentElement.dataset.motionPreference).toBe('always');
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(false);
    expect(window.matchMedia('(prefers-reduced-motion: no-preference)').matches).toBe(true);
    expect(window.matchMedia('(prefers-color-scheme: dark)').matches).toBe(true);
    expect(fake.nativeListenerCount()).toBe(0);

    onChanged?.({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'system' });
    expect(document.documentElement.dataset.motionPreference).toBeUndefined();
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    expect(window.matchMedia('(prefers-reduced-motion: no-preference)').matches).toBe(false);

    fake.setSystemReduced(false);
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(false);

    onChanged?.({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'reduce' });
    expect(document.documentElement.dataset.motionPreference).toBe('reduce');
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
    expect(window.matchMedia('(prefers-reduced-motion: no-preference)').matches).toBe(false);
  });

  it('notifies useReducedMotion live and cleans up native listeners on unmount', () => {
    const fake = createFakeMatchMedia(true);
    window.matchMedia = fake.matchMedia;

    disposeRuntime = installMotionPreferenceRuntime({
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'system' }),
    });

    const { result, unmount } = renderHook(() => useReducedMotion());
    expect(result.current).toBe(true);
    expect(fake.nativeListenerCount()).toBe(1);

    act(() => {
      applyMotionPreference('always');
    });
    expect(result.current).toBe(false);

    act(() => {
      fake.setSystemReduced(false);
      applyMotionPreference('reduce');
    });
    expect(result.current).toBe(true);

    act(() => {
      applyMotionPreference('system');
    });
    expect(result.current).toBe(false);

    unmount();
    expect(fake.nativeListenerCount()).toBe(0);
  });

  it('supports once listeners and suppresses redundant change events when effective value stays equal', () => {
    const fake = createFakeMatchMedia(true);
    window.matchMedia = fake.matchMedia;

    disposeRuntime = installMotionPreferenceRuntime({
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'always' }),
    });

    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = vi.fn();
    const onOnce = vi.fn();
    mql.addEventListener('change', onChange);
    mql.addEventListener('change', onOnce, { once: true });

    fake.setSystemReduced(false);
    expect(onChange).not.toHaveBeenCalled();

    applyMotionPreference('reduce');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ matches: true });
    expect(onOnce).toHaveBeenCalledTimes(1);

    applyMotionPreference('always');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1]?.[0]).toMatchObject({ matches: false });
    expect(onOnce).toHaveBeenCalledTimes(1);

    mql.removeEventListener('change', onChange);
    expect(fake.nativeListenerCount()).toBe(0);
  });

  it('supports AbortSignal listeners and detaches native subscriptions on abort', () => {
    const fake = createFakeMatchMedia(true);
    window.matchMedia = fake.matchMedia;

    disposeRuntime = installMotionPreferenceRuntime({
      getSync: () => ({ ...DEFAULT_APPEARANCE_SETTINGS, motionPreference: 'system' }),
    });

    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const preAborted = new AbortController();
    preAborted.abort();
    const skipped = vi.fn();
    mql.addEventListener('change', skipped, { signal: preAborted.signal });
    expect(fake.nativeListenerCount()).toBe(0);

    const controller = new AbortController();
    const active = vi.fn();
    mql.addEventListener('change', active, { signal: controller.signal });
    expect(fake.nativeListenerCount()).toBe(1);

    applyMotionPreference('always');
    expect(active).toHaveBeenCalledTimes(1);
    expect(skipped).not.toHaveBeenCalled();

    controller.abort();
    expect(fake.nativeListenerCount()).toBe(0);

    applyMotionPreference('reduce');
    expect(active).toHaveBeenCalledTimes(1);
  });
});
