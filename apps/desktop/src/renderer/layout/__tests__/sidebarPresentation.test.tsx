// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSidebarPresentation } from '../sidebarPresentation';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('uses the content width on each open without waiting for the window to resize', () => {
  const measure = vi.fn(() => ({ width: 800 }));
  const root = { current: { getBoundingClientRect: measure } } as never;
  const frame = vi.spyOn(window, 'requestAnimationFrame');
  const { result, rerender } = renderHook(
    (collapsed) => useSidebarPresentation(root, collapsed, true),
    { initialProps: true },
  );
  rerender(false);
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 800 });
  measure.mockReturnValue({ width: 650 });
  rerender(false);
  expect(result.current.expandedWidth).toBe(800);
  rerender(true);
  expect(result.current).toEqual({ collapsed: true, instant: false });
  rerender(false);
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 650 });
  expect(measure).toHaveBeenCalledTimes(2);
  expect(frame).not.toHaveBeenCalled();
});

it('releases the width when leaving the route and measures again when it becomes ready', () => {
  const measure = vi.fn(() => ({ width: 980 }));
  const root = { current: { getBoundingClientRect: measure } } as never;
  const { result, rerender } = renderHook(
    (ready) => useSidebarPresentation(root, false, ready),
    { initialProps: true },
  );
  expect(result.current.expandedWidth).toBe(980);
  rerender(false);
  expect(result.current).toEqual({ collapsed: false, instant: true });
  measure.mockReturnValue({ width: 0 });
  rerender(true);
  expect(result.current).toEqual({ collapsed: false, instant: true });
  rerender(false);
  measure.mockReturnValue({ width: 480 });
  rerender(true);
  expect(result.current).toEqual({ collapsed: false, instant: false, expandedWidth: 480 });
});
