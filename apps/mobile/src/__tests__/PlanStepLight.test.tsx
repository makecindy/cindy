// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  reduceMotion: false as boolean | null,
  loopStart: vi.fn(),
  loopStop: vi.fn(),
  timing: vi.fn(),
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  StyleSheet: { create: <T,>(value: T) => value },
  View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  Animated: {
    Value: class {
      setValue() {}
      interpolate() {
        return 0;
      }
    },
    View: ({ testID }: any) => el('i', { 'data-testid': testID }),
    timing: (_value: unknown, config: unknown) => {
      h.timing(config);
      return {};
    },
    loop: () => ({ start: h.loopStart, stop: h.loopStop }),
  },
  Easing: { linear: (x: number) => x },
}));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => h.reduceMotion }));
vi.mock('@/theme', async () => {
  const tokens = await vi.importActual<typeof import('@/theme/tokens')>('@/theme/tokens');
  return { iconSize: tokens.iconSize, iconStroke: tokens.iconStroke, motionDuration: tokens.motionDuration };
});

import { PlanStepLight } from '@/session/PlanStepLight';
import { MessageListItemViewableContext } from '@/session/messageListVisibility';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

function lightState() {
  return host.querySelector('[data-testid^="message.todoStepLight."]')?.getAttribute('data-testid');
}

describe('PlanStepLight', () => {
  beforeEach(() => {
    h.reduceMotion = false;
    h.loopStart.mockClear();
    h.loopStop.mockClear();
    h.timing.mockClear();
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('breathes on a 2.4s cycle while the agent works on the step', () => {
    act(() => root.render(el(PlanStepLight, { animated: true, color: '#000' })));

    expect(lightState()).toBe('message.todoStepLight.breathing');
    expect(h.loopStart).toHaveBeenCalledTimes(1);
    const durations = h.timing.mock.calls.map(([config]) => (config as { duration: number }).duration);
    expect(durations.reduce((sum, value) => sum + value, 0)).toBe(2400);
    expect(h.timing.mock.calls.every(([config]) => (config as { useNativeDriver: boolean }).useNativeDriver)).toBe(true);
  });

  it('rests lit without a loop once the agent stops', () => {
    act(() => root.render(el(PlanStepLight, { animated: true, color: '#000' })));
    act(() => root.render(el(PlanStepLight, { animated: false, color: '#000' })));

    expect(lightState()).toBe('message.todoStepLight.steady');
    expect(h.loopStop).toHaveBeenCalledTimes(1);
  });

  it('holds still with reduced motion on or still unknown', () => {
    for (const preference of [true, null]) {
      h.reduceMotion = preference;
      act(() => root.render(el(PlanStepLight, { animated: true, color: '#000', key: String(preference) })));
      expect(lightState()).toBe('message.todoStepLight.steady');
    }
    expect(h.loopStart).not.toHaveBeenCalled();
  });

  it('holds still while its message is scrolled out of view', () => {
    act(() => root.render(
      el(MessageListItemViewableContext.Provider, { value: false }, el(PlanStepLight, { animated: true, color: '#000' })),
    ));

    expect(lightState()).toBe('message.todoStepLight.steady');
    expect(h.loopStart).not.toHaveBeenCalled();
  });
});
