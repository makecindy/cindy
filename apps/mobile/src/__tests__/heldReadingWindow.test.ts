// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createMobileScrollMotion, useHeldReadingWindow, type MobileReadingWindowProps,
} from '../session/useHeldReadingWindow';

const window = (keys: string[], patch: Partial<MobileReadingWindowProps> = {}): MobileReadingWindowProps => ({
  items: keys.map(key => ({ key })), detachedReading: true, focusedRequestKey: 'jump:1',
  followLatestRequestKey: 0, scrollResetKey: 'session', ...patch,
});

describe('reading window while the user is scrolling', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  async function mount(first: MobileReadingWindowProps, usesAppOwnedAnchor = false, moving = () => false) {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(document.createElement('div'));
    const scrolling = { value: false };
    const isScrolling = () => scrolling.value || moving();
    let shown!: MobileReadingWindowProps;
    function Screen({ incoming }: { incoming: MobileReadingWindowProps }) {
      shown = useHeldReadingWindow(incoming, isScrolling, usesAppOwnedAnchor);
      return null;
    }
    const render = (incoming: MobileReadingWindowProps) =>
      act(async () => root.render(createElement(Screen, { incoming })));
    await render(first);
    return {
      scrolling, render, shown: () => shown.items.map(item => item.key),
      detached: () => shown.detachedReading,
      tick: () => act(async () => { vi.advanceTimersByTime(100); }),
      dispose: () => act(async () => root.unmount()),
    };
  }

  const reading = window(['q16', 'q17']);
  const older = window(['q11', 'q16', 'q17']);
  const joined = window(['q7', 'q11', 'q16', 'q17', 'q90'], { detachedReading: false });

  it.each([['older messages', older], ['the latest messages', joined]] as const)(
    'keeps the rows on screen until scrolling stops before showing %s', async (_name, next) => {
      const h = await mount(reading);
      h.scrolling.value = true;
      await h.render(next);
      await h.tick();
      expect(h.shown()).toEqual(['q16', 'q17']);
      expect(h.detached()).toBe(true);
      h.scrolling.value = false;
      await h.tick();
      expect(h.shown()).toEqual(next.items.map(item => item.key));
      expect(h.detached()).toBe(next.detachedReading);
      await h.dispose();
    });

  it('waits for a scroll-to-top animation that no touch or momentum flag reports', async () => {
    const motion = createMobileScrollMotion();
    const h = await mount(reading, false, motion.isMoving);
    motion.note(4000, false);
    await h.render(older);
    for (let offset = 3600; offset >= 0; offset -= 400) {
      await act(async () => { vi.advanceTimersByTime(100); });
      motion.note(offset, false);
      expect(h.shown()).toEqual(['q16', 'q17']);
    }
    await h.tick();
    await h.tick();
    expect(h.shown()).toEqual(['q11', 'q16', 'q17']);
    await h.dispose();
  });

  it('does not wait for the list positioning itself or for a resting offset', async () => {
    const motion = createMobileScrollMotion();
    motion.note(800, true);
    expect(motion.isMoving()).toBe(false);
    motion.note(900, false);
    expect(motion.isMoving()).toBe(true);
    await act(async () => { vi.advanceTimersByTime(200); });
    motion.note(900, false);
    expect(motion.isMoving()).toBe(false);
  });

  it.each([['older messages', older], ['the latest messages', joined]] as const)(
    'still holds %s after the jump highlight expires mid-scroll', async (_name, next) => {
      const h = await mount(reading);
      h.scrolling.value = true;
      await h.render(next);
      expect(h.shown()).toEqual(['q16', 'q17']);
      await h.render({ ...next, focusedRequestKey: null });
      await h.tick();
      expect(h.shown()).toEqual(['q16', 'q17']);
      expect(h.detached()).toBe(true);
      h.scrolling.value = false;
      await h.tick();
      expect(h.shown()).toEqual(next.items.map(item => item.key));
      await h.dispose();
    });

  it('holds rows that arrive in the same update as the highlight expiry', async () => {
    const h = await mount(reading);
    h.scrolling.value = true;
    await h.render({ ...older, focusedRequestKey: null });
    expect(h.shown()).toEqual(['q16', 'q17']);
    await h.dispose();
  });

  it.each([
    ['a new jump target', { focusedRequestKey: 'jump:2' }],
    ['the latest messages button', { followLatestRequestKey: 1 }],
    ['another session', { scrollResetKey: 'other' }],
  ])('still moves at once for %s after the highlight expired', async (_name, request) => {
    const h = await mount(reading);
    h.scrolling.value = true;
    await h.render({ ...reading, focusedRequestKey: null });
    await h.render({ ...joined, focusedRequestKey: null, ...request });
    expect(h.shown()).toEqual(joined.items.map(item => item.key));
    await h.dispose();
  });

  it('shows changes immediately when nobody is scrolling', async () => {
    const h = await mount(reading);
    await h.render(older);
    expect(h.shown()).toEqual(['q11', 'q16', 'q17']);
    await h.dispose();
  });

  it('does not delay appended rows or a request to move somewhere else', async () => {
    const h = await mount(reading);
    h.scrolling.value = true;
    await h.render(window(['q16', 'q17', 'q18']));
    expect(h.shown()).toEqual(['q16', 'q17', 'q18']);
    await h.render({ ...joined, followLatestRequestKey: 1 });
    expect(h.shown()).toEqual(joined.items.map(item => item.key));
    await h.dispose();
  });

  it('leaves older pages to the Android anchor transaction', async () => {
    const h = await mount(reading, true);
    h.scrolling.value = true;
    await h.render(older);
    expect(h.shown()).toEqual(['q11', 'q16', 'q17']);
    await h.dispose();
  });
});
