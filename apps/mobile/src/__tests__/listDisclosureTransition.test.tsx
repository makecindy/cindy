// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DISCLOSURE_WINDOW_TAIL_MS,
  createDisclosureController,
  openDisclosureWindow,
  runDisclosure,
} from '@/session/listDisclosureController';
import { ListDisclosureScope } from '@/session/listDisclosureTransition';

vi.mock('react-native', () => ({
  StyleSheet: { create: (value: unknown) => value },
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> },
  Easing: {
    in: () => (t: number) => t,
    out: () => (t: number) => t,
    quad: (t: number) => t,
    cubic: (t: number) => t,
  },
  withTiming: (toValue: number) => toValue,
}));

vi.mock('@/hooks/useReduceMotion', () => ({
  getCachedReduceMotionEnabled: () => false,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('ListDisclosureScope', () => {
  it('commits registered level and flushes pending work even when close timer setLevel(0) batches with setLevel(2)', () => {
    const controller = createDisclosureController();
    act(() => {
      root.render(
        <ListDisclosureScope controller={controller} motionEnabled>
          <div>list</div>
        </ListDisclosureScope>,
      );
    });

    // Open and commit level 2 so React currently holds level = 2.
    act(() => {
      openDisclosureWindow(controller, 2, true);
    });
    expect(controller.registered).toBe(2);

    // Advance the close timer AND immediately call runDisclosure(2) inside the same React
    // batch: controller resets registered/requested to 0 and calls setLevel(0), then
    // runDisclosure queues apply and calls setLevel(2). Without a revision bump, React's
    // Object.is(2, 2) bailout would skip useLayoutEffect and leave pending stuck.
    const apply = vi.fn();
    act(() => {
      vi.advanceTimersByTime(DISCLOSURE_WINDOW_TAIL_MS);
      runDisclosure(controller, apply, 2, true);
    });

    expect(controller.registered).toBe(2);
    expect(controller.pending).toEqual([]);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
