// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native-reanimated', () => ({ default: { createAnimatedComponent: (component: unknown) => component } }));
vi.mock('react-native-svg', () => ({ Path: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => false }));

import { CountUp } from '@/widgets/usageOpeningMotion';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('the counting-up amount on the usage opening motion', () => {
  let root: Root;
  let container: HTMLDivElement;
  let frames: FrameRequestCallback[];
  const step = (ms: number) => act(() => { frames.splice(0).forEach((callback) => callback(ms)); });

  beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds the number formatters once per text and locale instead of on every animation frame', () => {
    const format = vi.spyOn(Intl, 'NumberFormat');
    act(() => root.render(<CountUp text="62,500" locale="en-US" play />));
    step(0);
    step(50);
    expect(container.textContent).not.toBe('62,500');
    const built = format.mock.calls.length;
    expect(built).toBeGreaterThan(0);
    for (const ms of [150, 250, 350, 450]) step(ms);
    expect(format.mock.calls).toHaveLength(built);
    expect(container.textContent).not.toBe('62,500');
    act(() => root.render(<CountUp text="62,500" locale="en-US" play />));
    expect(format.mock.calls).toHaveLength(built);
    step(2000);
    expect(container.textContent).toBe('62,500');
    act(() => root.render(<CountUp text="1.2M" locale="en-US" play={false} />));
    expect(container.textContent).toBe('1.2M');
    expect(format.mock.calls.length).toBeGreaterThan(built);
  });
});
