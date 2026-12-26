// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { closeLiveView, useLiveView } from './liveView';

afterEach(() => {
  closeLiveView();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it('keeps a single read-only view across settings visits and resets on native close', () => {
  vi.useFakeTimers();
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const child = frame.contentWindow!;
  const open = vi.spyOn(window, 'open').mockReturnValue(child);
  const close = vi.spyOn(child, 'close').mockImplementation(() => {});
  const first = renderHook(useLiveView);
  act(first.result.current.toggle);
  expect(child.document.title).toBe('Cindy Live');
  expect(child.document.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-same-origin');
  first.unmount();
  const next = renderHook(useLiveView);
  expect(next.result.current.enabled).toBe(true);
  expect(open).toHaveBeenCalledTimes(1);
  Object.defineProperty(child, 'closed', { value: true });
  act(() => vi.advanceTimersByTime(500));
  expect(next.result.current.enabled).toBe(false);
  expect(close).not.toHaveBeenCalled();
  next.unmount();
});

it('stays off when a popup is blocked', () => {
  vi.spyOn(window, 'open').mockReturnValue(null);
  const { result, unmount } = renderHook(useLiveView);
  act(result.current.toggle);
  expect(result.current.enabled).toBe(false);
  unmount();
});
