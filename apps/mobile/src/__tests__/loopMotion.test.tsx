// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  native: true,
  lowPower: false,
  listeners: new Set<() => void>(),
  animations: [] as unknown[],
  loops: vi.fn(),
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => h.native ? {} : null,
  requireNativeViewManager: () => ({ animation }: { animation: unknown }) => {
    h.animations.push(animation);
    return el('i', { 'data-kind': 'native' });
  },
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Animated: {
    Value: class { setValue() {} interpolate() { return 0; } },
    View: () => el('i', { 'data-kind': 'animated' }),
    timing: () => ({}),
    delay: () => ({}),
    sequence: () => ({ start: h.loops, stop: () => {} }),
    loop: () => ({ start: h.loops, stop: () => {} }),
  },
  Easing: { linear: (x: number) => x },
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/platform/lowPowerMode', () => ({
  isLowPowerModeEnabled: () => h.lowPower,
  subscribeLowPowerMode: (listener: () => void) => {
    h.listeners.add(listener);
    return () => h.listeners.delete(listener);
  },
}));

import { LoopMotion } from '@/components/LoopMotion.ios';
import { breatheTrack, SPIN_TRACKS } from '@/components/loopMotionTracks';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

function renderIndicator(Motion = LoopMotion) {
  function Indicator() {
    return el(Motion, { duration: 900, playing: useLoopingAnimation(), tracks: SPIN_TRACKS });
  }
  act(() => root.render(el(Indicator)));
}

describe('looping indicators', () => {
  beforeEach(() => {
    Object.assign(h, { native: true, lowPower: false, animations: [] });
    h.loops.mockClear();
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(() => act(() => root.unmount()));

  it('hands the loop to the system when the installed app supports it', () => {
    renderIndicator();

    expect(host.querySelector('[data-kind="native"]')).not.toBeNull();
    expect(h.animations.at(-1)).toEqual({ duration: 900, delay: 0, tracks: SPIN_TRACKS });
    expect(h.loops).not.toHaveBeenCalled();
  });

  it('keeps the existing animation on installed apps without the module', async () => {
    h.native = false;
    // reset-modules: 模拟没有该原生模块的旧安装包启动
    vi.resetModules();
    const older = await import('@/components/LoopMotion.ios');
    renderIndicator(older.LoopMotion);

    expect(host.querySelector('[data-kind="animated"]')).not.toBeNull();
    expect(h.loops).toHaveBeenCalledTimes(1);
  });

  it('rests while Low Power Mode is on and resumes after it is turned off', () => {
    h.lowPower = true;
    renderIndicator();
    expect(h.animations.at(-1)).toBeNull();

    h.lowPower = false;
    act(() => h.listeners.forEach(listener => listener()));
    expect(h.animations.at(-1)).not.toBeNull();
  });

  it('breathes from dim to bright and back at the requested peak', () => {
    const { values, times } = breatheTrack(0.3, 1, 0.4);

    expect([times[0], times.at(-1)]).toEqual([0, 1]);
    expect([values[0], values.at(-1)].map(value => Number(value!.toFixed(6)))).toEqual([0.3, 0.3]);
    expect(times[values.indexOf(Math.max(...values))]).toBeCloseTo(0.4);
    expect(times.every((time, index) => index === 0 || time > times[index - 1])).toBe(true);
  });
});
