// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WindowNavigationGestureEvent } from '../../../shared/navigationGestures';
import { SwipeNavigationIndicator } from '../../components/layout/SwipeNavigationIndicator';
import { useHorizontalSwipeNavigation } from '../useHorizontalSwipeNavigation';

const lockMocks = vi.hoisted(() => ({
  locked: false,
}));

vi.mock('@/lib/appInteractionLock', () => ({
  isAppInteractionLocked: () => lockMocks.locked,
}));

function Harness(props: {
  canBack: boolean;
  canForward: boolean;
  goBack: () => boolean;
  goForward: () => boolean;
}) {
  const indicator = useHorizontalSwipeNavigation(props);
  return <SwipeNavigationIndicator state={indicator} scope="window" />;
}

describe('useHorizontalSwipeNavigation + SwipeNavigationIndicator', () => {
  let nativeHandler: ((event: WindowNavigationGestureEvent) => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    lockMocks.locked = false;
    nativeHandler = null;
    vi.stubGlobal('electronAPI', {
      onWindowNavigationGesture: (cb: (event: WindowNavigationGestureEvent) => void) => {
        nativeHandler = cb;
        return () => {
          nativeHandler = null;
        };
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows edge pill indicator during two-finger swipe and triggers goBack on release', () => {
    const goBack = vi.fn(() => true);
    const goForward = vi.fn(() => true);
    render(<Harness canBack canForward goBack={goBack} goForward={goForward} />);

    act(() => {
      nativeHandler?.({ type: 'scroll-begin' });
      window.dispatchEvent(new WheelEvent('wheel', { deltaX: -25, deltaY: 0, bubbles: true }));
      vi.advanceTimersByTime(16);
      window.dispatchEvent(new WheelEvent('wheel', { deltaX: -25, deltaY: 0, bubbles: true }));
    });

    const indicator = screen.getByTestId('swipe-navigation-indicator');
    expect(indicator.getAttribute('data-direction')).toBe('back');
    expect(indicator.getAttribute('data-ready')).toBe('false');
    expect(goBack).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(16);
      window.dispatchEvent(new WheelEvent('wheel', { deltaX: -25, deltaY: 0, bubbles: true }));
      vi.advanceTimersByTime(16);
      window.dispatchEvent(new WheelEvent('wheel', { deltaX: -30, deltaY: 0, bubbles: true }));
    });
    expect(screen.getByTestId('swipe-navigation-indicator').getAttribute('data-ready')).toBe('true');
    expect(goBack).not.toHaveBeenCalled();

    act(() => {
      nativeHandler?.({ type: 'scroll-end', reason: 'fling' });
    });
    expect(goBack).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('swipe-navigation-indicator')).toBeNull();
  });

  it('cancels swipe navigation when a shortcut or paste fires concurrently', () => {
    const goBack = vi.fn(() => true);
    const goForward = vi.fn(() => true);
    render(<Harness canBack canForward goBack={goBack} goForward={goForward} />);

    act(() => {
      nativeHandler?.({ type: 'scroll-begin', exact: true });
      for (let i = 0; i < 4; i += 1) {
        window.dispatchEvent(new WheelEvent('wheel', { deltaX: -28, deltaY: 0, bubbles: true }));
        vi.advanceTimersByTime(16);
      }
    });
    expect(screen.getByTestId('swipe-navigation-indicator').getAttribute('data-ready')).toBe('true');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true, bubbles: true }));
      window.dispatchEvent(new Event('paste', { bubbles: true }));
      nativeHandler?.({ type: 'scroll-end', reason: 'end', exact: true });
      vi.advanceTimersByTime(32);
    });

    expect(goBack).not.toHaveBeenCalled();
    expect(screen.queryByTestId('swipe-navigation-indicator')).toBeNull();
  });

  it('does not trigger host swipe navigation from inside data-swipe-nav-ignore subtrees', () => {
    const goBack = vi.fn(() => true);
    const goForward = vi.fn(() => true);
    render(<Harness canBack canForward goBack={goBack} goForward={goForward} />);

    const browserSlot = document.createElement('div');
    browserSlot.setAttribute('data-swipe-nav-ignore', '');
    const overlay = document.createElement('div');
    browserSlot.appendChild(overlay);
    document.body.appendChild(browserSlot);

    try {
      act(() => {
        nativeHandler?.({ type: 'scroll-begin', exact: true });
        for (let i = 0; i < 4; i += 1) {
          overlay.dispatchEvent(new WheelEvent('wheel', { deltaX: -30, deltaY: 0, bubbles: true }));
          vi.advanceTimersByTime(16);
        }
        nativeHandler?.({ type: 'scroll-end', reason: 'end', exact: true });
        vi.advanceTimersByTime(32);
      });
      expect(screen.queryByTestId('swipe-navigation-indicator')).toBeNull();
      expect(goBack).not.toHaveBeenCalled();
    } finally {
      browserSlot.remove();
    }
  });

  it('deduplicates Windows/Linux app-command and mouseup side-button within 120ms', () => {
    const goBack = vi.fn(() => true);
    const goForward = vi.fn(() => true);
    render(<Harness canBack canForward goBack={goBack} goForward={goForward} />);

    act(() => {
      nativeHandler?.({ type: 'navigate', direction: 'back', source: 'app-command' });
      window.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true }));
    });
    expect(goBack).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(150);
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { button: 4, bubbles: true, cancelable: true }));
    });
    expect(goForward).toHaveBeenCalledTimes(1);
  });

  it('handles BrowserBack/BrowserForward hardware keys and respects app interaction lock', () => {
    const goBack = vi.fn(() => true);
    const goForward = vi.fn(() => true);
    render(<Harness canBack canForward goBack={goBack} goForward={goForward} />);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'BrowserBack', bubbles: true, cancelable: true }));
    });
    expect(goBack).toHaveBeenCalledTimes(1);

    lockMocks.locked = true;
    vi.advanceTimersByTime(200);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'BrowserForward', bubbles: true, cancelable: true }));
      nativeHandler?.({ type: 'navigate', direction: 'forward', source: 'swipe' });
    });
    expect(goForward).not.toHaveBeenCalled();
  });
});
