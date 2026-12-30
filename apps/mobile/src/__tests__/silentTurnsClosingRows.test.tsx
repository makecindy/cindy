// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { createRequire } from 'node:module';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileMessageRenderItem, MobileSilentTurnsItem } from '@/session/messageRenderModel';

const require = createRequire(import.meta.url);
const LIST_MODULE = require.resolve('@legendapp/list/react-native').replace('react-native.web.js', 'react-native.mjs');
const FRAME = 16;
const HEADER = 24;
const TITLE_BOTTOM = 22;
const MESSAGE = 300;
const ROW = 60;
const LAYOUT_EVENT_FRAMES = 3;

type Style = Record<string, unknown>;
type Laid = HTMLElement & { laidStyle?: Style; onLaid?: (event: unknown) => void; reported?: number; reporting?: boolean };
const phone = { reduceMotion: true };

function flatten(style: unknown): Style {
  return Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : (style ?? {}) as Style;
}

class Value {
  static moved = (_value: Value) => {};
  private listeners = new Map<string, (state: { value: number }) => void>();
  private nextListener = 0;
  private boundStyles = 0;
  stopMotion: (() => void) | null = null;
  constructor(public current: number) {}
  bindStyle() {
    this.boundStyles += 1;
    return () => queueMicrotask(() => {
      this.boundStyles -= 1;
      if (this.boundStyles === 0) this.stopAnimation();
    });
  }
  setValue(next: number) {
    this.current = next;
    Value.moved(this);
    for (const listener of [...this.listeners.values()]) listener({ value: next });
  }
  addListener(listener: (state: { value: number }) => void) {
    const id = String(++this.nextListener);
    this.listeners.set(id, listener);
    return id;
  }
  removeListener(id: string) { this.listeners.delete(id); }
  stopAnimation(read?: (value: number) => void) {
    this.stopMotion?.();
    read?.(this.current);
  }
  interpolate({ inputRange: [from, to], outputRange: [low, high] }: { inputRange: number[]; outputRange: (number | string)[] }) {
    if (typeof low !== 'number' || typeof high !== 'number') return low;
    const read = () => low + Math.min(1, Math.max(0, (this.current - from!) / (to! - from!))) * (high - low);
    return { get current() { return read(); } };
  }
}

function heightOf(node: Laid): number {
  const { height } = node.laidStyle ?? {};
  if (height instanceof Value) return height.current;
  if (typeof height === 'number') return height;
  return [...node.children].reduce((total, child) => {
    return (child as Laid).laidStyle?.position === 'absolute' ? total : total + heightOf(child as Laid);
  }, 0);
}

function afterFrames(frames: number, run: () => void) {
  requestAnimationFrame(() => frames > 1 ? afterFrames(frames - 1, run) : run());
}

function reportLayouts(root: HTMLElement) {
  for (const node of root.querySelectorAll<Laid>('div')) {
    if (!node.onLaid) continue;
    if (node.reporting || node.reported === heightOf(node)) continue;
    node.reporting = true;
    afterFrames(LAYOUT_EVENT_FRAMES, () => {
      node.reporting = false;
      const height = heightOf(node);
      node.reported = height;
      if (node.isConnected) act(() => node.onLaid?.({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height } } }));
    });
  }
}

const Host = React.forwardRef<unknown, { style?: unknown; onLayout?: (event: unknown) => void; children?: React.ReactNode }>(
  ({ style, onLayout, children }, ref) => {
    const node = React.useRef<Laid | null>(null);
    const { height } = flatten(style);
    React.useInsertionEffect(() => height instanceof Value ? height.bindStyle() : undefined, [height]);
    React.useImperativeHandle(ref, () => ({
      measure(read: (x: number, y: number, width: number, height: number) => void) {
        if (node.current) read(0, 0, 400, heightOf(node.current));
      },
    }));
    return React.createElement('div', { ref: (laid: Laid | null) => {
      node.current = laid;
      if (laid) Object.assign(laid, { laidStyle: flatten(style), onLaid: onLayout });
    } }, children);
  });

const Pressable = ({ onPress, children }: { onPress(): void; children: React.ReactNode }) =>
  React.createElement('div', { 'data-tap': true, onClick: onPress, ref: (laid: Laid | null) => {
    if (laid) laid.laidStyle = { height: HEADER };
  } }, children);

function MessageWithActions() {
  const [appear] = React.useState(() => new Value(1));
  React.useEffect(() => { if (phone.reduceMotion) appear.setValue(1); }, [appear]);
  return <Host style={{ height: MESSAGE }}><Host style={{ opacity: appear }} /></Host>;
}

function timing(value: Value, { toValue, duration, useNativeDriver }: { toValue: number; duration: number; useNativeDriver: boolean }) {
  let frame = 0;
  let stop = () => {};
  return {
    start(done?: (result: { finished: boolean }) => void) {
      if (useNativeDriver) return done?.({ finished: true });
      const end = (finished: boolean) => {
        if (value.stopMotion !== stop) return;
        value.stopMotion = null;
        done?.({ finished });
      };
      stop = () => {
        cancelAnimationFrame(frame);
        end(false);
      };
      value.stopMotion?.();
      value.stopMotion = stop;
      const from = value.current;
      let elapsed = 0;
      const step = () => {
        const progress = duration === 0 ? 1 : Math.min(1, elapsed / duration);
        value.setValue(from + progress * (toValue - from));
        if (progress === 1) return end(true);
        elapsed += FRAME;
        frame = requestAnimationFrame(() => act(step));
      };
      step();
    },
    stop() { stop(); },
  };
}

async function mountChat(os: 'android' | 'ios', arrives = false) {
  vi.stubGlobal('nativeFabricUIManager', {});
  // reset-modules: the list library reads Platform.OS and the renderer once at module load
  vi.resetModules();
  vi.doMock('react', () => React);
  vi.doMock('react-native', () => ({
    Animated: { Value, View: Host, ScrollView: Host, event: () => () => {}, timing },
    Dimensions: { get: () => ({ width: 400, height: 800 }) },
    Easing: { ease: (n: number) => n, inOut: (curve: unknown) => curve },
    I18nManager: { isRTL: false },
    PixelRatio: { get: () => 2, roundToNearestPixel: (value: number) => value },
    Platform: { OS: os },
    Pressable,
    RefreshControl: Host,
    ScrollView: Host,
    StyleSheet: { create: <T,>(styles: T) => styles, flatten },
    Text: Host,
    View: Host,
    unstable_batchedUpdates: (run: () => void) => run(),
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  }));
  vi.doMock('lucide-react-native', () => ({ ChevronRight: () => null, Layers: () => null, Sparkles: () => null, Terminal: () => null }));
  vi.doMock('react-i18next', () => ({ initReactI18next: { type: '3rdParty', init() {} }, useTranslation: () => ({ t: (key: string) => key }) }));
  vi.doMock('@/components/AppText', () => ({ Text: () => null }));
  vi.doMock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => unknown) => make({}) }));
  vi.doMock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => phone.reduceMotion }));
  vi.doMock('@/session/CompanionTaskLinks', () => ({ useStartedTasksAttention: () => null, TaskAttentionDot: () => null }));
  vi.doMock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
  vi.doMock('@legendapp/list/react-native', () => import(LIST_MODULE));
  const { LegendList } = await import(LIST_MODULE) as { LegendList: React.ComponentType<Record<string, unknown>> };
  const { SilentTurns } = await import('@/session/SilentTurns');
  const fold: MobileSilentTurnsItem = {
    type: 'silent_turns', key: 'fold', preview: '',
    turns: [{ turnId: 'one', items: ['letter', 'work'].map(key => ({ type: 'message', key, message: {} }) as unknown as MobileMessageRenderItem) }],
  };
  const gate = { isEntering: () => arrives, settle: () => {} };
  const chat = (folded: boolean) => <LegendList
    data={['before', ...(folded ? ['fold'] : ['letter', 'work']), 'next', 'last']}
    keyExtractor={(key: string) => key}
    estimatedItemSize={ROW}
    recycleItems={false}
    maintainVisibleContentPosition={{ data: false, size: true }}
    renderItem={({ item }: { item: string }) => item === 'fold'
      ? <Host style={{ name: 'fold' }}>
        <SilentTurns item={fold} gate={gate} revealKey={null} renderItem={child => <MessageWithActions key={child.key} />} />
      </Host>
      : <Host style={{ name: item, height: item === 'letter' || item === 'work' ? MESSAGE : ROW }} />}
  />;
  const view = render(chat(!arrives));
  const root = view.container;
  let shownAheadOfReact: { fold: number; gap: number }[] | null = null;
  Value.moved = value => {
    if (shownAheadOfReact && [...root.querySelectorAll<Laid>('div')].some(node => Object.values(node.laidStyle ?? {}).includes(value))) {
      const [fold, next] = [row('fold'), row('next')];
      shownAheadOfReact.push({ fold: fold.bottom - fold.top, gap: next.top - fold.bottom });
    }
    reportLayouts(root);
  };
  const observer = new MutationObserver(() => reportLayouts(root));
  observer.observe(root, { attributes: true, childList: true, subtree: true });
  const container = (name: string) => {
    let node = [...root.querySelectorAll<Laid>('div')].find(child => child.laidStyle?.name === name)!;
    while (typeof node.laidStyle?.top !== 'number' || node.laidStyle.position !== 'absolute') node = node.parentElement as Laid;
    return node;
  };
  const row = (name: string) => {
    const node = container(name);
    const top = node.laidStyle!.top as number;
    return { top, bottom: top + heightOf(node) };
  };
  const pass = async (ms: number) => {
    for (let spent = 0; spent < ms; spent += FRAME) {
      reportLayouts(root);
      await act(async () => { await vi.advanceTimersByTimeAsync(FRAME); });
    }
  };
  await act(async () => {
    for (const scroller of root.querySelectorAll<Laid>('div')) {
      if (scroller.onLaid) scroller.onLaid({ nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 800 } } });
      break;
    }
  });
  await pass(400);
  return {
    pass,
    tap: () => act(async () => root.querySelector<HTMLElement>('[data-tap]')!.click()),
    foldHeight: () => row('fold').bottom - row('fold').top,
    headerTop: () => row('fold').top,
    title: () => {
      const body = root.querySelector('[data-tap]')?.parentElement?.parentElement?.parentElement?.parentElement as Laid | undefined;
      if (!body) return { room: 0, opacity: 0 };
      const { opacity = 1 } = body.laidStyle!;
      return { room: heightOf(body), opacity: typeof opacity === 'number' ? opacity : (opacity as { current: number }).current };
    },
    fold: () => act(async () => { view.rerender(chat(true)); }),
    tailGap: () => {
      const { height } = (container('last').parentElement as Laid).laidStyle!;
      return typeof height === 'number' ? height - row('last').bottom : 'moves apart from the rows';
    },
    whatShowsAheadOfReact: async (run: () => Promise<unknown>) => {
      const shown: { fold: number; gap: number }[] = shownAheadOfReact = [];
      await run();
      shownAheadOfReact = null;
      return shown;
    },
    gapBelow: () => row('next').top - row('fold').bottom,
  };
}

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  cleanup();
  Value.moved = () => {};
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each(['ios', 'android'] as const)('rows below a folded row that closes on %s', os => {
  it('take its place in the same frame under reduced motion', async () => {
    phone.reduceMotion = true;
    const chat = await mountChat(os);
    await chat.tap();
    await chat.pass(400);
    expect([chat.foldHeight() > MESSAGE, chat.gapBelow()]).toEqual([true, 0]);
    const headerTop = chat.headerTop();
    const shown = await chat.whatShowsAheadOfReact(chat.tap);
    expect(shown.filter(({ gap }) => gap !== 0)).toEqual([]);
    expect(chat.foldHeight()).toBe(HEADER);
    expect(chat.gapBelow()).toBe(0);
    expect(chat.headerTop()).toBe(headerTop);
  });

  it('make room for it in the same frame it opens under reduced motion', async () => {
    phone.reduceMotion = true;
    const chat = await mountChat(os);
    const headerTop = chat.headerTop();
    for (const visit of ['first', 'second']) {
      const frames: { fold: number; gap: number }[] = [];
      const shown = await chat.whatShowsAheadOfReact(async () => {
        await chat.tap();
        for (let frame = 0; frame < 12; frame += 1) {
          frames.push({ fold: chat.foldHeight(), gap: chat.gapBelow() });
          await chat.pass(FRAME);
        }
      });
      expect([visit, ...[...shown, ...frames].filter(({ gap }) => gap !== 0)]).toEqual([visit]);
      expect(chat.foldHeight()).toBeGreaterThan(MESSAGE);
      expect(chat.headerTop()).toBe(headerTop);
      await chat.tap();
      await chat.pass(400);
      expect([chat.foldHeight(), chat.gapBelow()]).toEqual([HEADER, 0]);
    }
  });

  it('stay attached to it through every step of the motion', async () => {
    phone.reduceMotion = false;
    const chat = await mountChat(os);
    await chat.tap();
    await chat.pass(1000);
    expect([chat.foldHeight() > MESSAGE, chat.gapBelow()]).toEqual([true, 0]);
    const gaps: number[] = [];
    const tail: unknown[] = [];
    const shown = await chat.whatShowsAheadOfReact(async () => {
      await chat.tap();
      gaps.push(chat.gapBelow());
      tail.push(chat.tailGap());
      while (chat.foldHeight() > HEADER) {
        await chat.pass(FRAME);
        gaps.push(chat.gapBelow());
        tail.push(chat.tailGap());
      }
    });
    expect(gaps.length).toBeGreaterThan(5);
    expect(shown.filter(({ gap }) => Math.abs(gap) >= 0.5)).toEqual([]);
    expect(Math.max(...gaps.map(Math.abs))).toBeLessThan(0.5);
    expect(new Set(tail)).toEqual(new Set([0]));
  });

  it('stay attached to it while finished messages fold into it', async () => {
    phone.reduceMotion = false;
    const chat = await mountChat(os, true);
    await chat.fold();
    const heights = [chat.foldHeight()];
    const gaps = [chat.gapBelow()];
    const shown = await chat.whatShowsAheadOfReact(async () => {
      for (let frame = 0; frame < 25; frame += 1) {
        await chat.pass(FRAME);
        heights.push(chat.foldHeight());
        gaps.push(chat.gapBelow());
      }
    });
    expect(shown.filter(({ gap }) => Math.abs(gap) >= 0.5)).toEqual([]);
    expect(heights[0]).toBeGreaterThan(MESSAGE);
    expect(heights.at(-1)).toBe(HEADER);
    expect(Math.max(...gaps.map(Math.abs))).toBeLessThan(0.5);
  });

  it('see its title only once there is room for the whole line', async () => {
    phone.reduceMotion = false;
    const chat = await mountChat(os, true);
    await chat.fold();
    const frames = [chat.title()];
    for (let frame = 0; frame < 25; frame += 1) {
      await chat.pass(FRAME);
      frames.push(chat.title());
    }
    expect(frames.filter(({ room }) => room > 0 && room < TITLE_BOTTOM).length).toBeGreaterThan(3);
    expect(frames.filter(({ room, opacity }) => opacity > 0 && room < TITLE_BOTTOM)).toEqual([]);
    expect(frames.at(-1)).toEqual({ room: HEADER, opacity: 1 });
  });

  it('close all the way from where it was when it is tapped again while opening', async () => {
    phone.reduceMotion = false;
    const chat = await mountChat(os);
    await chat.tap();
    while (chat.foldHeight() < MESSAGE) await chat.pass(FRAME);
    const [reached, headerTop] = [chat.foldHeight(), chat.headerTop()];
    expect(reached).toBeLessThan(MESSAGE * 2);
    const heights: number[] = [];
    const shown = await chat.whatShowsAheadOfReact(async () => {
      await chat.tap();
      for (let frame = 0; frame < 30; frame += 1) {
        heights.push(chat.foldHeight());
        await chat.pass(FRAME);
      }
    });
    expect(heights[0]).toBe(reached);
    expect([...heights].sort((a, b) => b - a)).toEqual(heights);
    expect([chat.foldHeight(), chat.gapBelow(), chat.headerTop()]).toEqual([HEADER, 0, headerTop]);
    expect(shown.filter(({ gap }) => Math.abs(gap) >= 0.5)).toEqual([]);
  });

  it('turn around with it when it is tapped again halfway', async () => {
    phone.reduceMotion = false;
    const chat = await mountChat(os);
    await chat.tap();
    await chat.pass(1000);
    const [opened, headerTop] = [chat.foldHeight(), chat.headerTop()];
    await chat.tap();
    await chat.pass(FRAME * 6);
    const reached = chat.foldHeight();
    expect(reached).toBeGreaterThan(HEADER);
    expect(reached).toBeLessThan(opened);
    await chat.tap();
    expect(chat.foldHeight()).toBe(reached);
    expect(chat.headerTop()).toBe(headerTop);
    await chat.pass(1000);
    expect([chat.foldHeight(), chat.headerTop()]).toEqual([opened, headerTop]);
    expect(Math.abs(chat.gapBelow())).toBeLessThan(0.5);
  });
});
