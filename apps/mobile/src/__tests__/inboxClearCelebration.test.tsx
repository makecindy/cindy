// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INBOX_DISPOSITION_TTL_MS,
  forgetInboxDisposition,
  inboxCelebrationRowKey,
  markInboxDisposition,
  markInboxDispositionHapticPlayed,
  observeInboxClear,
  recordInboxOrigin,
  resetInboxClearCelebrationForTest,
  settleInboxDisposition,
  subscribeInboxDispositions,
  takeInboxClear,
} from '@/session/inboxClearCelebration';
import { ConfettiBurst, createConfettiParticles } from '@/components/ConfettiBurst';
import { INBOX_CLEARED_MOODS, TaskInboxClearedState, randomClearedMood } from '@/session/TaskInboxClearedState';

const mocks = vi.hoisted(() => ({
  reduceMotion: false as boolean | null,
  windowWidth: 402,
  fullWindowOverlayProps: [] as Array<Record<string, unknown>>,
  timingCallback: null as ((finished?: boolean) => void) | null,
  cancelAnimation: vi.fn(),
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  StyleSheet: {
    absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
    create: <T,>(styles: T): T => styles,
  },
  View: ({ children, testID }: { children?: ReactNode; testID?: string; [key: string]: unknown }) =>
    createElement('div', testID ? { 'data-testid': testID } : undefined, children),
  useWindowDimensions: () => ({ width: mocks.windowWidth, height: 874 }),
}));

vi.mock('react-native-reanimated', () => ({
  default: {
    View: ({ children, testID }: { children?: ReactNode; testID?: string; [key: string]: unknown }) =>
      createElement('div', testID ? { 'data-testid': testID } : undefined, children),
  },
  Easing: { linear: (v: number) => v },
  cancelAnimation: (...args: unknown[]) => mocks.cancelAnimation(...args),
  useAnimatedStyle: (factory: () => Record<string, unknown>) => factory(),
  useSharedValue: (initial: number) => {
    let current = initial;
    return {
      get: () => current,
      set: (next: number) => {
        current = next;
      },
    };
  },
  withTiming: (toValue: number, _config: unknown, callback?: (finished?: boolean) => void) => {
    mocks.timingCallback = callback ?? null;
    return toValue;
  },
}));

vi.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));

vi.mock('react-native-screens', () => ({
  FullWindowOverlay: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => {
    mocks.fullWindowOverlayProps.push(props);
    return createElement('div', { 'data-full-window-overlay': 'true' }, children);
  },
}));

vi.mock('@/hooks/useReduceMotion', () => ({
  useReduceMotionEnabled: () => mocks.reduceMotion,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('span', props, children),
}));

vi.mock('@/theme', async () => {
  const tokens = await vi.importActual<typeof import('@/theme/tokens')>('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors, mode: 'light' }),
    useThemedStyles: <T,>(factory: (c: typeof tokens.lightColors) => T) => factory(tokens.lightColors),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('lucide-react-native', () => {
  const icon = (name: string) => (props: Record<string, unknown>) =>
    createElement('span', { 'data-icon': name, ...props });
  return {
    Armchair: icon('Armchair'),
    Coffee: icon('Coffee'),
    Headphones: icon('Headphones'),
    MoonStar: icon('MoonStar'),
    Sprout: icon('Sprout'),
    Sun: icon('Sun'),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('inboxClearCelebration state machine', () => {
  beforeEach(() => {
    resetInboxClearCelebrationForTest();
  });

  it.each(['background', 'failed', 'confirmed', 'returned'] as const)(
    'accounts for a %s earlier departure when the last row is completed', (outcome) => {
      const departures = new Map();
      const first = 'inbox:d:first';
      const last = 'inbox:d:last';
      const attempt = outcome === 'background' ? null : markInboxDisposition(first, null, 1_000);
      observeInboxClear(departures, [first, last], [last], 1_000);
      if (attempt) settleInboxDisposition(first, attempt, outcome === 'confirmed');
      observeInboxClear(departures, [last], [last], 1_010);

      const lastAt = 1_000 + INBOX_DISPOSITION_TTL_MS + 1;
      if (outcome === 'returned') {
        observeInboxClear(departures, [last], [first, last], lastAt);
        settleInboxDisposition(first, markInboxDisposition(first, null, lastAt), true);
      }
      const origin = { x: 32, y: 64 };
      const lastAttempt = markInboxDisposition(last, origin, lastAt);
      settleInboxDisposition(last, lastAttempt, true);
      const beforeClear = outcome === 'returned' ? [first, last] : [last];
      expect(observeInboxClear(departures, beforeClear, [], lastAt)).toEqual(
        outcome === 'confirmed' || outcome === 'returned' ? { status: 'success', origin } : { status: 'invalid' },
      );
    },
  );

  it('waits while pending, succeeds once settled true, and consumes touch origin', () => {
    const key = inboxCelebrationRowKey({ id: 'task-1', deviceLinkDeviceId: 'mac-1' });
    const listener = vi.fn();
    const unsub = subscribeInboxDispositions(listener);

    recordInboxOrigin({ x: 320, y: 240 });
    const attempt = markInboxDisposition(key, undefined, 1_000);
    expect(takeInboxClear([key], 1_100)).toEqual({ status: 'waiting' });

    settleInboxDisposition(key, attempt, true);
    expect(listener).toHaveBeenCalledOnce();
    expect(takeInboxClear([key], 1_200)).toEqual({ status: 'success', origin: { x: 320, y: 240 } });

    // A second take cannot replay the same consumed disposition.
    expect(takeInboxClear([key], 1_300)).toEqual({ status: 'invalid' });

    // Marking the swipe haptic as already played deduplicates the confetti haptic on takeInboxClear.
    const dedupAttempt = markInboxDisposition(key, { x: 10, y: 20 }, 1_400);
    markInboxDispositionHapticPlayed(key, dedupAttempt);
    settleInboxDisposition(key, dedupAttempt, true);
    expect(takeInboxClear([key], 1_500)).toEqual({
      status: 'success',
      origin: { x: 10, y: 20 },
      hapticPlayed: true,
    });
    unsub();
  });

  it('clears touch origin after consumption and rejects failed, expired, or mixed cycles', () => {
    recordInboxOrigin({ x: 200, y: 300 });
    const first = markInboxDisposition('inbox:d:1', undefined, 1_000);
    // Explicit null (e.g. sheet snooze) and subsequent unmarked calls do not inherit stale coords.
    const second = markInboxDisposition('inbox:d:2', undefined, 1_010);
    expect(first.origin).toEqual({ x: 200, y: 300 });
    expect(second.origin).toBeNull();

    // Failed write invalidates the clearing cycle.
    settleInboxDisposition('inbox:d:1', first, false);
    settleInboxDisposition('inbox:d:2', second, true);
    expect(takeInboxClear(['inbox:d:1', 'inbox:d:2'], 1_100)).toEqual({ status: 'invalid' });

    // Background row departing without a disposition invalidates the cycle.
    expect(takeInboxClear(['inbox:d:2', 'inbox:d:background'], 1_100)).toEqual({ status: 'invalid' });

    // TTL expiration invalidates stale disposition.
    expect(takeInboxClear(['inbox:d:2'], 1_010 + INBOX_DISPOSITION_TTL_MS + 1)).toEqual({ status: 'invalid' });
  });

  it('forgets prior success when a task returns to Pending', () => {
    const attempt = markInboxDisposition('inbox:d:1', { x: 10, y: 20 }, 1_000);
    settleInboxDisposition('inbox:d:1', attempt, true);
    forgetInboxDisposition('inbox:d:1');
    expect(takeInboxClear(['inbox:d:1'], 1_100)).toEqual({ status: 'invalid' });
  });
});

describe('ConfettiBurst and TaskInboxClearedState', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.reduceMotion = false;
    mocks.windowWidth = 402;
    mocks.fullWindowOverlayProps = [];
    mocks.timingCallback = null;
    mocks.cancelAnimation.mockClear();
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('mounts a non-modal FullWindowOverlay on iOS and completes via onDone', () => {
    const onDone = vi.fn();
    act(() => {
      root.render(createElement(ConfettiBurst, { origin: { x: 180, y: 220 }, onDone }));
    });
    expect(mocks.fullWindowOverlayProps).toEqual([{ unstable_accessibilityContainerViewIsModal: false }]);
    expect(host.querySelector('[data-testid="inbox.confettiBurst"]')).not.toBeNull();
    expect(onDone).not.toHaveBeenCalled();

    act(() => {
      mocks.timingCallback?.(true);
    });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it.each([true, null])('skips confetti and calls onDone when reduceMotion is %s', (reduceMotion) => {
    mocks.reduceMotion = reduceMotion;
    const onDone = vi.fn();
    act(() => {
      root.render(createElement(ConfettiBurst, { origin: { x: 180, y: 220 }, onDone }));
    });
    expect(mocks.fullWindowOverlayProps).toEqual([]);
    expect(host.querySelector('[data-testid="inbox.confettiBurst"]')).toBeNull();
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('adapts particle count to screen width and applies inward edge drift near bezels', () => {
    const phone = createConfettiParticles(380, 402, () => 0.5);
    const wide = createConfettiParticles(500, 1024, () => 0.5);
    expect(phone).toHaveLength(72);
    expect(wide).toHaveLength(108);
    expect(phone[0].driftX).toBeLessThan(0);
    expect(createConfettiParticles(20, 402, () => 0.5)[0].driftX).toBeGreaterThan(0);
  });

  it('renders all six cleared encouragement moods with localized copy', () => {
    expect(INBOX_CLEARED_MOODS).toHaveLength(6);
    expect(INBOX_CLEARED_MOODS.map((m) => m.id)).toContain(randomClearedMood(() => 0.42));
    for (const mood of INBOX_CLEARED_MOODS) {
      expect(randomClearedMood(() => 0, mood.id)).not.toBe(mood.id);
      act(() => {
        root.render(createElement(TaskInboxClearedState, { moodId: mood.id }));
      });
      expect(host.textContent).toContain(`devices.list.menu.inbox.cleared.${mood.id}.title`);
      expect(host.textContent).toContain(`devices.list.menu.inbox.cleared.${mood.id}.body`);
    }
  });
});
