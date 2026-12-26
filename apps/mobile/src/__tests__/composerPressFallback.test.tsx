// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  COMPOSER_PRESS_FALLBACK_DELAY_MS,
  useComposerPressFallback,
  type ComposerPressFallback,
} from '@/session/composerPressFallback';

const app = vi.hoisted(() => ({
  state: 'active' as 'active' | 'background',
  changeListeners: new Set<(state: 'active' | 'background') => void>(),
  blurListeners: new Set<() => void>(),
}));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return app.state; },
    addEventListener(event: 'change' | 'blur', listener: (state: 'active' | 'background') => void) {
      if (event === 'blur') {
        const blur = () => listener(app.state);
        app.blurListeners.add(blur);
        return { remove: () => app.blurListeners.delete(blur) };
      }
      app.changeListeners.add(listener);
      return { remove: () => app.changeListeners.delete(listener) };
    },
  },
}));
function activityChanged(state: typeof app.state) {
  app.state = state;
  for (const listener of [...app.changeListeners]) listener(state);
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
beforeEach(() => { app.state = 'active'; vi.useFakeTimers(); });
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  expect(app.changeListeners.size).toBe(0);
  expect(app.blurListeners.size).toBe(0);
});

function renderFallback(options: { enabled?: boolean; onPress?: () => void } = {}) {
  const onPress = options.onPress ?? vi.fn();
  let api: ComposerPressFallback | null = null;
  function Probe({ enabled }: { enabled: boolean }) {
    api = useComposerPressFallback({ enabled, onPress });
    return null;
  }
  const container = document.createElement('div');
  root = createRoot(container);
  act(() => root!.render(createElement(Probe, { enabled: options.enabled !== false })));
  return {
    onPress,
    api: () => api!,
    rerender: (enabled: boolean) => act(() => root!.render(createElement(Probe, { enabled }))),
  };
}

it('fires the action once when the press is released normally', () => {
  const { onPress, api } = renderFallback();
  act(() => {
    api().beginPress(10, 20);
    api().finishPress();
  });
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS * 2); });
  expect(onPress).not.toHaveBeenCalled();
});

it('fires the action after the grace period when the release never arrives', () => {
  const { onPress, api } = renderFallback();
  act(() => { api().beginPress(10, 20); });
  expect(onPress).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS); });
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('does not fire after the user drags away from the button', () => {
  const { onPress, api } = renderFallback();
  act(() => { api().beginPress(10, 20); });
  act(() => { api().movePress(10, 80); });
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS * 2); });
  expect(onPress).not.toHaveBeenCalled();
});

it('keeps a small finger drift inside the tolerance', () => {
  const { onPress, api } = renderFallback();
  act(() => { api().beginPress(10, 20); });
  act(() => { api().movePress(12, 24); });
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS); });
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('never fires when the fallback is disabled', () => {
  const { onPress, api } = renderFallback({ enabled: false });
  act(() => { api().beginPress(10, 20); });
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS * 2); });
  expect(onPress).not.toHaveBeenCalled();
});

it('cancels the pending fallback when the control becomes disabled mid-press', () => {
  const { onPress, api, rerender } = renderFallback({ enabled: true });
  act(() => { api().beginPress(10, 20); });
  rerender(false);
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS * 2); });
  expect(onPress).not.toHaveBeenCalled();
});

it('reports that the fallback already ran so the release does not fire twice', () => {
  const { onPress, api } = renderFallback();
  act(() => { api().beginPress(10, 20); });
  act(() => { vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS); });
  expect(onPress).toHaveBeenCalledTimes(1);
  let alreadyFired = false;
  act(() => { alreadyFired = api().finishPress(); });
  expect(alreadyFired).toBe(true);
  expect(onPress).toHaveBeenCalledTimes(1);
});


it('does not replay a press from a paused Activity after returning to the same foreground screen', () => {
  const { onPress, api } = renderFallback();
  act(() => {
    api().beginPress(10, 20);
    activityChanged('background');
    activityChanged('active');
    vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS);
  });
  expect(onPress).not.toHaveBeenCalled();

  act(() => {
    api().beginPress(12, 22);
    vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS);
  });
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('does not fire while the Activity is already in the background', () => {
  const { onPress, api } = renderFallback();
  act(() => {
    activityChanged('background');
    api().beginPress(10, 20);
    vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS);
  });
  expect(onPress).not.toHaveBeenCalled();
});

it('keeps the foreground fallback when a keyboard takes window focus without pausing the Activity', () => {
  const { onPress, api } = renderFallback();
  act(() => {
    api().beginPress(10, 20);
    for (const listener of [...app.blurListeners]) listener();
    vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS);
  });
  expect(app.state).toBe('active');
  expect(onPress).toHaveBeenCalledTimes(1);
  expect(api().finishPress()).toBe(true);
});

it('preserves whether a foreground fallback had already fired if native completion follows an Activity transition', () => {
  const { onPress, api } = renderFallback();
  act(() => {
    api().beginPress(10, 20);
    vi.advanceTimersByTime(COMPOSER_PRESS_FALLBACK_DELAY_MS);
    activityChanged('background');
    activityChanged('active');
  });
  expect(app.changeListeners.size).toBe(0);
  expect(api().finishPress()).toBe(true);
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('releases the pending Activity listener upon a normal press, disable, and replacement press', () => {
  const { api, rerender } = renderFallback();
  act(() => {
    api().beginPress(10, 20);
    api().beginPress(12, 22);
  });
  expect(app.changeListeners.size).toBe(1);
  act(() => { expect(api().finishPress()).toBe(false); });
  expect(app.changeListeners.size).toBe(0);
  act(() => api().beginPress(10, 20));
  expect(app.changeListeners.size).toBe(1);
  rerender(false);
  expect(app.changeListeners.size).toBe(0);
});
