// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => {
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('div', { 'data-testid': testID }, children);
  class Value {
    setValue() {}
    stopAnimation() {}
  }
  return {
    View,
    Animated: { View, Value, timing: () => ({ start: () => {} }) },
    Easing: { bezier: () => () => 0 },
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  };
});
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.lightColors) };
});

import { SESSION_TRANSIENT_NOTICE_READ_MS, SessionTransientNotice } from '@/session/SessionTransientNotice';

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

describe('session transient notice', () => {
  it('keeps a notice that needs reading on screen for about three seconds', () => {
    const onDismiss = vi.fn();
    act(() => root.render(<SessionTransientNotice notice={{ id: 1, message: 'Not found', durationMs: SESSION_TRANSIENT_NOTICE_READ_MS }}
      onDismiss={onDismiss} top={0} />));
    act(() => { vi.advanceTimersByTime(1_500); });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(SESSION_TRANSIENT_NOTICE_READ_MS - 1_500); });
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(SESSION_TRANSIENT_NOTICE_READ_MS).toBe(3_000);
  });

  it('keeps the usual short duration for other notices', () => {
    const onDismiss = vi.fn();
    act(() => root.render(<SessionTransientNotice notice={{ id: 1, message: 'Queued' }} onDismiss={onDismiss} top={0} />));
    act(() => { vi.advanceTimersByTime(1_499); });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
