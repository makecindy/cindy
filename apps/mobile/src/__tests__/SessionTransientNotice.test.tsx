// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionTransientNotice, type SessionTransientNoticeValue } from '@/session/SessionTransientNotice';

const native = vi.hoisted(() => ({
  os: 'android',
  edge: 800,
  motion: null as boolean | null,
  duration: vi.fn<(ms: number) => Promise<number>>(),
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: { getRecommendedTimeoutMillis: native.duration },
  Animated: {
    Value: class { stopAnimation() {} setValue() {} },
    View: ({ children, accessibilityRole, accessibilityLiveRegion }: {
      children: ReactNode; accessibilityRole: string; accessibilityLiveRegion: 'polite';
    }) => <div role={accessibilityRole} aria-live={accessibilityLiveRegion}>{children}</div>,
    timing: () => ({ start: (done?: (result: { finished: boolean }) => void) => done?.({ finished: true }) }),
  },
  Dimensions: { get: (key: string) => key === 'screen' ? { width: 1200, height: native.edge } : { width: 320, height: 480 } },
  Easing: { bezier: vi.fn() },
  Platform: { get OS() { return native.os; } },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => native.motion }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}) }));

const first = { id: 1, message: 'Previous settings retained' };
let host: HTMLDivElement;
let root: Root;
const dismiss = vi.fn();

async function draw(notice: SessionTransientNoticeValue | null, onDismiss = dismiss, top = 28) {
  await act(async () => root.render(<SessionTransientNotice notice={notice} onDismiss={onDismiss} top={top} />));
}

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

function pendingDuration() {
  let resolve!: (ms: number) => void;
  native.duration.mockReturnValueOnce(new Promise<number>((done) => { resolve = done; }));
  return async (ms: number) => { await act(async () => resolve(ms)); };
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  dismiss.mockReset();
  native.os = 'android';
  native.edge = 800;
  native.motion = null;
  native.duration.mockReset().mockResolvedValue(5000);
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe('session notice reading time', () => {
  it('uses the tablet recommendation from first display through split and motion changes', async () => {
    native.edge = 600;
    const resolve = pendingDuration();
    const current = vi.fn();
    await draw(first);
    advance(400);
    await resolve(6000);
    advance(300);
    native.motion = false;
    await draw(first, current, 48);
    advance(5299);
    expect(current).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"][aria-live="polite"]')?.textContent).toBe(first.message);
    advance(1);
    expect(current).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
    expect(native.duration).toHaveBeenCalledExactlyOnceWith(1500);
  });

  it('keeps a replacement on its own deadline even when the first reply arrives late', async () => {
    const resolve = pendingDuration();
    await draw(first);
    advance(300);
    await draw({ id: 2, message: 'Path copied' });
    await resolve(30000);
    advance(4999);
    expect(host.textContent).toBe('Path copied');
    expect(dismiss).not.toHaveBeenCalled();
    advance(1);
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('does not dismiss twice when Android responds after the fallback deadline', async () => {
    const resolve = pendingDuration();
    await draw(first);
    advance(1500);
    expect(dismiss).toHaveBeenCalledOnce();
    await resolve(5000);
    advance(5000);
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each(['clear', 'unmount'])('cancels scheduled and pending recommendations on %s', async (action) => {
    await draw(first);
    advance(200);
    const resolve = pendingDuration();
    await draw({ ...first, id: 2 });
    if (action === 'clear') await draw(null);
    else act(() => root.render(null));
    await resolve(5000);
    advance(10000);
    expect(host.textContent).toBe('');
    expect(dismiss).not.toHaveBeenCalled();
  });

  it.each([0, 1000, 1500, NaN, Infinity, null])('retains the original duration for %s', async (value) => {
    if (value === null) native.duration.mockRejectedValueOnce(new Error('unavailable'));
    else native.duration.mockResolvedValueOnce(value);
    await draw(first);
    advance(1499);
    expect(dismiss).not.toHaveBeenCalled();
    advance(1);
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each([['android', 599], ['ios', 800]] as const)('does not query on %s at %i dp', async (os, edge) => {
    native.os = os;
    native.edge = edge;
    await draw(first);
    advance(1499);
    expect(dismiss).not.toHaveBeenCalled();
    advance(1);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(native.duration).not.toHaveBeenCalled();
  });
});
