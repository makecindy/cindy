// @vitest-environment jsdom
import { createElement, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native-reanimated', () => ({ default: { createAnimatedComponent: (component: unknown) => component } }));
vi.mock('react-native-svg', () => ({ Path: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => false }));

import { CountUp, countUpFrames, openingLiquid, randomSlosh } from '@/widgets/usageOpeningMotion';

describe('counting a displayed amount up from zero', () => {
  it('waits for the drawer and keeps one timeline across mid-count and completed updates', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    let tick: FrameRequestCallback;
    const request = vi.fn((callback: FrameRequestCallback) => { tick = callback; return 1; });
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const done = vi.fn();
    const render = (text: string, ready: boolean) => flushSync(() => root.render(
      createElement(CountUp, { text, locale: 'en-US', play: true, ready, onDone: () => done(text) })));
    try {
      render('68', false);
      expect(host.textContent).toBe(' 0');
      expect(request).not.toHaveBeenCalled();
      render('68', true);
      for (const ms of [0, 200]) flushSync(() => tick(ms));
      const partial = Number(host.textContent);
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(68);
      render('99', true);
      expect(Number(host.textContent)).toBe(partial);
      flushSync(() => tick(300));
      expect(Number(host.textContent)).toBeGreaterThan(68);
      expect(done).not.toHaveBeenCalled();
      flushSync(() => tick(900));
      expect(done).toHaveBeenCalledExactlyOnceWith('99');
      expect(host.textContent).toBe('99');
      const requests = request.mock.calls.length;
      render('101', true);
      expect(host.textContent).toBe('101');
      expect(request).toHaveBeenCalledTimes(requests);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      flushSync(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
  it('reuses formatters and commits only changes to the displayed number', () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const onRender = vi.fn();
    let tick: FrameRequestCallback;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { tick = callback; return 1; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const constructors = vi.spyOn(Intl, 'NumberFormat');
    try {
      flushSync(() => root.render(createElement(Profiler, { id: 'count', onRender },
        createElement(CountUp, { text: '1', locale: 'en-CA', play: true }))));
      expect(host.textContent).toBe('0');
      const initialCalls = constructors.mock.calls.length;
      expect(initialCalls).toBeGreaterThan(0);
      expect(countUpFrames('2', 'en-CA')!(1)).toBe('2');
      for (const ms of [0, 40, 80]) flushSync(() => tick(ms));
      expect(onRender).toHaveBeenCalledTimes(1);
      for (const ms of [400, 500, 900]) flushSync(() => tick(ms));
      expect(host.textContent).toBe('1');
      expect(onRender).toHaveBeenCalledTimes(2);
      expect(constructors).toHaveBeenCalledTimes(initialCalls);
    } finally {
      constructors.mockRestore();
      flushSync(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
  it('ends on the exact text and keeps its width on the way', () => {
    for (const [text, locale] of [['68', 'zh-CN'], ['62,500', 'en-US'], ['257K', 'zh-CN'], ['1.2M', 'en-US'], ['31,17', 'de']] as const) {
      const frame = countUpFrames(text, locale)!;
      expect(frame(1)).toBe(text);
      for (const progress of [0, 0.3, 0.9]) expect(frame(progress)).toHaveLength(text.length);
    }
  });
  it('starts at zero with the same decimals, unit and leading figure spaces', () => {
    expect(countUpFrames('68', 'en-US')!(0)).toBe(' 0');
    expect(countUpFrames('1.2M', 'en-US')!(0)).toBe('0.0M');
    expect(countUpFrames('62,500', 'en-US')!(0.5)).toBe('31,250');
  });
  it('reads a decimal comma in its own locale instead of as thousands', () => {
    expect(countUpFrames('31,17', 'de')!(0.5).trim()).toBe('15,59');
  });
  it('leaves text that is not one plain number alone', () => {
    expect(countUpFrames('—', 'en-US')).toBeNull();
    expect(countUpFrames('5d 11h', 'en-US')).toBeNull();
  });
});

describe('the liquid of an opening tube', () => {
  const well = { x: 3, bottom: 43, width: 16, level: 27, fraction: 0.68, phase: 0 };
  function surface(t: number) {
    const ys = [...openingLiquid(t, well, randomSlosh()).matchAll(/[LQ ]-?[\d.]+ (-?[\d.]+)/g)].map(match => Number(match[1])).filter(y => y < well.bottom);
    return { top: Math.min(...ys), spread: Math.max(...ys) - Math.min(...ys) };
  }
  it('is empty before its turn', () => {
    expect(openingLiquid(-0.06, well, randomSlosh())).toBe('M0 0');
    expect(openingLiquid(0, well, randomSlosh())).toBe('M0 0');
  });
  it('leans while it sloshes and comes to rest flat on the final level', () => {
    expect(surface(0.75).spread).toBeGreaterThan(4.5);
    const rest = surface(6);
    expect(rest.top).toBeCloseTo(well.bottom - well.level, 2);
    expect(rest.spread).toBeCloseTo(4, 2);
  });
});
