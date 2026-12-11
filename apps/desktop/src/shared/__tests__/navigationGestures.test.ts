// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createHorizontalSwipeGesture,
  isHorizontalSwipeBlockedByTarget,
  parseGuestBrowserSwipeMessage,
  parseGuestScrollLifecycleEvent,
  parseWindowNavigationGestureEvent,
  type HorizontalSwipeWheelInput,
  type SwipeIndicatorState,
} from '../navigationGestures';

function wheel(
  deltaX: number,
  deltaY = 0,
  overrides: Partial<HorizontalSwipeWheelInput> = {},
): HorizontalSwipeWheelInput {
  return {
    deltaX,
    deltaY,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    buttons: 0,
    target: document.body,
    ...overrides,
  };
}

describe('createHorizontalSwipeGesture', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('arms at threshold without mid-swipe jump, commits on flick release, and swallows momentum', () => {
    const progressEvents: SwipeIndicatorState[] = [];
    const onEnd = vi.fn();
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress: (state) => progressEvents.push(state),
      onEnd,
      onTrigger,
    });

    gesture.onWheel(wheel(-24));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-26));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    expect(progressEvents.at(-1)).toEqual({
      direction: 'back',
      progress: 1,
      ready: true,
    });
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onWheel(wheel(-20));
    gesture.onWheel(wheel(-14));
    gesture.onWheel(wheel(-9));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith('back');
    expect(onEnd).toHaveBeenCalledTimes(1);

    gesture.onWheel(wheel(-8));
    gesture.onWheel(wheel(-5));
    gesture.onWheel(wheel(-2));
    gesture.onScrollEnd('end');
    expect(onTrigger).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(250);
    gesture.onScrollBegin();
    gesture.onWheel(wheel(28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(28));
    gesture.onScrollEnd('end');
    expect(onTrigger).toHaveBeenNthCalledWith(2, 'forward');

    gesture.dispose();
  });

  it('cancels when user pulls back below threshold after arming', () => {
    const progressEvents: SwipeIndicatorState[] = [];
    const onEnd = vi.fn();
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress: (state) => progressEvents.push(state),
      onEnd,
      onTrigger,
    });

    gesture.onScrollBegin();
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    expect(progressEvents.at(-1)?.ready).toBe(true);

    gesture.onWheel(wheel(-24));
    gesture.onWheel(wheel(-16));
    gesture.onWheel(wheel(-8));
    vi.advanceTimersByTime(500);
    expect(onTrigger).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();

    gesture.onWheel(wheel(48));
    expect(progressEvents.at(-1)?.ready).toBe(false);

    gesture.onScrollEnd('end');
    expect(onTrigger).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledTimes(1);
    gesture.dispose();
  });

  it('keeps indicator pinned indefinitely while native macOS fingers stay down and settles only on lift', () => {
    const progressEvents: SwipeIndicatorState[] = [];
    const onEnd = vi.fn();
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress: (state) => progressEvents.push(state),
      onEnd,
      onTrigger,
    });

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(-25));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-20));
    expect(progressEvents.at(-1)?.ready).toBe(false);

    vi.advanceTimersByTime(5000);
    expect(onEnd).not.toHaveBeenCalled();
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onScrollEnd('end', true);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    expect(progressEvents.at(-1)?.ready).toBe(true);

    vi.advanceTimersByTime(3000);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onScrollEnd('end', true);
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith('back');
    expect(onEnd).toHaveBeenCalledTimes(2);

    gesture.onScrollEnd('fling', true);
    gesture.onWheel(wheel(-50));
    gesture.onWheel(wheel(-50));
    expect(onTrigger).toHaveBeenCalledTimes(1);

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(28));
    gesture.onScrollEnd('end', true);
    expect(onTrigger).toHaveBeenNthCalledWith(2, 'forward');

    gesture.dispose();
  });

  it('commits via short idle timer after stationary release (slow drag / X11 fallback)', () => {
    const onTrigger = vi.fn();
    const onEnd = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress: vi.fn(),
      onEnd,
      onTrigger,
    });

    gesture.onWheel(wheel(-26));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-26));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-26));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-26));
    expect(onTrigger).not.toHaveBeenCalled();

    vi.advanceTimersByTime(95);
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith('back');
    expect(onEnd).toHaveBeenCalledTimes(1);
    gesture.dispose();
  });

  it('locks vertical scroll gestures so mid-scroll horizontal drift never navigates', () => {
    const onProgress = vi.fn();
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress,
      onEnd: vi.fn(),
      onTrigger,
    });

    gesture.onScrollBegin();
    gesture.onWheel(wheel(-4, 20));
    gesture.onWheel(wheel(-50, 0));
    gesture.onWheel(wheel(-50, 0));
    gesture.onWheel(wheel(-50, 0));
    gesture.onScrollEnd('end');

    expect(onProgress).not.toHaveBeenCalled();
    expect(onTrigger).not.toHaveBeenCalled();
    gesture.dispose();
  });

  it.each([false, true])('does not reinterpret a scroller fling at the edge as navigation (exact=%s)', (exact) => {
    let canScrollInsideTarget = true;
    const onProgress = vi.fn();
    const onTrigger = vi.fn();
    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => canScrollInsideTarget,
      onProgress,
      onEnd: vi.fn(),
      onTrigger,
    });

    gesture.onScrollBegin(exact);
    gesture.onWheel(wheel(-20));
    gesture.onScrollEnd('fling', exact);
    gesture.onScrollEnd('end', exact);
    canScrollInsideTarget = false;
    gesture.onWheel(wheel(-50));
    vi.advanceTimersByTime(250);
    gesture.onWheel(wheel(-50));
    gesture.onWheel(wheel(-50));
    vi.advanceTimersByTime(100);
    expect(onProgress).not.toHaveBeenCalled();
    expect(onTrigger).not.toHaveBeenCalled();

    if (exact) {
      gesture.onMomentumEnd();
      gesture.onScrollBegin(true);
    } else {
      gesture.onScrollEnd('cancel');
    }
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    gesture.onScrollEnd('end', exact);
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith('back');
    gesture.dispose();
  });

  it('ignores stray wheel events outside an active native scroll cycle once exact lifecycle is active', () => {
    const onProgress = vi.fn();
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress,
      onEnd: vi.fn(),
      onTrigger,
    });

    gesture.onScrollEnd('cancel', true);
    for (let i = 0; i < 6; i += 1) {
      gesture.onWheel(wheel(-32));
      vi.advanceTimersByTime(16);
    }
    vi.advanceTimersByTime(200);
    expect(onProgress).not.toHaveBeenCalled();
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(-32));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-32));
    gesture.onScrollEnd('cancel', true);
    for (let i = 0; i < 6; i += 1) {
      gesture.onWheel(wheel(-32));
      vi.advanceTimersByTime(16);
    }
    vi.advanceTimersByTime(200);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.dispose();
  });

  it('rejects brief horizontal bursts with too few samples or too short duration', () => {
    const progressEvents: SwipeIndicatorState[] = [];
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress: (state) => progressEvents.push(state),
      onEnd: vi.fn(),
      onTrigger,
    });

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(-60));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-60));
    gesture.onScrollEnd('end', true);
    expect(progressEvents.at(-1)?.ready).toBe(false);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(-30));
    vi.advanceTimersByTime(8);
    gesture.onWheel(wheel(-30));
    vi.advanceTimersByTime(8);
    gesture.onWheel(wheel(-30));
    vi.advanceTimersByTime(8);
    gesture.onWheel(wheel(-30));
    gesture.onScrollEnd('end', true);
    expect(progressEvents.at(-1)?.ready).toBe(false);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.dispose();
  });

  it('cancels in-progress swipe and suppresses trailing wheel bursts on interrupt', () => {
    const onEnd = vi.fn();
    const onTrigger = vi.fn();

    const gesture = createHorizontalSwipeGesture({
      canNavigate: () => true,
      isBlockedTarget: () => false,
      onProgress: vi.fn(),
      onEnd,
      onTrigger,
    });

    gesture.onScrollBegin(true);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));
    vi.advanceTimersByTime(16);
    gesture.onWheel(wheel(-28));

    gesture.interrupt();
    expect(onEnd).toHaveBeenCalledTimes(1);

    gesture.onWheel(wheel(-32));
    gesture.onScrollEnd('end', true);
    expect(onTrigger).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60);
    gesture.onScrollBegin(true);
    for (let i = 0; i < 4; i += 1) {
      gesture.onWheel(wheel(-30));
      vi.advanceTimersByTime(16);
    }
    gesture.onScrollEnd('end', true);
    expect(onTrigger).not.toHaveBeenCalled();

    vi.advanceTimersByTime(250);
    gesture.onScrollBegin(true);
    for (let i = 0; i < 4; i += 1) {
      gesture.onWheel(wheel(-30));
      vi.advanceTimersByTime(16);
    }
    gesture.onScrollEnd('end', true);
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith('back');

    gesture.dispose();
  });

  it('filters out discrete mouse tilt-wheels, modified wheels, and unavailable boundaries', () => {
    const onProgress = vi.fn();
    const onTrigger = vi.fn();
    let allowBack = false;

    const gesture = createHorizontalSwipeGesture({
      canNavigate: (dir) => (dir === 'back' ? allowBack : true),
      isBlockedTarget: () => false,
      onProgress,
      onEnd: vi.fn(),
      onTrigger,
    });

    gesture.onWheel(wheel(-120, 0));
    vi.advanceTimersByTime(200);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onWheel(wheel(-40, 0, { deltaMode: 1 }));
    gesture.onWheel(wheel(-40, 0, { deltaMode: 1 }));
    gesture.onWheel(wheel(-40, 0, { deltaMode: 1 }));
    vi.advanceTimersByTime(200);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onWheel(wheel(-40, 0, { shiftKey: true }));
    gesture.onWheel(wheel(-40, 0, { shiftKey: true }));
    gesture.onWheel(wheel(-40, 0, { shiftKey: true }));
    vi.advanceTimersByTime(200);
    expect(onTrigger).not.toHaveBeenCalled();

    gesture.onScrollBegin();
    gesture.onWheel(wheel(-40));
    gesture.onWheel(wheel(-40));
    gesture.onWheel(wheel(-40));
    gesture.onScrollEnd('end');
    expect(onProgress).not.toHaveBeenCalled();
    expect(onTrigger).not.toHaveBeenCalled();

    allowBack = true;
    gesture.dispose();
  });
});

describe('isHorizontalSwipeBlockedByTarget', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  function makeScrollableDiv(opts: {
    scrollWidth: number;
    clientWidth: number;
    scrollLeft: number;
    overflowX?: string;
    overscrollBehaviorX?: string;
  }): HTMLDivElement {
    const el = document.createElement('div');
    el.style.overflowX = opts.overflowX ?? 'auto';
    if (opts.overscrollBehaviorX) {
      el.style.overscrollBehaviorX = opts.overscrollBehaviorX;
    }
    Object.defineProperty(el, 'scrollWidth', { value: opts.scrollWidth, configurable: true });
    Object.defineProperty(el, 'clientWidth', { value: opts.clientWidth, configurable: true });
    el.scrollLeft = opts.scrollLeft;
    document.body.appendChild(el);
    return el;
  }

  it('blocks swipe when container can still scroll horizontally in that direction, allows at edge', () => {
    const mid = makeScrollableDiv({ scrollWidth: 600, clientWidth: 200, scrollLeft: 100 });
    expect(isHorizontalSwipeBlockedByTarget(mid, 'back')).toBe(true);
    expect(isHorizontalSwipeBlockedByTarget(mid, 'forward')).toBe(true);

    const leftEdge = makeScrollableDiv({ scrollWidth: 600, clientWidth: 200, scrollLeft: 0 });
    expect(isHorizontalSwipeBlockedByTarget(leftEdge, 'back')).toBe(false);
    expect(isHorizontalSwipeBlockedByTarget(leftEdge, 'forward')).toBe(true);

    const rightEdge = makeScrollableDiv({ scrollWidth: 600, clientWidth: 200, scrollLeft: 400 });
    expect(isHorizontalSwipeBlockedByTarget(rightEdge, 'back')).toBe(true);
    expect(isHorizontalSwipeBlockedByTarget(rightEdge, 'forward')).toBe(false);
  });

  it.each([
    [-400, false, true],
    [-200, true, true],
    [0, true, false],
  ])('respects both physical scroll boundaries in RTL at scrollLeft=%i', (scrollLeft, back, forward) => {
    const container = makeScrollableDiv({ scrollWidth: 600, clientWidth: 200, scrollLeft });
    container.style.direction = 'rtl';
    expect(isHorizontalSwipeBlockedByTarget(container, 'back')).toBe(back);
    expect(isHorizontalSwipeBlockedByTarget(container, 'forward')).toBe(forward);
  });

  it('blocks scrollable containers with overscroll-behavior-x: contain/none even at edge', () => {
    const tabs = makeScrollableDiv({
      scrollWidth: 600,
      clientWidth: 200,
      scrollLeft: 0,
      overscrollBehaviorX: 'contain',
    });
    expect(isHorizontalSwipeBlockedByTarget(tabs, 'back')).toBe(true);
  });

  it('blocks terminals, dialogs, sliders, and explicit opt-out subtrees', () => {
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const child = document.createElement('span');
    xterm.appendChild(child);
    document.body.appendChild(xterm);
    expect(isHorizontalSwipeBlockedByTarget(child, 'back')).toBe(true);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    expect(isHorizontalSwipeBlockedByTarget(dialog, 'back')).toBe(true);
    expect(isHorizontalSwipeBlockedByTarget(dialog, 'back', { excludeDialogs: false })).toBe(false);

    const optOut = document.createElement('div');
    optOut.setAttribute('data-swipe-nav-ignore', '');
    document.body.appendChild(optOut);
    expect(isHorizontalSwipeBlockedByTarget(optOut, 'forward')).toBe(true);
  });
});

describe('navigationGestures payload parsers', () => {
  it('validates window, lifecycle, and guest swipe payloads strictly', () => {
    expect(
      parseWindowNavigationGestureEvent({ type: 'navigate', direction: 'back', source: 'swipe' }),
    ).toEqual({ type: 'navigate', direction: 'back', source: 'swipe' });
    expect(parseWindowNavigationGestureEvent({ type: 'navigate', direction: 'up', source: 'swipe' })).toBeNull();
    expect(parseGuestScrollLifecycleEvent({ type: 'scroll-end', reason: 'fling' })).toEqual({
      type: 'scroll-end',
      reason: 'fling',
    });
    expect(parseGuestScrollLifecycleEvent({ type: 'interrupt' })).toEqual({ type: 'interrupt' });
    expect(parseGuestScrollLifecycleEvent({ type: 'scroll-end', reason: 'bogus' })).toBeNull();
    expect(
      parseGuestBrowserSwipeMessage({ type: 'progress', direction: 'forward', progress: 1.5, ready: true }),
    ).toEqual({ type: 'progress', direction: 'forward', progress: 1, ready: true });
    expect(parseGuestBrowserSwipeMessage({ type: 'progress', direction: 'back', progress: NaN, ready: false })).toBeNull();
  });
});
