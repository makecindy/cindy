// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { inFlightRebalances, prefetchedRebalances } from '@/session/sessionRebalanceCache';
import {
  SESSION_REBALANCE_REFRESH_MS,
  useMobileSessionRebalancePrefetch,
} from '@/session/sessionRebalancePrompt';

const h = vi.hoisted(() => ({
  focused: true,
  appState: 'active' as string,
  listeners: new Set<(state: string) => void>(),
}));

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      h.listeners.add(listener);
      return { remove: () => h.listeners.delete(listener) };
    },
  },
}));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Input = Parameters<typeof useMobileSessionRebalancePrefetch>[0];

const REFRESH = SESSION_REBALANCE_REFRESH_MS;
const FIFTEEN_MINUTES = 15 * 60_000;
const REQUEST = ['host', PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'rebalance-suggestion', sessionId: 'session' }]];

function mount(overrides: Partial<Input> = {}) {
  const invoke = vi.fn(async (): Promise<unknown> => null);
  const input: Input = { invoke, hostDeviceId: 'host', sessionId: 'session', idle: true, ...overrides };
  const hooked = renderHook((next: Partial<Input> = {}) => {
    Object.assign(input, next);
    useMobileSessionRebalancePrefetch(input);
  });
  const focus = (value: boolean) => act(() => { h.focused = value; hooked.rerender({}); });
  return { invoke, rerender: hooked.rerender, focus, unmount: hooked.unmount };
}

async function elapse(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function appState(next: string) {
  act(() => {
    h.appState = next;
    for (const listener of [...h.listeners]) listener(next);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  h.focused = true;
  h.appState = 'active';
  h.listeners.clear();
  inFlightRebalances.clear();
  prefetchedRebalances.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useMobileSessionRebalancePrefetch', () => {
  it('sends no request while the session screen is not focused', async () => {
    h.focused = false;
    const { invoke } = mount();
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('prefetches at once and then on every refresh tick while the screen is focused and the app is active', async () => {
    const { invoke } = mount();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenLastCalledWith(...REQUEST);
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('stops polling once the session is no longer idle and prefetches again when it is', async () => {
    const { invoke, rerender } = mount();
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(2);
    rerender({ idle: false });
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).toHaveBeenCalledTimes(2);
    rerender({ idle: true });
    expect(invoke).toHaveBeenCalledTimes(3);
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it.each(['background', 'inactive'])('sends no request while the app is %s, even when the screen is focused', async (state) => {
    h.appState = state;
    const { invoke } = mount();
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['background', 'inactive'])('stops polling when the app becomes %s and polls again at once when it is active', async (state) => {
    const { invoke } = mount();
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(2);
    appState(state);
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).toHaveBeenCalledTimes(2);
    appState('active');
    expect(invoke).toHaveBeenCalledTimes(3);
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('does not poll a screen that becomes focused while the app is in the background', async () => {
    h.focused = false;
    h.appState = 'background';
    const { invoke, focus } = mount();
    await elapse(REFRESH);
    focus(true);
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).not.toHaveBeenCalled();
    appState('active');
    expect(invoke).toHaveBeenCalledTimes(1);
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('ignores app state changes while the screen is blurred and prefetches when it is focused again', async () => {
    h.focused = false;
    const { invoke, focus } = mount();
    await elapse(REFRESH);
    appState('background');
    appState('active');
    expect(invoke).not.toHaveBeenCalled();
    focus(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('stops polling while the screen is blurred and prefetches again at once when it is focused', async () => {
    const { invoke, focus } = mount();
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(2);
    focus(false);
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).toHaveBeenCalledTimes(2);
    focus(true);
    expect(invoke).toHaveBeenCalledTimes(3);
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('sends no request without a computer or without a session', async () => {
    const noComputer = mount({ hostDeviceId: '' });
    const noSession = mount({ sessionId: '' });
    await elapse(FIFTEEN_MINUTES);
    expect(noComputer.invoke).not.toHaveBeenCalled();
    expect(noSession.invoke).not.toHaveBeenCalled();
  });

  it('joins a pending request on a focus regain instead of sending a second one', async () => {
    let finish!: () => void;
    const invoke = vi.fn(() => new Promise<unknown>((resolve) => { finish = () => resolve(null); }));
    const { focus } = mount({ invoke });
    focus(false);
    focus(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    finish();
    await act(async () => {});
    await elapse(REFRESH);
    expect(invoke).toHaveBeenCalledTimes(2);
    finish();
    await act(async () => {});
  });

  it('removes the refresh interval on unmount', async () => {
    const { invoke, unmount } = mount();
    unmount();
    await elapse(FIFTEEN_MINUTES);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('keeps a single app state subscription while mounted and removes it on unmount', () => {
    const { focus, rerender, unmount } = mount();
    expect(h.listeners.size).toBe(1);
    appState('background');
    focus(false);
    rerender({ idle: false });
    rerender({ idle: true });
    expect(h.listeners.size).toBe(1);
    unmount();
    expect(h.listeners.size).toBe(0);
  });
});
