// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatVoiceRecordingTime,
  useMobileVoiceRecordingTimer,
  VoiceRecordingPillContent,
  voiceRecordingPillWidth,
} from '@/session/VoiceRecordingPill';

const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark' }));

vi.mock('react-native', () => {
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  class Value {
    constructor(public value: number) {}
    setValue(value: number) { this.value = value; }
  }
  return { View, Animated: { View, Value }, Easing: { bezier: () => () => 0 } };
});
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/theme', async () => {
  const { lightColors, darkColors } = await import('@/theme/tokens');
  return {
    useThemedStyles: (make: (colors: typeof lightColors) => object) =>
      make(theme.mode === 'dark' ? darkColors : lightColors),
  };
});
vi.mock('@/session/MobileComposerInputRow', async () => {
  const { MOBILE_COMPOSER_CONTROL_SIZE } = await import('@/session/composerVoiceButtonAnchor');
  return { MOBILE_COMPOSER_CONTROL_SIZE };
});
vi.mock('@/i18n', () => ({ i18n: { t: vi.fn() } }));

function Timer({ expanded, counting }: { expanded: boolean; counting: boolean }) {
  const { label, pillWidth } = useMobileVoiceRecordingTimer({ expanded, counting });
  return (
    <div data-width={pillWidth}>
      {label === null ? 'hidden' : <VoiceRecordingPillContent label={label} testID="recordingPill" />}
    </div>
  );
}

describe.each(['light', 'dark'] as const)('voice recording display timer (%s)', mode => {
  let host: HTMLDivElement;
  let root: Root | null;
  let monotonicTime: number;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    theme.mode = mode;
    monotonicTime = 10000;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicTime);
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const render = (expanded: boolean, counting: boolean) =>
    act(() => root!.render(<Timer expanded={expanded} counting={counting} />));

  const deliverTick = (elapsedMs = 1000) => act(() => {
    monotonicTime += elapsedMs;
    vi.advanceTimersByTime(1000);
  });

  const deliverRegularTicks = (count: number) => act(() => {
    for (let i = 0; i < count; i += 1) {
      monotonicTime += 1000;
      vi.advanceTimersByTime(1000);
    }
  });

  function expectDisplay(label: string | null, width: number) {
    expect(host.querySelector('[data-width]')?.getAttribute('data-width')).toBe(String(width));
    expect(host.querySelector('[data-testid="recordingPill"]')?.textContent ?? null).toBe(label);
    if (label === null) expect(host.textContent).toBe('hidden');
  }

  it('shows zero before listening and advances regular elapsed seconds after listening starts', () => {
    render(true, false);
    expectDisplay('0:00', 72);
    expect(vi.getTimerCount()).toBe(0);
    render(true, true);
    expectDisplay('0:00', 72);
    expect(vi.getTimerCount()).toBe(1);
    deliverTick();
    expectDisplay('0:01', 72);
    deliverTick();
    expectDisplay('0:02', 72);
  });

  it('catches up when the next timer delivery is late and keeps elapsed time on subsequent ticks', () => {
    render(true, true);
    deliverTick();
    expectDisplay('0:01', 72);
    deliverTick(2400);
    expectDisplay('0:03', 72);
    deliverTick();
    expectDisplay('0:04', 72);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('reports all elapsed seconds even when the first callback is delayed', () => {
    render(true, true);
    deliverTick(7350);
    expectDisplay('0:07', 72);
    deliverTick();
    expectDisplay('0:08', 72);
  });

  it('freezes the prior label when counting stops with the pill still expanded', () => {
    render(true, true);
    deliverRegularTicks(3);
    expectDisplay('0:03', 72);
    render(true, false);
    expect(vi.getTimerCount()).toBe(0);
    deliverTick(8000);
    expectDisplay('0:03', 72);
  });

  it('clears a hidden stopped timer and starts a new listening display at zero', () => {
    render(true, true);
    deliverRegularTicks(2);
    expectDisplay('0:02', 72);
    render(false, false);
    expectDisplay(null, 34);
    expect(vi.getTimerCount()).toBe(0);
    deliverTick(120000);
    render(true, false);
    expectDisplay('0:00', 72);
    render(true, true);
    expectDisplay('0:00', 72);
    deliverTick();
    expectDisplay('0:01', 72);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('cleans up on unmount and does not inherit the previous mounted timer', () => {
    render(true, true);
    deliverRegularTicks(2);
    expectDisplay('0:02', 72);
    act(() => root!.unmount());
    root = null;
    expect(vi.getTimerCount()).toBe(0);
    monotonicTime += 20000;
    root = createRoot(host);
    render(true, true);
    expectDisplay('0:00', 72);
    deliverTick();
    expectDisplay('0:01', 72);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('keeps the minute formatting and existing width boundary', () => {
    render(true, true);
    deliverRegularTicks(59);
    expectDisplay('0:59', 72);
    deliverTick();
    expectDisplay('1:00', 72);
    deliverRegularTicks(539);
    expectDisplay('9:59', 72);
    deliverTick();
    expectDisplay('10:00', 80);
    expect(formatVoiceRecordingTime(10800)).toBe('180:00');
    expect(voiceRecordingPillWidth('180:00')).toBe(80);
  });

  it('does not restart the interval when rendering the same timer inputs', () => {
    render(true, true);
    deliverRegularTicks(2);
    expectDisplay('0:02', 72);
    render(true, true);
    expectDisplay('0:02', 72);
    expect(vi.getTimerCount()).toBe(1);
    deliverTick();
    expectDisplay('0:03', 72);
  });
});
