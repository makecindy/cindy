// @vitest-environment jsdom
import { act, createElement as el, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Running = { value: { current: number }; from: number; to: number; duration: number; elapsed: number; done?: (result: { finished: boolean }) => void };
const h = vi.hoisted(() => ({
  reduceMotion: false as boolean | null,
  running: new Set<any>(),
  contentHeight: 200,
  layouts: new Set<() => void>(),
  values: 0,
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  const flatten = (style: any): Record<string, any> => Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten)) : style && typeof style === 'object' ? style : {};
  const useLayout = (onLayout: ((event: any) => void) | undefined, measure: () => number) => {
    const latest = React.useRef({ onLayout, measure });
    latest.current = { onLayout, measure };
    const measured = React.useRef<number | null>(null);
    React.useEffect(() => {
      const run = () => {
        const height = latest.current.measure();
        if (!latest.current.onLayout || measured.current === height) return;
        measured.current = height;
        latest.current.onLayout({ nativeEvent: { layout: { height } } });
      };
      h.layouts.add(run);
      return () => { h.layouts.delete(run); };
    }, []);
  };
  const AnimatedView = ({ children, onLayout, style }: any) => {
    const flat = flatten(style);
    const node = React.useRef<any>(null);
    useLayout(onLayout, () => h.contentHeight);
    React.useLayoutEffect(() => { if (node.current) node.current.motion = { style: flat, rotate: flat.transform?.[0].rotate }; });
    return React.createElement('div', { ref: node, 'data-details': onLayout ? '' : undefined, 'data-turn': flat.transform ? '' : undefined }, children);
  };
  return {
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Easing: { out: (curve: unknown) => curve, quad: (progress: number) => progress },
    View: ({ children, onLayout, testID }: any) => {
      useLayout(onLayout, () => h.contentHeight);
      return React.createElement('div', { 'data-testid': testID }, children);
    },
    Pressable: ({ children, onPress, accessibilityState, disabled, testID }: any) => React.createElement('button', {
      onClick: onPress, disabled, 'data-testid': testID, 'aria-expanded': accessibilityState?.expanded }, children),
    Animated: {
      View: AnimatedView,
      Value: class {
        constructor(public current: number) { h.values++; }
        setValue(value: number) { this.current = value; }
        interpolate() { return this; }
      },
      timing: (value: { current: number }, options: { toValue: number; duration: number }) => {
        let run: Running | undefined;
        return {
          start(done?: Running['done']) {
            if (options.duration === 0) { value.current = options.toValue; done?.({ finished: true }); return; }
            run = { value, from: value.current, to: options.toValue, duration: options.duration, elapsed: 0, done };
            h.running.add(run);
          },
          stop() { if (run && h.running.delete(run)) run.done?.({ finished: false }); },
        };
      },
    },
  };
});
vi.mock('lucide-react-native', () => ({ Check: () => null, ChevronRight: () => null, CircleAlert: () => null, LoaderCircle: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: any) => el('span', null, children) }));
vi.mock('@/components/LoopMotion', () => ({ LoopMotion: ({ children }: any) => children, LoopClock: ({ children }: any) => children }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => false }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => h.reduceMotion }));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (factory: (colors: unknown) => unknown) => factory(tokens.lightColors) };
});
import { TurnTopAnchorReleaseContext } from '@/session/disclosureMotion';
import { SubagentConversation } from '@/session/SubagentConversation';
import { ToolActivityRow } from '@/session/ToolActivityRow';
import { ProcessDisclosureViewport, useProcessDisclosureViewport } from '@/session/useProcessDisclosureViewport';
import { __test_internals as memory } from '@/session/expandedBlockMemory';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const DURATION = 120;
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  h.values = 0;
  memory.reset();
  h.reduceMotion = false; h.contentHeight = 200; h.running.clear(); h.layouts.clear();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); });

const row = (id = 'step', output: ReactNode = 'output', status: 'running' | 'done' = 'running', hasDetails = true) => el(ToolActivityRow, {
  key: id, blockId: `toolrow-${id}`, label: id, status, hasError: false, hasDetails, children: output,
});
const show = (...rows: ReactNode[]) => act(() => root.render(rows));
const layout = () => act(() => { [...h.layouts].forEach(run => run()); });
const advance = (ms: number) => act(() => {
  for (const run of [...h.running]) {
    run.elapsed = Math.min(run.duration, run.elapsed + ms);
    run.value.current = run.from + (run.to - run.from) * (run.elapsed / run.duration);
    if (run.elapsed === run.duration) { h.running.delete(run); run.done?.({ finished: true }); }
  }
});
const details = () => host.querySelector<any>('[data-details]');
const opacity = (): number | null => { const value = details()?.motion.style.opacity; return value?.current ?? value ?? null; };
const turn = (): number => {
  const rotate = host.querySelector<any>('[data-turn]')?.motion.rotate;
  return rotate === undefined ? 0 : typeof rotate === 'string' ? parseFloat(rotate) / 90 : rotate.current;
};
const tap = (index = 0) => act(() => host.querySelectorAll<HTMLButtonElement>('[data-testid="message.toolRowToggle"]')[index]!.click());
const settle = () => { layout(); advance(DURATION); layout(); };

it('has the whole step in place from the first frame, and only turns and brightens it within 120 ms', () => {
  show(row());
  expect(details()).toBeNull();
  tap();
  expect(host.textContent).toContain('output');
  expect(details().motion.style).not.toHaveProperty('height');
  expect(opacity()).toBeGreaterThanOrEqual(0.7);
  expect(turn()).toBe(0);
  expect([...h.running].every(run => run.duration <= 120)).toBe(true);
  const placed = { ...details().motion.style, opacity: 0 };
  let previous = opacity()!;
  for (let frame = 0; frame < 7; frame++) {
    advance(120 / 7);
    expect(opacity()).toBeGreaterThan(previous);
    previous = opacity()!;
    expect({ ...details().motion.style, opacity: 0 }).toEqual(placed);
  }
  expect(opacity()).toBeCloseTo(1);
  expect(turn()).toBeCloseTo(1);
  advance(1);
  expect(h.running.size).toBe(0);
});

it('removes the step in the frame of the tap that closes it and turns the arrow back', () => {
  show(row());
  tap(); settle();
  tap();
  expect(details()).toBeNull();
  expect(host.textContent).not.toContain('output');
  expect(turn()).toBe(1);
  advance(DURATION / 2);
  expect(turn()).toBeCloseTo(0.5);
  advance(DURATION / 2);
  expect(turn()).toBe(0);
});

it('takes every tap while the arrow is still turning, and turns on from where it is', () => {
  show(row());
  tap(); advance(DURATION / 2);
  tap();
  expect(details()).toBeNull();
  expect(turn()).toBeCloseTo(0.5);
  advance(DURATION / 2);
  expect(turn()).toBeCloseTo(0.25);
  tap();
  expect(details()).not.toBeNull();
  expect(turn()).toBeCloseTo(0.25);
  settle();
  expect(turn()).toBe(1);
  expect(opacity()).toBe(1);
});

it('shows output that arrives while the step is brightening at once and does not start over', () => {
  show(row());
  tap(); advance(DURATION / 2);
  const before = opacity();
  show(row('step', 'longer output'));
  expect(host.textContent).toContain('longer output');
  expect(opacity()).toBe(before);
  advance(DURATION / 2);
  expect(opacity()).toBe(1);
  show(row('step', 'finished output', 'done'));
  expect(opacity()).toBe(1);
  expect(h.running.size).toBe(0);
});

it('prepares motion only for steps that are opened', () => {
  show(...Array.from({ length: 300 }, (_, index) => row(`step-${index}`)));
  expect(h.values).toBe(0);
  tap(7);
  expect(h.values).toBeGreaterThan(0);
  expect(host.querySelectorAll('[data-details]')).toHaveLength(1);
});

it('creates no more motion while a step that was opened and closed keeps updating', () => {
  show(row());
  tap(); settle(); tap(); settle();
  expect(details()).toBeNull();
  const created = h.values;
  for (let update = 0; update < 20; update++) show(row('step', `output ${update}`));
  expect(h.values).toBe(created);
  tap(); settle();
  const reopened = h.values;
  for (let update = 0; update < 20; update++) show(row('step', `more output ${update}`));
  expect(h.values).toBe(reopened);
});

it('keeps each step open by its own id through updates, reordering and remounts without replaying motion', () => {
  show(row('a', 'output a'), row('b', 'output b'));
  tap(1); settle();
  show(row('new', 'output new'), row('b', 'output b2', 'done'), row('a', 'output a'));
  expect(host.textContent).toContain('output b2');
  expect(host.textContent).not.toContain('output a');
  expect(opacity()).toBe(1);
  show();
  show(row('b', 'output b3', 'done'));
  expect(host.textContent).toContain('output b3');
  expect(opacity()).toBe(1);
  expect(turn()).toBe(1);
  expect(h.running.size).toBe(0);
});

it('drops details that disappear without leaving a blank', () => {
  show(row());
  tap(); settle();
  show(row('step', null, 'done', false));
  expect(details()).toBeNull();
  show(row('step', 'details again', 'done'));
  expect(host.textContent).toContain('details again');
  settle();
  expect(opacity()).toBe(1);
  expect(turn()).toBe(1);
  expect(h.running.size).toBe(0);
});

it.each([true, null])('switches directly when reduce motion is %s', value => {
  h.reduceMotion = value;
  show(row());
  tap();
  expect(opacity()).toBe(1);
  expect(turn()).toBe(1);
  layout();
  tap();
  expect(details()).toBeNull();
  expect(turn()).toBe(0);
  expect(h.running.size).toBe(0);
});

it('finishes at once when reduce motion is turned on mid-way', () => {
  show(row());
  tap(); advance(DURATION / 2);
  h.reduceMotion = true;
  show(row('step', 'updated output'));
  expect(opacity()).toBe(1);
  expect(turn()).toBe(1);
});

it('does not stay half way when reduce motion is turned on mid-way and off again', () => {
  show(row());
  tap(); advance(DURATION / 2);
  for (const value of [true, false]) { h.reduceMotion = value; show(row()); }
  expect(opacity()).toBe(1);
  expect(turn()).toBe(1);
  expect(h.running.size).toBe(0);
});

it('tells the list to stop following before the row grows, and follows again once the reader returns to the end', () => {
  const metrics = { offsetY: 800, contentHeight: 1400, viewportHeight: 600 };
  let following = true;
  let viewport!: ReturnType<typeof useProcessDisclosureViewport>;
  function Screen() {
    viewport = useProcessDisclosureViewport(() => metrics, () => {
      expect(memory.isExpanded('toolrow-step')).toBe(!following);
      following = false;
    }, () => { following = true; });
    return el(ProcessDisclosureViewport.Provider, { value: viewport.inspect }, row());
  }
  act(() => root.render(el(Screen)));
  tap(); settle();
  expect(following).toBe(false);
  expect(viewport.footerHeight).toBe(0);
  metrics.contentHeight = 1600;
  act(() => { viewport.scroll(1000, 900, true, true); });
  expect(following).toBe(true);
  metrics.offsetY = 1000;
  following = false;
  tap();
  expect(viewport.footerHeight).toBe(200);
});

it('tells the task list which step opens and closes, with one key per step', () => {
  const release = vi.fn();
  const inspect = vi.fn();
  const screen = (...rows: ReactNode[]) => act(() => root.render(el(ProcessDisclosureViewport.Provider, { value: inspect },
    el(TurnTopAnchorReleaseContext.Provider, { value: release }, rows))));
  screen(row('a'), row('b'));
  tap(0); settle(); tap(1); settle(); tap(0); settle();
  expect(release.mock.calls).toEqual([[true, 'tool-row:toolrow-a'], [true, 'tool-row:toolrow-b'], [false, 'tool-row:toolrow-a']]);
  release.mockClear();
  screen(row('a'));
  expect(release.mock.calls).toEqual([[null, 'tool-row:toolrow-b']]);
  expect(inspect).not.toHaveBeenCalled();
});

it('withdraws from the task list when the details of an open step disappear', () => {
  const release = vi.fn();
  const screen = (hasDetails: boolean) => act(() => root.render(el(TurnTopAnchorReleaseContext.Provider, { value: release },
    row('step', hasDetails ? 'output' : null, 'running', hasDetails))));
  screen(true);
  tap(); settle();
  release.mockClear();
  screen(false);
  expect(release.mock.calls).toEqual([[null, 'tool-row:toolrow-step']]);
  advance(DURATION);
  expect(release).toHaveBeenCalledTimes(1);
});

it('leaves the chat behind a subagent panel alone', () => {
  const release = vi.fn();
  const inspect = vi.fn();
  act(() => root.render(el(ProcessDisclosureViewport.Provider, { value: inspect },
    el(TurnTopAnchorReleaseContext.Provider, { value: release }, el(SubagentConversation, {
      entries: [{ id: 'read', sequence: 1, role: 'tool', content: 'File contents', occurredAt: 0, toolName: 'Read', toolPhase: 'end' }],
    })))));
  tap(); settle();
  expect(opacity()).toBe(1);
  expect(release).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
});
