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

    act(() => {
      openDisclosureWindow(controller, 2, true);
    });
    expect(controller.registered).toBe(2);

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
