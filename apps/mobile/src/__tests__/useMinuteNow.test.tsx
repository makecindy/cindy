// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  state: 'active' as string,
  listeners: new Set<(state: string) => void>(),
}));

vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return h.state;
    },
    addEventListener: (_type: string, listener: (state: string) => void) => {
      h.listeners.add(listener);
      return { remove: () => h.listeners.delete(listener) };
    },
  },
}));

import { useMinuteNow } from '@/utils/useMinuteNow';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MINUTE = 60_000;
const createdAt = Date.parse('2026-06-16T11:55:00.000Z');

/** A label leaf like SessionRelativeTime / MessageRelativeTimeText: formats against wall time. */
function MinutesAgo({ id }: { id: string }) {
  useMinuteNow();
  return el('span', { 'data-id': id }, String(Math.floor((Date.now() - createdAt) / MINUTE)));
}

function setAppState(next: string) {
  h.state = next;
  for (const listener of Array.from(h.listeners)) listener(next);
}

let host: HTMLDivElement;
let root: Root;

function label(id: string) {
  return host.querySelector(`[data-id="${id}"]`)?.textContent;
}

describe('useMinuteNow', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-16T12:00:30.000Z'));
    h.state = 'active';
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('shares one timer across every subscribed label and ticks on minute boundaries', () => {
    act(() => root.render(el('div', {}, el(MinutesAgo, { id: 'a' }), el(MinutesAgo, { id: 'b' }), el(MinutesAgo, { id: 'c' }))));
    expect(vi.getTimerCount()).toBe(1);
    expect(h.listeners.size).toBe(1);
    expect(label('a')).toBe('5');

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(label('a')).toBe('6');
    expect(label('c')).toBe('6');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('pauses while locked and refreshes every label at once on return to active', () => {
    act(() => root.render(el('div', {}, el(MinutesAgo, { id: 'a' }), el(MinutesAgo, { id: 'b' }))));

    act(() => setAppState('inactive'));
    act(() => setAppState('background'));
    expect(vi.getTimerCount()).toBe(0);

    // Locked for 23 minutes: no tick runs in the background.
    act(() => {
      vi.advanceTimersByTime(23 * MINUTE);
    });
    expect(label('a')).toBe('5');

    act(() => setAppState('active'));
    expect(label('a')).toBe('28');
    expect(label('b')).toBe('28');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('clears the timer and the AppState listener when the last label unmounts', () => {
    act(() => root.render(el(MinutesAgo, { id: 'a' })));
    expect(vi.getTimerCount()).toBe(1);

    act(() => root.render(el('div')));
    expect(vi.getTimerCount()).toBe(0);
    expect(h.listeners.size).toBe(0);
  });
});
