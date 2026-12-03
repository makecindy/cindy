// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INBOX_DISPOSITION_TTL_MS,
  clearMobileInboxCelebrationContext,
  forgetInboxDisposition,
  getMobileInboxCelebrationContext,
  inboxCelebrationRowKey,
  markInboxDisposition,
  markInboxSwipeDisposition,
  notifyMobileSessionReplyStarted,
  observeInboxClear,
  publishMobileInboxCelebrationContext,
  recordInboxOrigin,
  resetInboxClearCelebrationForTest,
  settleInboxDisposition,
  settleMobileOutboxReplyDisposition,
  subscribeInboxDispositions,
  subscribeMobileSessionReplyStarts,
  takeInboxClear,
  trackMobileOutboxReplyDisposition,
  watchMobileInboxReplyClear,
} from '@/session/inboxClearCelebration';
import { INBOX_PENDING_DISPOSITION_TTL_MS } from '@cindy/maker-shared/inbox-clear-celebration';
import { ConfettiBurst, createConfettiParticles } from '@/components/ConfettiBurst';
import { INBOX_CLEARED_MOODS, TaskInboxClearedState, randomClearedMood } from '@/session/TaskInboxClearedState';

const mocks = vi.hoisted(() => ({
  reduceMotion: false as boolean | null,
  themeMode: 'light' as 'light' | 'dark',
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
  FadeInDown: { duration: () => ({ delay: () => ({ withInitialValues: () => ({}) }) }) },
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
    useTheme: () => ({ colors: tokens.lightColors, mode: mocks.themeMode }),
    useThemedStyles: <T,>(factory: (c: typeof tokens.lightColors) => T) => factory(tokens.lightColors),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('expo-image', () => ({
  Image: ({ source }: { source: number }) => createElement('span', { 'data-inbox-art': source }),
}));
vi.mock('@/session/inboxArt', () => ({
  inboxArt: Object.fromEntries(['coffee', 'sun', 'moon', 'sprout', 'armchair', 'music'].map(id => [
    id, { light: { entry: 1, still: 2 }, dark: { entry: 3, still: 4 } },
  ])),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('inboxClearCelebration state machine', () => {
  beforeEach(() => {
    resetInboxClearCelebrationForTest();
  });

  it.each(['background', 'failed', 'confirmed', 'returned'] as const)(
    'does not let an earlier %s departure while Pending stays non-empty block clearing the last row', (outcome) => {
      const departures = new Map();
      const first = 'inbox:d:first';
      const last = 'inbox:d:last';
      const attempt = outcome === 'background' ? null : markInboxDisposition(first, null, 1_000);
      observeInboxClear(departures, [first, last], [last], 1_000);
      if (attempt) settleInboxDisposition(first, attempt, outcome === 'confirmed', undefined, 1_005);
      observeInboxClear(departures, [last], [last], 1_010);

      const lastAt = 1_000 + INBOX_DISPOSITION_TTL_MS + 1;
      if (outcome === 'returned') {
        observeInboxClear(departures, [last], [first, last], lastAt);
        settleInboxDisposition(first, markInboxDisposition(first, null, lastAt), true, undefined, lastAt);
      }
      const origin = { x: 32, y: 64 };
      const lastAttempt = markInboxDisposition(last, origin, lastAt);
      settleInboxDisposition(last, lastAttempt, true, undefined, lastAt);
      const beforeClear = outcome === 'returned' ? [first, last] : [last];
      expect(observeInboxClear(departures, beforeClear, [], lastAt)).toEqual({
        status: 'success',
        origin,
      });
    },
  );

  it('rejects a simultaneous background departure or failed rapid-fire write during the clearing transition', () => {
    const departures = new Map();
    const bAttempt = markInboxDisposition('inbox:d:b', { x: 10, y: 20 }, 1_000);
    settleInboxDisposition('inbox:d:b', bAttempt, true, undefined, 1_000);
    expect(observeInboxClear(departures, ['inbox:d:a', 'inbox:d:b'], [], 1_050)).toEqual({
      status: 'invalid',
    });

    const first = markInboxDisposition('inbox:d:1', { x: 1, y: 1 }, 2_000);
    observeInboxClear(departures, ['inbox:d:1', 'inbox:d:2'], ['inbox:d:2'], 2_000);
    expect(observeInboxClear(departures, ['inbox:d:2'], [], 2_050)).toEqual({ status: 'invalid' });
    settleInboxDisposition('inbox:d:1', first, true, undefined, 2_100);
    expect(observeInboxClear(departures, [], [], 2_100)).toBeNull();
  });

  it('waits while pending, succeeds once settled true, and consumes touch origin', () => {
    const key = inboxCelebrationRowKey({ id: 'task-1', deviceLinkDeviceId: 'mac-1' });
    const listener = vi.fn();
    const unsub = subscribeInboxDispositions(listener);

    recordInboxOrigin({ x: 320, y: 240 });
    const attempt = markInboxDisposition(key, undefined, 1_000);
    expect(takeInboxClear([key], 1_100)).toEqual({ status: 'waiting' });

    settleInboxDisposition(key, attempt, true, undefined, 1_200);
    expect(listener).toHaveBeenCalledOnce();
    expect(takeInboxClear([key], 1_200)).toEqual({ status: 'success', origin: { x: 320, y: 240 } });

    // A second take cannot replay the same consumed disposition.
    expect(takeInboxClear([key], 1_300)).toEqual({ status: 'invalid' });

    const dedupAttempt = markInboxSwipeDisposition(key, { x: 10, y: 20 }, 1_400);
    settleInboxDisposition(key, dedupAttempt, true, undefined, 1_450);
    expect(observeInboxClear(new Map(), [key], [], 1_500)).toEqual({
      status: 'success',
      origin: { x: 10, y: 20 },
      skipCelebrationHaptic: true,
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
    settleInboxDisposition('inbox:d:1', first, false, undefined, 1_020);
    settleInboxDisposition('inbox:d:2', second, true, undefined, 1_020);
    expect(takeInboxClear(['inbox:d:1', 'inbox:d:2'], 1_100)).toEqual({ status: 'invalid' });

    // Background row departing without a disposition invalidates the cycle.
    expect(takeInboxClear(['inbox:d:2', 'inbox:d:background'], 1_100)).toEqual({ status: 'invalid' });

    // TTL expiration invalidates stale disposition.
    expect(takeInboxClear(['inbox:d:2'], 1_020 + INBOX_DISPOSITION_TTL_MS + 1)).toEqual({ status: 'invalid' });
  });

  it('forgets prior success when a task returns to Pending', () => {
    const attempt = markInboxDisposition('inbox:d:1', { x: 10, y: 20 }, 1_000);
    settleInboxDisposition('inbox:d:1', attempt, true);
    forgetInboxDisposition('inbox:d:1');
    expect(takeInboxClear(['inbox:d:1'], 1_100)).toEqual({ status: 'invalid' });
  });

  it('keeps the original Send button location until the durable outbox reply settles once', () => {
    const rowKey = inboxCelebrationRowKey({ id: 'task-reply', deviceLinkDeviceId: 'mac-1' });
    const departures = new Map();
    const attempt = markInboxDisposition(rowKey, { x: 350, y: 780 }, 1_000);
    trackMobileOutboxReplyDisposition('client-1', rowKey, attempt, 1_000);

    expect(observeInboxClear(departures, [rowKey], [], 1_050)).toEqual({ status: 'waiting' });
    settleMobileOutboxReplyDisposition('client-1', true, 1_100);
    // Duplicate confirmation from accepted fallback is a no-op.
    settleMobileOutboxReplyDisposition('client-1', true, 1_150);
    expect(observeInboxClear(departures, [], [], 1_100)).toEqual({
      status: 'success',
      origin: { x: 350, y: 780 },
    });

    // Cancelled / failed outbox delivery invalidates celebration.
    const failed = markInboxDisposition(rowKey, { x: 360, y: 520 }, 2_000);
    trackMobileOutboxReplyDisposition('client-2', rowKey, failed, 2_000);
    settleMobileOutboxReplyDisposition('client-2', false, 2_050);
    expect(observeInboxClear(departures, [rowKey], [], 2_100)).toEqual({ status: 'invalid' });
  });

  it('prefers visibly observing HomeSurface context over blurred background Home and scopes by account', () => {
    const bgHome = Symbol('home');
    const splitSidebar = Symbol('sidebar');
    const pendingReader = () => ['inbox:mac-1:task-1'];

    publishMobileInboxCelebrationContext(bgHome, {
      accountGeneration: 2,
      eligible: true,
      homeObserving: false,
      readLivePendingKeys: pendingReader,
    });
    expect(getMobileInboxCelebrationContext(1)).toBeNull();
    expect(getMobileInboxCelebrationContext(2)?.homeObserving).toBe(false);

    // When persistent split view is observing on screen, session screen defers to HomeSurface.
    publishMobileInboxCelebrationContext(splitSidebar, {
      accountGeneration: 2,
      eligible: true,
      homeObserving: true,
      readLivePendingKeys: pendingReader,
    });
    expect(getMobileInboxCelebrationContext(2)?.homeObserving).toBe(true);

    clearMobileInboxCelebrationContext(splitSidebar);
    expect(getMobileInboxCelebrationContext(2)?.homeObserving).toBe(false);

    const started = vi.fn();
    const unsub = subscribeMobileSessionReplyStarts(started);
    const rowKey = 'inbox:mac-1:task-1';
    const attempt = markInboxDisposition(rowKey, { x: 320, y: 600 });
    notifyMobileSessionReplyStarted(rowKey, attempt);
    expect(started).toHaveBeenCalledWith(rowKey, attempt);
    unsub();
  });

  it.each(['clear before receipt', 'clear after receipt', 'failure', 'scope change', 'no receipt', 'late clear'] as const)(
    'uses the reply receipt deadline and cleans up once: %s', (scenario) => {
      vi.useFakeTimers();
      const rowKey = 'inbox:mac-1:task-1';
      const origin = { x: 320, y: 600 };
      const onClear = vi.fn();
      const onStop = vi.fn();
      const listeners = new Set<() => void>();
      let pendingKeys: readonly string[] | null = [rowKey];
      const updatePendingKeys = (keys: typeof pendingKeys) => {
        pendingKeys = keys;
        for (const listener of listeners) listener();
      };
      try {
        const attempt = markInboxDisposition(rowKey, origin);
        trackMobileOutboxReplyDisposition('queued', rowKey, attempt);
        const stop = watchMobileInboxReplyClear(rowKey, attempt, () => pendingKeys, (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        }, onClear, onStop);
        expect(stop).not.toBeNull();
        vi.advanceTimersByTime(2 * INBOX_DISPOSITION_TTL_MS);
        expect(listeners.size).toBe(1);
        if (scenario === 'clear before receipt') updatePendingKeys([]);
        if (scenario === 'scope change') updatePendingKeys(null);
        expect(onClear).not.toHaveBeenCalled();

        if (scenario === 'no receipt') {
          vi.advanceTimersByTime(INBOX_PENDING_DISPOSITION_TTL_MS);
          settleMobileOutboxReplyDisposition('queued', true);
          updatePendingKeys([]);
          expect(takeInboxClear([rowKey])).toEqual({ status: 'invalid' });
        } else {
          settleMobileOutboxReplyDisposition('queued', scenario !== 'failure');
          if (scenario !== 'clear before receipt') {
            vi.advanceTimersByTime(INBOX_DISPOSITION_TTL_MS + (scenario === 'late clear' ? 1 : -1));
            updatePendingKeys([]);
          }
        }

        if (scenario === 'clear before receipt' || scenario === 'clear after receipt') {
          expect(onClear).toHaveBeenCalledExactlyOnceWith(origin);
        } else {
          expect(onClear).not.toHaveBeenCalled();
        }
        expect(onStop).toHaveBeenCalledTimes(1);
        expect(listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        stop?.();
        expect(onStop).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe('ConfettiBurst and TaskInboxClearedState', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.reduceMotion = false;
    mocks.themeMode = 'light';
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

  it('keeps the played inbox artwork still when switching themes and reopening', () => {
    const entryPlayed = { current: false };
    const renderCleared = () => {
      act(() => root.render(createElement(TaskInboxClearedState, { moodId: 'coffee', entryPlayed })));
      return host.querySelector('[data-inbox-art]')?.getAttribute('data-inbox-art');
    };
    expect(renderCleared()).toBe('1');
    mocks.themeMode = 'dark';
    expect(renderCleared()).toBe('4');
    mocks.themeMode = 'light';
    expect(renderCleared()).toBe('2');
    act(() => root.render(null));
    expect(renderCleared()).toBe('2');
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
