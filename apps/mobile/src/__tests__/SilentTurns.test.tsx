// @vitest-environment jsdom
import { act, createElement as el, useLayoutEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  reduceMotion: false as boolean | null,
  heightMotions: [] as number[],
  openingHeights: [] as number[],
  startHeights: [] as number[],
  screenHeight: 800,
  attention: null as { status: 'needs-action' | 'error'; label: string } | null,
}));

vi.mock('react-native', () => ({
  useWindowDimensions: () => ({ height: h.screenHeight }),
  View: ({ children, onLayout }: any) => {
    useLayoutEffect(() => { onLayout?.({ nativeEvent: { layout: { height: 300 } } }); }, []);
    return el('div', null, children);
  },
  Pressable: ({ children, onPress, accessibilityRole, accessibilityState, accessibilityLabel }: any) => el('button', {
    onClick: onPress, role: accessibilityRole, 'aria-label': accessibilityLabel, 'aria-expanded': accessibilityState?.expanded,
  }, children),
  ActivityIndicator: () => null,
  StyleSheet: { create: (styles: unknown) => styles },
  Easing: { ease: (t: number) => t * t, inOut: (curve: (t: number) => number) => (t: number) => t < 0.5 ? curve(t * 2) / 2 : 1 - curve((1 - t) * 2) / 2 },
  Animated: {
    View: ({ children, onLayout, style }: any) => {
      useLayoutEffect(() => { onLayout?.({ nativeEvent: { layout: { height: 300 } } }); }, []);
      return el('span', { 'data-body-height': onLayout ? style.height?.current ?? 'auto' : undefined }, children);
    },
    Value: class {
      constructor(public current: number) {}
      setValue(value: number) { this.current = value; }
      addListener() { return ''; }
      removeListener() {}
      stopAnimation(read: (value: number) => void) { read(this.current); }
      interpolate() { return '0deg'; }
    },
    timing: (value: any, options: any) => ({
      start(done?: (result: { finished: boolean }) => void) {
        if (!options.useNativeDriver && options.duration > 0) {
          h.heightMotions.push(options.toValue);
          h.startHeights.push(value.current);
        }
        value.setValue(options.toValue);
        done?.({ finished: true });
      },
      stop() {},
    }),
  },
}));
vi.mock('@legendapp/list/react-native', () => ({ useSyncLayout: () => () => {} }));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, Layers: () => null }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, numberOfLines }: any) => el('span', { 'data-lines': numberOfLines }, children),
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => unknown) => make({}) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => h.reduceMotion }));
vi.mock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init() {} }, useTranslation: () => ({ t: (key: string, values: { count: number }) => `${key}:${values.count}` }) }));
vi.mock('@/session/CompanionTaskLinks', () => ({
  useStartedTasksAttention: () => h.attention,
  TaskAttentionDot: ({ status }: any) => el('i', { 'data-status': status }),
}));
vi.mock('@/session/disclosureOpening', async importOriginal => {
  const { animateDisclosureOpening } = await importOriginal<typeof import('@/session/disclosureOpening')>();
  return { animateDisclosureOpening: (height: any, toValue: number, onOpened: () => void) => {
    h.heightMotions.push(toValue);
    h.startHeights.push(height.current);
    const setValue = height.setValue.bind(height);
    height.setValue = (value: number) => { h.openingHeights.push(value); setValue(value); };
    return animateDisclosureOpening(height, toValue, onOpened);
  } };
});
vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));

import { __test_internals as memory } from '@/session/expandedBlockMemory';
import type { MobileMessageRenderItem, MobileSilentTurnsItem } from '@/session/messageRenderModel';
import { SilentTurns } from '@/session/SilentTurns';
import { disclosureOpeningShift, ProcessDisclosureViewport } from '@/session/useProcessDisclosureViewport';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let node: HTMLDivElement;
const entering = new Set<string>();
const settle = vi.fn((turnId: string) => { entering.delete(turnId); });
const gate = { isEntering: (turnId: string) => entering.has(turnId), settle };
const inspect = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  memory.reset();
  entering.clear();
  settle.mockClear();
  inspect.mockClear();
  h.reduceMotion = false;
  h.heightMotions = [];
  h.startHeights = [];
  h.openingHeights = [];
  h.screenHeight = 800;
  h.attention = null;
  node = document.createElement('div');
  root = createRoot(node);
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); });

const fold = (turnIds: string[], preview = 'Filed'): MobileSilentTurnsItem => ({
  type: 'silent_turns', key: `silent-turns-${turnIds[0]}`, preview,
  turns: turnIds.map(turnId => ({ turnId, items: ['letter', 'work', 'reply']
    .map(part => ({ type: 'message', key: `${turnId}-${part}`, message: {} }) as unknown as MobileMessageRenderItem) })),
});
const show = (item: MobileSilentTurnsItem, revealKey: string | null = null, followOpening?: () => (shownHeight: number) => void) => act(async () => root.render(
  el(ProcessDisclosureViewport.Provider, { value: inspect }, el(SilentTurns, {
    item, gate, revealKey, followOpening, renderItem: (child: MobileMessageRenderItem): ReactNode => el('p', { key: child.key, 'data-key': child.key }),
  }))));
const header = () => node.querySelector('button')!;
const shown = () => [...node.querySelectorAll('[data-key]')].map(child => child.getAttribute('data-key'));
const tap = () => act(async () => header().click());
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const stall = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
const press = async () => { await tap(); await pass(1000); };
const partsOf = (...turnIds: string[]) => turnIds.flatMap(id => [`${id}-letter`, `${id}-work`, `${id}-reply`]);

describe('the folded row', () => {
  it('counts every tap that lands before the row has drawn again', async () => {
    await show(fold(['one']));
    await act(async () => { header().click(); header().click(); });
    expect(header().getAttribute('aria-expanded')).toBe('false');
    await act(async () => { for (let tap = 0; tap < 3; tap += 1) header().click(); });
    expect(header().getAttribute('aria-expanded')).toBe('true');
  });

  it('starts closed as one line and opens to every original message in order', async () => {
    await show(fold(['one', 'two']));
    expect(header().getAttribute('role')).toBe('button');
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(header().getAttribute('aria-label')).toBe('chat.silentTurns.title:2 · Filed');
    expect(header().querySelector('[data-lines="1"]')!.textContent).toBe('chat.silentTurns.title:2 · Filed');
    expect(shown()).toEqual([]);
    await press();
    expect(header().getAttribute('aria-expanded')).toBe('true');
    expect(shown()).toEqual(partsOf('one', 'two'));
    expect(h.heightMotions).toContain(300);
    await press();
    expect(shown()).toEqual([]);
    expect(h.heightMotions.at(-1)).toBe(0);
  });

  it('asks the list to hold the reading position with the height that will disappear', async () => {
    await show(fold(['one']));
    await press();
    expect(inspect).toHaveBeenLastCalledWith(0);
    await press();
    expect(inspect).toHaveBeenLastCalledWith(300);
  });

  it('moves only what fits on the screen and leaves taller content at its full height', async () => {
    h.screenHeight = 200;
    await show(fold(['one', 'two']));
    await press();
    expect(h.heightMotions.at(-1)).toBe(200);
    expect(node.querySelectorAll('[data-body-height]')[1]!.getAttribute('data-body-height')).toBe('auto');
    await act(async () => header().click());
    expect([h.startHeights.at(-1), h.heightMotions.at(-1)]).toEqual([200, 0]);
  });

  it('reports how much is shown while it opens and stops once it closes', async () => {
    const shown = vi.fn();
    const followOpening = vi.fn(() => shown);
    await show(fold(['one', 'two']), null, followOpening);
    expect(followOpening).not.toHaveBeenCalled();
    await act(async () => header().click());
    expect(shown).toHaveBeenLastCalledWith(300);
    shown.mockClear();
    await act(async () => header().click());
    expect(followOpening).toHaveBeenCalledTimes(1);
    expect(shown).not.toHaveBeenCalled();
  });

  it('keeps opening step by step when the phone is busy, instead of skipping to the end', async () => {
    await show(fold(['one', 'two']));
    await tap();
    stall(170);
    await pass(20);
    await pass(60);
    stall(170);
    await pass(400);
    const steps = h.openingHeights.map((height, index) => height - (h.openingHeights[index - 1] ?? 0));
    expect(h.openingHeights.at(-1)).toBe(300);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...steps)).toBeLessThan(300 * 0.2);
  });

  it('turns around from the height it has reached when tapped again on the way open', async () => {
    await show(fold(['one', 'two']));
    await tap();
    await pass(100);
    const reached = h.openingHeights.at(-1)!;
    expect(reached).toBeGreaterThan(0);
    expect(reached).toBeLessThan(300);
    await tap();
    expect([h.startHeights.at(-1), h.heightMotions.at(-1)]).toEqual([reached, 0]);
    const drawn = h.openingHeights.length;
    await pass(1000);
    expect(h.openingHeights).toHaveLength(drawn);
    expect(shown()).toEqual([]);
  });

  it('leaves out the separator when there is no closing text', async () => {
    await show(fold(['one'], ''));
    expect(header().textContent).toBe('chat.silentTurns.title:1');
    expect(header().getAttribute('aria-label')).toBe('chat.silentTurns.title:1');
  });

  it('shows and announces a handoff that needs attention', async () => {
    h.attention = { status: 'needs-action', label: 'Waiting' };
    await show(fold(['one']));
    expect(node.querySelector('[data-status="needs-action"]')).not.toBeNull();
    expect(header().getAttribute('aria-label')).toBe('chat.silentTurns.title:1 · Filed · Waiting');
  });

  it('switches directly under reduced motion', async () => {
    h.reduceMotion = true;
    entering.add('one');
    await show(fold(['one']));
    expect(shown()).toEqual([]);
    await press();
    expect(shown()).toEqual(partsOf('one'));
    expect(h.heightMotions).toEqual([]);
  });
});

describe('expanded state', () => {
  it('survives remounting, older turns loading in front and new turns merging behind', async () => {
    await show(fold(['two']));
    await press();
    await act(async () => root.render(null));
    await show(fold(['two']));
    expect(shown()).toEqual(partsOf('two'));
    await show(fold(['one', 'two']));
    expect(shown()).toEqual(partsOf('one', 'two'));
    await show(fold(['one', 'two', 'three']));
    expect(shown()).toEqual(partsOf('one', 'two', 'three'));
    await press();
    expect(shown()).toEqual([]);
    await show(fold(['two', 'three']));
    expect(shown()).toEqual([]);
  });
});

describe('a turn that folds in front of the reader', () => {
  it('collapses only the arriving turn and never opens the turns folded before it', async () => {
    await show(fold(['one']));
    h.heightMotions = [];
    const seen: string[][] = [];
    const observer = new MutationObserver(() => { seen.push(shown() as string[]); });
    observer.observe(node, { childList: true, subtree: true });
    entering.add('two');
    await show(fold(['one', 'two']));
    observer.disconnect();
    expect(settle).toHaveBeenCalledWith('two');
    expect(h.heightMotions.at(-1)).toBe(0);
    expect(seen.flat().some(key => key.startsWith('one-'))).toBe(false);
    expect(shown()).toEqual([]);
    expect(header().getAttribute('aria-expanded')).toBe('false');
  });

  it('opens as one piece after turns folded one by one', async () => {
    entering.add('one');
    await show(fold(['one']));
    entering.add('two');
    await show(fold(['one', 'two']));
    h.heightMotions = [];
    await press();
    expect(shown()).toEqual(partsOf('one', 'two'));
    expect(h.heightMotions).toEqual([300]);
  });

  it('does not animate a turn that folded while the reader was away', async () => {
    await show(fold(['one']));
    h.heightMotions = [];
    await show(fold(['one', 'two']));
    expect(h.heightMotions).toEqual([]);
    expect(shown()).toEqual([]);
  });
});

describe('making room for what opens', () => {
  const screen = { viewportTop: 100, viewportBottom: 700 };
  const shift = (headerTop: number, shownHeight: number) =>
    disclosureOpeningShift({ ...screen, headerTop, headerBottom: headerTop + 20, shownHeight });

  it('moves up with the content when the row sits at the bottom, up to a set share of the screen', () => {
    expect(shift(680, 0)).toBe(0);
    expect(shift(680, 50)).toBe(50);
    expect(shift(680, 5000)).toBe(360);
  });

  it('stays put when there is room below, and never pushes the row off the top', () => {
    expect(shift(200, 5000)).toBe(0);
    expect(shift(500, 100)).toBe(0);
    expect(disclosureOpeningShift({ viewportTop: 100, viewportBottom: 200, headerTop: 110, headerBottom: 190, shownHeight: 5000 })).toBe(10);
  });
});

describe('jumping to a folded message', () => {
  it('opens at full height without animating and can be closed again', async () => {
    await show(fold(['one', 'two']));
    h.heightMotions = [];
    await show(fold(['one', 'two']), 'search-1');
    expect(shown()).toEqual(partsOf('one', 'two'));
    expect(h.heightMotions).toEqual([]);
    expect(node.querySelectorAll('[data-body-height="auto"]')).toHaveLength(2);
    await press();
    expect(shown()).toEqual([]);
    await show(fold(['one', 'two']), 'search-1');
    expect(shown()).toEqual([]);
    await show(fold(['one', 'two']), 'search-2');
    expect(shown()).toEqual(partsOf('one', 'two'));
  });
});
