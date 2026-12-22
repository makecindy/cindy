// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SwipeableSessionRow } from '@/session/SwipeableSessionRow';
import { SwipeableProjectHeader } from '@/session/SwipeableProjectHeader.android';
import { createSwipeRowRegistry } from '@/session/swipeRowRegistry';
import type * as SwipeRegistryModule from '@/session/swipeRowRegistry';
import type { SwipeRowRegistry } from '@/session/swipeRowRegistry';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { PaneEdgeInsetProvider } from '@/session/SessionPaneDivider';
import type { RemoteSession } from '@/session/types';

interface BoundaryTranslation {
  __getValue(): number;
  interpolate(...args: unknown[]): BoundaryTranslation;
  addListener(callback: (event: { value: number }) => void): string;
  removeListener(id: string): void;
}
interface BoundaryProps {
  children?: ReactNode;
  hitSlop?: unknown;
  ignoreStaleCloseAfterDragStart?: boolean;
  renderLeftActions(progress: object, translation: BoundaryTranslation): ReactNode;
  renderRightActions?: (progress: object, translation: BoundaryTranslation) => ReactNode;
  onSwipeableOpenStartDrag(direction?: 'left' | 'right'): void;
  onSwipeableCloseStartDrag(direction?: 'left' | 'right'): void;
  onSwipeableWillClose?: (direction?: 'left' | 'right') => void;
  onSwipeableClose(): void;
  onSwipeableWillOpen(direction: 'left' | 'right'): void;
}

const runtime = vi.hoisted(() => ({
  props: null as unknown as BoundaryProps, release: 0, width: 400, rowWidth: 400, freezeAnimations: false,
  translation: null as unknown as BoundaryTranslation,
  listeners: new Map<string, (event: { value: number }) => void>(),
  removed: vi.fn(), stopped: vi.fn(), close: vi.fn(), reset: vi.fn(),
  holdRelease: vi.fn(), holdDisclosure: vi.fn(),
}));
vi.mock('react-native-reanimated', () => ({ runOnJS: (fn: unknown) => fn }));
vi.mock('react-native', async () => {
  const { createElement: el, useLayoutEffect } = await import('react');
  type Node = { __getValue(): number; interpolate(config: Config): Node };
  type Config = { inputRange: number[]; outputRange: number[] };
  const value = (n: number | Node) => typeof n === 'number' ? n : n.__getValue();
  const node = (read: () => number): Node => ({
    __getValue: read,
    interpolate: ({ inputRange: [a, b], outputRange: [x, y] }) => node(() =>
      x + Math.max(0, Math.min(1, (read() - a) / (b - a))) * (y - x)),
  });
  const View = ({ children, style, onLayout }: { children?: ReactNode; style?: object[]; onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void }) => {
    const width = runtime.rowWidth;
    useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { width } } }), [onLayout, width]);
    const flat = Object.assign({}, ...[style].flat().filter(Boolean));
    return el('div', { 'data-opacity': flat.opacity == null ? undefined : value(flat.opacity) }, children);
  };
  class Value {
    constructor(private current = 0) {}
    __getValue() { return this.current; }
    setValue(next: number) { this.current = next; }
    stopAnimation() { runtime.stopped(); }
    interpolate(config: Config) { return node(() => this.__getValue()).interpolate(config); }
  }
  const binary = (op: (a: number, b: number) => number) => (a: number | Node, b: number | Node) =>
    node(() => op(value(a), value(b)));

  return {
    Platform: { OS: 'android' },
    View, Pressable: ({ children, testID, onPress, accessibilityLabel }: { children?: ReactNode; testID?: string; onPress?: () => void; accessibilityLabel?: string }) => el('button', { 'data-testid': testID, onClick: onPress, 'aria-label': accessibilityLabel }, children),
    StyleSheet: { create: (value: unknown) => value }, Dimensions: { get: () => ({ width: runtime.width }), addEventListener: () => ({ remove() {} }) },
    Animated: { Value, View,
      add: binary((a, b) => a + b), divide: binary((a, b) => a / b),
      multiply: binary((a, b) => a * b), subtract: binary((a, b) => a - b),
      timing: (target: Value, config: { toValue: number }) => ({ start() {
        if (!runtime.freezeAnimations) target.setValue(config.toValue);
      } }),
    },
  };
});
vi.mock('@/platform/gestureHandler', async () => {
  const { createElement: el, Fragment, forwardRef, useImperativeHandle } = await import('react');
  const { Animated } = await import('react-native');
  runtime.translation = {
    __getValue: () => runtime.release,
    interpolate: (config: unknown) => {
      const input = new Animated.Value(0);
      Object.assign(input, { __getValue: () => runtime.release });
      return input.interpolate(config as Parameters<typeof input.interpolate>[0]) as unknown as BoundaryTranslation;
    },
    addListener: (callback: (event: { value: number }) => void) => {
      const id = String(runtime.listeners.size + 1);
      runtime.listeners.set(id, callback);
      return id;
    },
    removeListener: (id: string) => { runtime.removed(id); runtime.listeners.delete(id); },
  };
  return { ClassicSwipeable: forwardRef((props: BoundaryProps, ref) => {
    runtime.props = props;
    useImperativeHandle(ref, () => ({ close: runtime.close, reset: runtime.reset }));
    return el(Fragment, null,
      el('div', { 'data-side': 'left' }, props.renderLeftActions({}, runtime.translation)),
      el('div', { 'data-side': 'right' }, props.renderRightActions?.({}, runtime.translation)),
      props.children);
  }) };
});
vi.mock('lucide-react-native', () => Object.fromEntries(
  ['Check', 'CircleDashed', 'Archive', 'ArchiveRestore', 'Ellipsis', 'Pin', 'PinOff', 'List', 'Search', 'Settings', 'SquarePen'].map((name) => [name, () => null]),
));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/session/listDisclosureTransition', () => ({
  useDisclosurePrepare: () => () => {},
  useDisclosureHold: () => runtime.holdDisclosure,
}));
vi.mock('@/session/swipeRowRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof SwipeRegistryModule>()),
  pinToggleAction: () => ({ label: 'pin' }), statusToggleAction: () => ({ label: 'archive', action: 'archive' }),
}));
vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return { Text: ({ children }: { children?: ReactNode }) => el('span', null, children) };
});
vi.mock('@/theme', () => ({
  iconSize: { swipeAction: 24 }, iconStroke: { regular: 2 },
  fontWeight: { medium: '500' }, textStyles: { body: { fontSize: 16, lineHeight: 22 } },
  useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => unknown) => make({}),
}));
vi.mock('@/theme/tokens', () => ({ radius: { pill: 9999 }, spacing: { sm: 8, md: 12, lg: 16, xl: 24 } }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
const controls = {
  onMarkRead: vi.fn(), onArchive: vi.fn(), onTogglePin: vi.fn(), onShowOptions: vi.fn(),
  registry: createSwipeRowRegistry(),
};
function render(id = 'row') {
  act(() => root.render(createElement(SwipeableSessionRow, {
    ...controls, session: { id, status: 'active' } as RemoteSession, testID: 'swipe', children: 'row',
  })));
}
beforeEach(() => {
  vi.clearAllMocks(); runtime.release = 0; runtime.width = 400; runtime.rowWidth = 400; runtime.freezeAnimations = false; runtime.listeners.clear();
  controls.registry = createSwipeRowRegistry();
  vi.spyOn(controls.registry, 'onRowClose');
  runtime.holdDisclosure.mockImplementation(() => runtime.holdRelease);
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe('classic swipe row lifecycle', () => {
  it.each([[320, 176], [240, 160], [1024, 248]])('archives a %i-point row at %i points', (width, threshold) => {
    runtime.width = 900;
    runtime.rowWidth = width;
    render();
    act(() => runtime.props.onSwipeableOpenStartDrag());
    runtime.release = -(threshold - 1);
    act(() => runtime.props.onSwipeableWillOpen('right'));
    expect(controls.onArchive).not.toHaveBeenCalled();
    runtime.release = -threshold;
    act(() => runtime.props.onSwipeableWillOpen('right'));
    expect(controls.onArchive).toHaveBeenCalledOnce();
  });

  it.each([
    ['right', -260, -100, false, 'onArchive'],
    ['right', -260, -260, true, 'onArchive'],
    ['left', 260, 100, false, 'onMarkRead'],
    ['left', 260, 260, true, 'onMarkRead'],
  ] as const)('uses release position for %s after peak=%s, end=%s', (direction, peak, end, fires, action) => {
    render();
    expect(runtime.listeners.size).toBe(0);
    expect(host.querySelector('button')).toBeNull();
    act(() => runtime.props.onSwipeableOpenStartDrag());
    expect(runtime.listeners.size).toBe(2);
    expect(host.querySelectorAll('button')).toHaveLength(4);
    act(() => {
      for (const listener of runtime.listeners.values()) listener({ value: peak });
      runtime.release = end;
      runtime.props.onSwipeableWillOpen(direction);
    });
    expect(controls[action]).toHaveBeenCalledTimes(fires ? 1 : 0);
    if (fires) expect(controls[action]).toHaveBeenCalledWith(expect.objectContaining({ id: 'row' }));
    const stoppedBefore = runtime.stopped.mock.calls.length;
    act(() => runtime.props.onSwipeableClose());
    expect(runtime.listeners.size).toBe(0);
    expect(runtime.removed).toHaveBeenCalledTimes(2);
    expect(runtime.stopped.mock.calls.length).toBeGreaterThan(stoppedBefore);
    expect(host.querySelector('button')).toBeNull();
  });

  it.each([1, -1])('hides overflowing labels during fast return (%s)', (direction) => {
    render();
    act(() => runtime.props.onSwipeableOpenStartDrag());
    runtime.release = direction * 280;
    act(() => {
      for (const listener of runtime.listeners.values()) listener({ value: runtime.release });
    });
    render();
    const label = () => [...host.querySelectorAll('span')].find((el) =>
      el.textContent === (direction === 1 ? 'session.row.markRead' : 'archive'))!.parentElement!;
    expect(Number(label().dataset.opacity)).toBe(1);
    runtime.freezeAnimations = true;
    runtime.release = direction * 160;
    act(() => {
      for (const listener of runtime.listeners.values()) listener({ value: runtime.release });
    });
    render();
    expect(Number(label().dataset.opacity)).toBe(0);
  });

  it('retires listeners and armed animation when a visible row unmounts', () => {
    render();
    act(() => runtime.props.onSwipeableOpenStartDrag());
    const stoppedBefore = runtime.stopped.mock.calls.length;
    act(() => root.render(null));
    expect(runtime.listeners.size).toBe(0);
    expect(runtime.removed).toHaveBeenCalledTimes(2);
    expect(runtime.stopped.mock.calls.length).toBeGreaterThan(stoppedBefore);
    expect(controls.registry.onRowClose).toHaveBeenCalledWith(expect.stringMatching(/:row$/));
  });

  it('omits right actions and ignores full left swipe when hideRightActions is enabled', () => {
    render('working');
    expect(runtime.props.renderRightActions).toBeTypeOf('function');
    runtime.close.mockClear();
    const session = { id: 'working', status: 'active' } as RemoteSession;
    act(() => root.render(createElement(SwipeableSessionRow, {
      ...controls, hideRightActions: true, session, testID: 'swipe', children: 'row',
    })));
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.props.renderRightActions).toBeUndefined();
    runtime.release = -260;
    act(() => runtime.props.onSwipeableWillOpen('right'));
    expect(controls.onArchive).not.toHaveBeenCalled();
    runtime.release = 260;
    act(() => runtime.props.onSwipeableWillOpen('left'));
    expect(controls.onMarkRead).toHaveBeenCalledWith(session);
  });

  it('holds disclosure once left drag extends past the right panel and releases it after onArchive or on cancel', () => {
    const order: string[] = [];
    runtime.holdRelease.mockImplementation(() => order.push('release-hold'));
    controls.onArchive.mockImplementation(() => order.push('archive'));
    render('row');
    act(() => runtime.props.onSwipeableOpenStartDrag('right'));
    expect(runtime.holdDisclosure).not.toHaveBeenCalled();

    act(() => {
      for (const listener of runtime.listeners.values()) listener({ value: -160 });
    });
    expect(runtime.holdDisclosure).toHaveBeenCalledExactlyOnceWith(true);
    expect(runtime.holdRelease).not.toHaveBeenCalled();

    runtime.release = -260;
    act(() => runtime.props.onSwipeableWillOpen('right'));
    expect(order).toEqual(['archive', 'release-hold']);

    runtime.holdDisclosure.mockClear();
    runtime.holdRelease.mockClear();
    act(() => {
      for (const listener of runtime.listeners.values()) listener({ value: -200 });
    });
    expect(runtime.holdDisclosure).not.toHaveBeenCalled();

    act(() => runtime.props.onSwipeableCloseStartDrag('right'));
    act(() => {
      for (const listener of runtime.listeners.values()) listener({ value: -160 });
    });
    expect(runtime.holdDisclosure).toHaveBeenCalledExactlyOnceWith(true);
    act(() => runtime.props.onSwipeableWillClose?.('right'));
    expect(runtime.holdRelease).toHaveBeenCalledOnce();
  });
});

describe('Android project swipe actions', () => {
  let registry: SwipeRowRegistry;
  beforeEach(() => { registry = createSwipeRowRegistry(); });
  function renderProject(projectKey = 'project', edgeInset = 0, onSettings?: () => void) {
    const actions = { onNewTask: vi.fn(), onOpenTasks: vi.fn(), onSearch: vi.fn() };
    act(() => root.render(createElement(PaneEdgeInsetProvider, { value: edgeInset },
      createElement(SwipeableProjectHeader, {
        ...actions, projectKey, registry, onSettings, children: 'header',
      }))));
    return actions;
  }

  it('closes the left-swiped project row before opening settings on Android', () => {
    const onSettings = vi.fn(() => {
      expect(runtime.close).toHaveBeenCalledOnce();
      expect(registry.closeOpenRow()).toBe(false);
    });
    renderProject('project', 0, onSettings);
    act(() => runtime.props.onSwipeableOpenStartDrag());
    const selector = '[aria-label="settings.projectInfo.title"]';
    expect(host.querySelectorAll(selector)).toHaveLength(1);
    const button = host.querySelector<HTMLButtonElement>(`[data-side="right"] ${selector}`);
    expect(button).not.toBeNull();
    act(() => button!.click());
    expect(onSettings).toHaveBeenCalledOnce();
  });

  it('closes through the registry and ref for each explicit action', () => {
    const actions = renderProject();
    expect(runtime.reset).toHaveBeenCalledOnce();
    const closeTask = vi.fn();
    registry.onRowOpen('task', closeTask);
    act(() => runtime.props.onSwipeableOpenStartDrag());
    expect(closeTask).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(true);
    expect(runtime.close).toHaveBeenCalledOnce();
    runtime.close.mockClear();
    for (const button of host.querySelectorAll('button')) act(() => button.click());
    expect(actions.onOpenTasks).toHaveBeenCalledOnce();
    expect(actions.onSearch).toHaveBeenCalledOnce();
    expect(actions.onNewTask).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledTimes(3);
    expect(registry.closeOpenRow()).toBe(false);
    registry.onRowOpen('newer-task', closeTask);
    act(() => runtime.props.onSwipeableClose());
    act(() => root.render(null));
    expect(registry.closeOpenRow()).toBe(true);
    expect(closeTask).toHaveBeenCalledTimes(2);
  });

  it('resets recycled headers without leaving the previous registration open', () => {
    renderProject();
    act(() => runtime.props.onSwipeableOpenStartDrag());
    runtime.reset.mockClear();
    renderProject('next-project');
    expect(runtime.reset).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(false);
    act(() => runtime.props.onSwipeableOpenStartDrag());
    expect(registry.closeOpenRow()).toBe(true);
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it('uses the resized pane width and reserves its resize hit band', () => {
    renderProject();
    runtime.width = 1194;
    runtime.rowWidth = 800;
    const actions = renderProject('project', 24);
    expect(runtime.props.hitSlop).toEqual({ left: -24, right: -24 });
    expect(runtime.reset).toHaveBeenCalledOnce();
    runtime.release = -235;
    act(() => runtime.props.onSwipeableWillOpen('right'));
    expect(actions.onNewTask).not.toHaveBeenCalled();
    runtime.release = -248;
    act(() => runtime.props.onSwipeableWillOpen('right'));
    expect(actions.onNewTask).toHaveBeenCalledOnce();
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it.each([[-260, 'right', true], [-100, 'right', false], [260, 'left', false]] as const)(
    'uses release position %s and classic direction %s for full swipe', (release, direction, fires) => {
      const actions = renderProject();
      runtime.release = release;
      act(() => runtime.props.onSwipeableWillOpen(direction));
      expect(actions.onNewTask).toHaveBeenCalledTimes(fires ? 1 : 0);
      expect(actions.onSearch).not.toHaveBeenCalled();
      expect(actions.onOpenTasks).not.toHaveBeenCalled();
    },
  );
});

it.each([
  ['right', -190, 'onArchive'],
  ['left', 190, 'onMarkRead'],
] as const)('does not reclassify a partly revealed Android task as a full %s action during a live split resize', (
  direction, translation, action,
) => {
  const frame = (width: number): WindowGeometry => ({
    width, height: 780, insets: { top: 0, right: 0, bottom: 0, left: 0 },
    regularHeight: true, regularWidth: true, barEdge: 'none', regions: [], reservedRegionsSupported: true,
  });
  const wide = sessionPaneLayout(frame(820));
  const split = sessionPaneLayout(frame(700));
  expect(wide.persistent && split.persistent).toBe(true);
  expect(wide.sidebarWidth).toBe(400);
  expect(split.sidebarWidth).toBe(300);
  runtime.rowWidth = wide.sidebarWidth;
  render();
  expect(runtime.props.ignoreStaleCloseAfterDragStart).toBe(true);
  act(() => runtime.props.onSwipeableOpenStartDrag(direction));
  runtime.release = translation;
  act(() => { for (const listener of runtime.listeners.values()) listener({ value: translation }); });
  runtime.rowWidth = split.sidebarWidth;
  render();
  act(() => runtime.props.onSwipeableWillOpen(direction));
  expect(controls[action]).not.toHaveBeenCalled();
  act(() => runtime.props.onSwipeableClose());
  act(() => runtime.props.onSwipeableOpenStartDrag(direction));
  runtime.release = translation;
  act(() => runtime.props.onSwipeableWillOpen(direction));
  expect(controls[action]).toHaveBeenCalledOnce();
});

it('leaves deliberate menu buttons available when a resized drag does not auto-archive', () => {
  runtime.rowWidth = 400;
  render();
  act(() => runtime.props.onSwipeableOpenStartDrag('right'));
  runtime.release = -190;
  act(() => { for (const listener of runtime.listeners.values()) listener({ value: runtime.release }); });
  runtime.rowWidth = 300;
  render();
  act(() => runtime.props.onSwipeableWillOpen('right'));
  expect(controls.onArchive).not.toHaveBeenCalled();
  const options = host.querySelector<HTMLElement>('button[aria-label="session.row.moreOptions"]')!;
  expect(options).not.toBeNull();
  act(() => options.click());
  expect(controls.onShowOptions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'row' }));
  expect(controls.onArchive).not.toHaveBeenCalled();
});

it('does not revive interrupted auto-actions when a pane resizes back before release', () => {
  render();
  act(() => runtime.props.onSwipeableOpenStartDrag('left'));
  runtime.release = 240;
  act(() => { for (const listener of runtime.listeners.values()) listener({ value: runtime.release }); });
  runtime.rowWidth = 320;
  render();
  runtime.rowWidth = 400;
  render();
  act(() => runtime.props.onSwipeableWillOpen('left'));
  expect(controls.onMarkRead).not.toHaveBeenCalled();
  act(() => runtime.props.onSwipeableClose());
  act(() => runtime.props.onSwipeableOpenStartDrag('left'));
  act(() => runtime.props.onSwipeableWillOpen('left'));
  expect(controls.onMarkRead).toHaveBeenCalledOnce();
});
