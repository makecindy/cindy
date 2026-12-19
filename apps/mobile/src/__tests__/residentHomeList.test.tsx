// @vitest-environment jsdom
import { act, memo, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
import { buildWideSessionNavLayout } from '@/session/wideSessionNav';
import { homeRowPropsEqual } from '../session/homeRowPropsEqual';
import { LocalHomeList, ResidentHomeList, ResidentHomeListProvider, useResidentHomeList, useSessionPaneLayout, useSessionSidebarWidthPreference } from '../session/ResidentHomeList';
import { SessionRightSpinner } from '../session/SessionRightSpinner';
import { CompanionPresenceRing } from '../session/CompanionPresenceRing';
import { AnimationVisibilityProvider } from '../hooks/useLoopingAnimation';
import { HomeActiveSelectionContext, isBotGroupRowActive, isSessionRowActive, isTeammateRowActive, useHomeActiveSelection, type HomeActiveSelection } from '../session/HomeActiveSelectionContext';

const state = vi.hoisted(() => ({
  appState: 'active', appListeners: new Set<(value: string) => void>(), loops: new Set<object>(),
  pan: { handlers: {}, config: {} } as { handlers: Record<string, (...args: any[]) => any>; config: Record<string, any> }, divider: null as any,
  deferMeasure: false, measurements: [] as (() => void)[], stableNativeRefs: false,
  platform: 'android', reduceMotion: true as boolean | null, segments: ['devices'], width: 1000, anchorWidth: 1000, mounts: 0, unmounts: 0,
}));
const sidebarStorage = vi.hoisted(() => ({
  getItem: vi.fn(async (_key: string): Promise<string | null> => null),
  setItem: vi.fn(async (_key: string, _value: string): Promise<void> => undefined),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: sidebarStorage }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'standalone' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: any) => children, Gesture: { Pan: () => {
  const pan = state.pan = { handlers: {}, config: {} } as typeof state.pan;
  const chain: any = new Proxy({}, { get: (_target, key: string) => (value: any) => {
    if (key.startsWith('on')) pan.handlers[key] = value; else pan.config[key] = value;
    return chain;
  } });
  return chain;
} } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', async () => ({
  ...await import('../theme/tokens'),
  useTheme: () => ({ colors: { textSecondary: 'gray', textTertiary: 'gray', borderStrong: 'gray', statusAccent: 'orange' } }),
}));
vi.mock('lucide-react-native', () => ({ LoaderCircle: () => <i data-spinner /> }));
vi.mock('expo-router', () => ({ useSegments: () => state.segments }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => state.reduceMotion }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({
  width: state.width, height: 800, regularWidth: true, regularHeight: true,
  barEdge: 'right', insets: { top: 0, bottom: 0, left: 0, right: 80 },
  regions: [], reservedRegionsSupported: false,
}) }));
vi.mock('../session/remoteSessionStore', () => ({
  RemoteSessionStoreSubscriptionGate: ({ children, enabled }: any) => <div data-subscriptions={enabled}>{children}</div>,
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    AppState: {
      get currentState() { return state.appState; },
      addEventListener: (_event: string, listener: (value: string) => void) => {
        state.appListeners.add(listener);
        return { remove: () => state.appListeners.delete(listener) };
      },
    },
    Easing: { linear: (v: number) => v, ease: (v: number) => v, in: (fn: unknown) => fn, inOut: (fn: unknown) => fn },
    Animated: {
      Value: class {
        constructor(public value: number) {}
        setValue(value: number) { this.value = value; }
        stopAnimation() {}
        interpolate() { return this; }
      },
      View: ({ children, testID }: any) => <div data-testid={testID}>{children}</div>,
      timing: () => ({ start() {}, stop() {} }),
      sequence: (steps: unknown[]) => steps,
      loop: () => {
        const loop = { start: () => state.loops.add(loop), stop: () => state.loops.delete(loop) };
        return loop;
      },
    },
    StyleSheet: { create: (v: any) => v },
    Platform: { get OS() { return state.platform; } },
    View: React.forwardRef(({ children, onLayout, ...props }: any, ref) => {
      if (props.testID === 'session.paneDivider') state.divider = props;
      React.useImperativeHandle(ref, () => ({
        measureLayout: (_: any, callback: any) => callback(0, 80, state.anchorWidth, 720),
        measureInWindow: (callback: any) => {
          const measure = () => callback(0, 80, state.anchorWidth, 720);
          if (state.deferMeasure) state.measurements.push(measure); else measure();
        },
      }), [state.stableNativeRefs ? null : {}]);
      React.useEffect(() => { onLayout?.(); }, [onLayout]);
      return <div data-pointer={props.pointerEvents} data-testid={props.testID}>{children}</div>;
    }),
  };
});
vi.mock('react-native-reanimated', () => ({ runOnJS: (fn: unknown) => fn, default: { View: ({ children, pointerEvents, style }: any) =>
  <div data-host data-pointer={pointerEvents} data-opacity={Object.assign({}, ...[style].flat()).opacity}>{children}</div> } }));
const roots: ReturnType<typeof createRoot>[] = [];
it('carries current task, search, companion and group selection into the resident host', async () => {
  state.platform = 'ios'; state.segments = ['sessions', '[sessionId]'];
  state.stableNativeRefs = true;
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  function SelectionProbe() {
    const selection = useHomeActiveSelection();
    return <>
      {['parent', 'child'].map(id => <button key={id} data-selected={isSessionRowActive(selection, { sessionId: id })}>{id}</button>)}
      <button data-selected={isTeammateRowActive(selection, { botId: 'bot', deviceId: 'mac' })}>companion</button>
      <button data-selected={isBotGroupRowActive(selection, { groupId: 'group', deviceId: 'mac' })}>group</button>
    </>;
  }
  const render = (selection: HomeActiveSelection) => act(async () => root.render(<ResidentHomeListProvider>
    <ResidentHomeList focused top={80} left={0} right={0}>
      <HomeActiveSelectionContext.Provider value={selection}><SelectionProbe /></HomeActiveSelectionContext.Provider>
    </ResidentHomeList>
  </ResidentHomeListProvider>));
  for (const [fields, expected] of [
    [{ sessionId: 'parent' }, 'parent'], [{ sessionId: 'child' }, 'child'],
    [{ sessionId: 'parent' }, 'parent'], [{ botId: 'bot' }, 'companion'], [{ groupId: 'group' }, 'group'],
  ] as const) {
    await render({ highlightSidebarSelection: true, deviceId: 'mac', ...fields });
    expect([...host.querySelectorAll('[data-host] [data-selected="true"]')].map(row => row.textContent)).toEqual([expected]);
  }
});

it('keeps a native-docked drawer list local when the surrounding pane changes width', () => {
  state.platform = 'ios'; state.segments = ['sessions', '[sessionId]'];
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  function Probe() {
    const resident = useResidentHomeList(true);
    useEffect(() => { state.mounts++; return () => { state.unmounts++; }; }, []);
    return <input data-local={!resident.enabled} defaultValue="kept search" />;
  }
  for (const width of [1000, 669, 1000]) {
    state.width = width;
    act(() => root.render(<ResidentHomeListProvider><LocalHomeList><Probe /></LocalHomeList></ResidentHomeListProvider>));
    expect(host.querySelector('input')?.getAttribute('data-local')).toBe('true');
    expect(state.mounts).toBe(1);
    expect(state.unmounts).toBe(0);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  act(() => roots.splice(0).forEach(root => root.unmount()));
  state.platform = 'android'; state.reduceMotion = true; state.segments = ['devices']; state.width = 1000; state.anchorWidth = 1000;
  state.mounts = 0; state.unmounts = 0;
  state.deferMeasure = false; state.measurements = []; state.stableNativeRefs = false;
  state.divider = null; state.pan = { handlers: {}, config: {} };
  state.appState = 'active';
  sidebarStorage.getItem.mockReset().mockResolvedValue(null);
  sidebarStorage.setItem.mockReset().mockResolvedValue(undefined);
  expect(state.loops.size).toBe(0);
  expect(state.appListeners.size).toBe(0);
});

it.each(['ios', 'android'])('keeps the sidebar active through new task → created task on %s', platform => {
  state.platform = platform;
  state.segments = ['sessions', 'new'];
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const select = vi.fn();
  const render = () => act(() => root.render(<Scene detail homeSelect={select} detailSelect={select} />));
  render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('true');
  expect(host.querySelector('[data-testid="session.paneDivider"]')).not.toBeNull();
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  const list = host.querySelector('[data-select]');
  state.segments = ['sessions', '[sessionId]']; render();
  expect(host.querySelector('[data-select]')).toBe(list);
  expect(list?.textContent).toBe('240');
  state.segments = ['sessions', 'new']; state.width = 430; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('false');
  expect(host.querySelector('[data-testid="session.paneDivider"]')).toBeNull();
  state.width = 1000; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
  expect(host.querySelector('[data-select]')).toBe(list);
  act(() => (list as HTMLButtonElement).click());
  expect(select).toHaveBeenCalledOnce();
});

it.each(['ios', 'android'])('keeps the sidebar beside a wide group chat and hides it when narrow on %s', platform => {
  state.platform = platform;
  state.segments = ['companions', 'groups', '[groupId]'];
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const select = vi.fn();
  const render = () => act(() => root.render(<Scene detail homeSelect={select} detailSelect={select} />));
  render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('true');
  expect(host.querySelector('[data-testid="session.paneDivider"]')).not.toBeNull();
  state.width = 430; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('false');
  state.width = 1000; state.segments = ['companions', 'cloud', '[actorId]']; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
});

it('keeps the Android task and list mounted without advertising an immovable divider', () => {
  vi.stubEnv('EXPO_OS', 'android');
  state.segments = ['sessions', '[sessionId]'];
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const select = vi.fn();
  const render = (safeWidth: number) => {
    state.width = safeWidth + 80;
    act(() => root.render(<Scene detail homeSelect={select} detailSelect={select} />));
  };
  render(720);
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  const list = host.querySelector('[data-select]');
  for (const width of [700, 680, 660, 659, 390, 660]) {
    render(width);
    expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe(width >= 660 ? 'box-none' : 'none');
    expect(host.querySelector('[data-testid="session.paneDivider"]')).toBeNull();
    expect(state.pan.config.enabled).toBe(false);
    expect(host.querySelector('[data-select]')).toBe(list);
    expect(list?.textContent).toBe('240');
  }
  render(701);
  expect(state.pan.config.enabled).toBe(true);
  expect(state.divider.accessibilityValue).toMatchObject({ min: 300, max: 301, now: 301 });
  act(() => state.divider.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } }));
  expect(state.divider.accessibilityValue.now).toBe(300);
  expect(state.unmounts).toBe(0);
});

it('drags both panes together, clamps the bounds and retains width through route and orientation changes', () => {
  state.platform = 'ios'; state.segments = ['sessions', '[sessionId]'];
  let layout: ReturnType<typeof useSessionPaneLayout>;
  function Probe() {
    layout = useSessionPaneLayout();
    state.anchorWidth = layout.sidebarWidth;
    return <><div data-detail={layout.detail.x} />
      <ResidentHomeList focused top={80} left={0} right={0}><ListProbe onSelect={() => {}} /></ResidentHomeList>
    </>;
  }
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const render = (key: string) => act(() => root.render(<ResidentHomeListProvider><Probe key={key} /></ResidentHomeListProvider>));
  render('task-a');
  const list = host.querySelector('[data-select]');
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  const { handlers, config } = state.pan;
  const start = layout!.sidebarWidth;
  expect(config.enabled).toBe(true);
  expect(config.hitSlop).toEqual({ left: -(start - 24), width: 48, top: -0, bottom: -0 });
  expect(state.divider.pointerEvents).toBe('none');
  act(() => handlers.onStart());
  act(() => handlers.onUpdate({ translationX: 360 - start }));
  expect(layout!.sidebarWidth).toBe(360);
  expect(layout!.detail.x).toBe(360);
  expect(state.pan.config.hitSlop.left).toBe(-(start - 24));
  act(() => handlers.onEnd({ translationX: 1000 }));
  act(() => handlers.onFinalize({}, true));
  expect(state.pan.config.hitSlop.left).toBe(-(420 - 24));
  expect(layout!.sidebarWidth).toBe(420);
  render('task-b'); expect(layout!.sidebarWidth).toBe(420);
  state.width = 669; render('task-b');
  expect(layout!.persistent).toBe(false);
  expect(host.querySelector('[data-testid="session.paneDivider"]')).toBeNull();
  expect(state.pan.config.enabled).toBe(false);
  state.width = 1000; render('task-b'); expect(layout!.sidebarWidth).toBe(420);
  act(() => state.pan.handlers.onStart());
  act(() => state.pan.handlers.onUpdate({ translationX: -1000 }));
  expect(layout!.sidebarWidth).toBe(300);
  act(() => state.pan.handlers.onFinalize({}, false));
  expect(layout!.sidebarWidth).toBe(420);
  act(() => state.divider.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } }));
  expect(layout!.sidebarWidth).toBe(396);
  expect(host.querySelector('[data-select]')).toBe(list);
  expect(list?.textContent).toBe('240');
  expect(state.mounts).toBe(1);
  expect(state.unmounts).toBe(0);
});
function mountSavedAndroidTaskWidth() {
  vi.stubEnv('EXPO_OS', 'android');
  state.platform = 'android';
  state.segments = ['sessions', '[sessionId]'];
  const host = document.createElement('div');
  const root = createRoot(host);
  roots.push(root);
  function Probe() {
    const pane = useSessionPaneLayout();
    return <i data-current-width={pane.sidebarWidth} />;
  }
  const render = async () => act(async () => root.render(<ResidentHomeListProvider><Probe /></ResidentHomeListProvider>));
  return { host, render, width: () => Number(host.querySelector('[data-current-width]')?.getAttribute('data-current-width')) };
}

it('restores the Android persistent column after a fresh root mount, using the current safe window', async () => {
  sidebarStorage.getItem.mockResolvedValue('365');
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  expect(pane.width()).toBe(365);
  expect(sidebarStorage.getItem).toHaveBeenCalledTimes(1);

  state.width = 600;
  await pane.render();
  expect(pane.width()).toBe(0);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();

  state.width = 1000;
  await pane.render();
  expect(pane.width()).toBe(365);
  expect(sidebarStorage.getItem).toHaveBeenCalledTimes(1);
});

it('persists Android divider gestures only on a successful release, and saves accessibility adjustments', async () => {
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  act(() => state.pan.handlers.onStart());
  for (const translationX of [-15, -35, -55]) {
    act(() => state.pan.handlers.onUpdate({ translationX }));
  }
  expect(pane.width()).toBe(345);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
  act(() => state.pan.handlers.onFinalize({}, false));
  expect(pane.width()).toBe(400);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();

  act(() => state.pan.handlers.onStart());
  await act(async () => {
    state.pan.handlers.onEnd({ translationX: -55 });
    state.pan.handlers.onFinalize({}, true);
  });
  expect(sidebarStorage.setItem.mock.calls.map(([,value]) => value)).toEqual(['345']);
  await act(async () => state.divider.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } }));
  expect(sidebarStorage.setItem.mock.calls.map(([,value]) => value)).toEqual(['345', '369']);
});

it('does not let late Android width hydration take over an ongoing drag', async () => {
  let finishRead!: (value: string | null) => void;
  sidebarStorage.getItem.mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  act(() => state.pan.handlers.onStart());
  await act(async () => finishRead('310'));
  expect(pane.width()).toBe(400);
  await act(async () => state.pan.handlers.onEnd({ translationX: -39 }));
  expect(sidebarStorage.setItem.mock.calls.map(([,value]) => value)).toEqual(['361']);
});

it('serializes Android divider writes so a slow first save cannot overwrite a later adjustment', async () => {
  let completeFirst!: () => void;
  sidebarStorage.setItem.mockImplementationOnce(() => new Promise(resolve => { completeFirst = resolve; }));
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  await act(async () => state.divider.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } }));
  await act(async () => state.divider.onAccessibilityAction({ nativeEvent: { actionName: 'decrement' } }));
  expect(pane.width()).toBe(352);
  expect(sidebarStorage.setItem.mock.calls.map(([,value]) => value)).toEqual(['376']);
  await act(async () => completeFirst());
  expect(sidebarStorage.setItem.mock.calls.map(([,value]) => value)).toEqual(['376', '352']);
});

it('does not read a persisted column width on mobile single-column pages or iOS', async () => {
  const pane = mountSavedAndroidTaskWidth();
  state.width = 600;
  await pane.render();
  expect(sidebarStorage.getItem).not.toHaveBeenCalled();
  state.platform = 'ios';
  vi.stubEnv('EXPO_OS', 'ios');
  state.width = 1000;
  await pane.render();
  expect(sidebarStorage.getItem).not.toHaveBeenCalled();
});

it('ignores a damaged Android sidebar preference and does not persist a drag through changed bounds', async () => {
  sidebarStorage.getItem.mockResolvedValue('{"width":365}');
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  expect(pane.width()).toBe(400);
  act(() => state.pan.handlers.onStart());
  state.width = 800;
  await pane.render();
  await act(async () => state.pan.handlers.onEnd({ translationX: -30 }));
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
});

it('shares one task-list width between the side column and the floating drawer', () => {
  state.platform = 'ios'; state.segments = ['sessions', '[sessionId]'];
  let layout: ReturnType<typeof useSessionPaneLayout>;
  let preference: ReturnType<typeof useSessionSidebarWidthPreference>;
  function Probe() {
    layout = useSessionPaneLayout();
    preference = useSessionSidebarWidthPreference();
    state.anchorWidth = layout.sidebarWidth;
    return <ResidentHomeList focused top={80} left={0} right={0}><div /></ResidentHomeList>;
  }
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<ResidentHomeListProvider><Probe /></ResidentHomeListProvider>));
  render();
  expect(preference!.width).toBeNull();
  const start = layout!.sidebarWidth;
  act(() => state.pan.handlers.onStart());
  act(() => state.pan.handlers.onEnd({ translationX: 380 - start }));
  expect(preference!.width).toBe(380);
  state.width = 744; render();
  act(() => preference!.setWidth(520));
  state.width = 1000; render();
  expect(layout!.sidebarWidth).toBe(420);
  expect(preference!.width).toBe(520);
  expect(buildWideSessionNavLayout({ windowWidth: 744, preferredWidth: preference!.width }).drawerWidth).toBe(layout!.sidebarWidth);
});
const ListProbe = memo(function ListProbe({ onSelect }: { onSelect(): void }) {
  const [position, setPosition] = useState(0);
  useEffect(() => { state.mounts++; return () => { state.unmounts++; }; }, []);
  return <><SessionRightSpinner /><CompanionPresenceRing active />
    <button data-scroll onClick={() => setPosition(240)}>scroll</button>
    <button data-select onClick={onSelect}>{position}</button></>;
}, homeRowPropsEqual);
function Scene({ detail, homeSelect, detailSelect }: any) {
  return <ResidentHomeListProvider>
    <ResidentHomeList focused={!detail} top={80} left={0} right={0}>
      <ListProbe onSelect={homeSelect} />
    </ResidentHomeList>
    {detail ? <ResidentHomeList focused top={80} left={0} right={0}>
      <ListProbe onSelect={detailSelect} />
    </ResidentHomeList> : null}
  </ResidentHomeListProvider>;
}
it.each([{ homeSegments: [] }, { homeSegments: ['index'] }, { homeSegments: ['devices'] }])('keeps one visible list through home %j → detail → home, while switching actions', ({ homeSegments }) => {
  state.segments = homeSegments;
  const host = document.createElement('div');
  const root = createRoot(host); roots.push(root);
  const homeSelect = vi.fn(), detailSelect = vi.fn();
  const render = (detail: boolean) => act(() => root.render(<Scene {...{ detail, homeSelect, detailSelect }} />));
  render(false);
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('true');
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  state.segments = ['sessions', '[sessionId]']; state.anchorWidth = 320;
  render(true);
  expect(host.querySelectorAll('[data-select]')).toHaveLength(1);
  expect(host.querySelector('[data-select]')?.textContent).toBe('240');
  act(() => (host.querySelector('[data-select]') as HTMLButtonElement).click());
  expect(detailSelect).toHaveBeenCalledOnce(); expect(homeSelect).not.toHaveBeenCalled();
  state.segments = homeSegments; state.anchorWidth = 1000;
  render(false);
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
  expect(host.querySelector('[data-select]')?.textContent).toBe('240');
  expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
});
it('hides the resident list and pauses row subscriptions on other routes without destroying it', () => {
  const host = document.createElement('div');
  const root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<Scene detail={false} homeSelect={() => {}} />));
  render();
  state.segments = ['settings']; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('false');
  expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
});

it('pauses native loops while hidden or backgrounded and resumes the same retained rows', () => {
  state.reduceMotion = false;
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<Scene detail={false} homeSelect={() => {}} />));
  const foreground = (value: string) => act(() => {
    state.appState = value;
    state.appListeners.forEach(listener => listener(value));
  });
  render();
  expect(state.loops.size).toBe(2);
  const row = host.querySelector('[data-select]');
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  state.segments = ['settings']; render();
  expect(state.loops.size).toBe(0);
  state.segments = ['sessions', '[sessionId]']; render();
  expect(state.loops.size).toBe(2);
  state.width = 430; render();
  expect(state.loops.size).toBe(0);
  state.segments = ['devices']; render();
  expect(state.loops.size).toBe(2);
  foreground('background');
  expect(state.loops.size).toBe(0);
  foreground('active');
  expect(state.loops.size).toBe(2);
  expect(host.querySelector('[data-select]')).toBe(row);
  expect(row?.textContent).toBe('240');
  expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
});

it('keeps nested hidden surfaces and reduced-motion states static without retaining a finished ring', () => {
  state.reduceMotion = false;
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const render = (visible: boolean, active = true) => act(() => root.render(
    <AnimationVisibilityProvider visible={visible}>
      <AnimationVisibilityProvider visible>
        <SessionRightSpinner /><CompanionPresenceRing active={active} />
      </AnimationVisibilityProvider>
    </AnimationVisibilityProvider>,
  ));
  render(true);
  expect(state.loops.size).toBe(2);
  for (const preference of [null, true]) {
    state.reduceMotion = preference; render(true);
    expect(state.loops.size).toBe(0);
    expect(host.querySelector('[data-spinner]')).not.toBeNull();
    expect(host.querySelector('[data-testid="companion.presenceRing"]')).not.toBeNull();
  }
  state.reduceMotion = false; render(true);
  expect(state.loops.size).toBe(2);
  render(false, false);
  expect(state.loops.size).toBe(0);
  expect(host.querySelector('[data-testid="companion.presenceRing"]')).toBeNull();
  render(true, false);
  expect(state.loops.size).toBe(1);
});

it.each([669, 951])('keeps the home list mounted across rotation, starting at width %i', (width) => {
  const host = document.createElement('div'); const root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<Scene detail={false} homeSelect={() => {}} />));
  state.width = width; render();
  expect(host.querySelector('[data-scroll]')).not.toBeNull();
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  for (const next of [951, 669, 951, 430, 669]) {
    state.deferMeasure = true; state.width = next; state.anchorWidth = next;
    render();
    expect(host.querySelector('[data-select]')?.textContent).toBe('240');
    expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
    act(() => { while (state.measurements.length) state.measurements.shift()!(); });
    expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
  }
});

it('hides the retained home list on a narrow task route, then reuses it on return', () => {
  const host = document.createElement('div'); const root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<Scene detail={false} homeSelect={() => {}} />));
  render();
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  state.width = 669; state.segments = ['sessions', '[sessionId]']; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
  expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('false');
  state.segments = ['devices']; render();
  expect(host.querySelector('[data-select]')?.textContent).toBe('240');
  expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
});

it('keeps iOS home inside its native route at every width, while only persistent drawers use the root host', () => {
  state.platform = 'ios';
  function Owners() {
    const home = useResidentHomeList();
    const drawer = useResidentHomeList(true);
    return <div data-home={home.enabled} data-drawer={drawer.enabled} />;
  }
  const host = document.createElement('div'); const root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<ResidentHomeListProvider><Owners /></ResidentHomeListProvider>));
  for (const width of [669, 951, 430]) {
    state.width = width; render();
    expect(host.querySelector('[data-home]')?.getAttribute('data-home')).toBe('false');
    expect(host.querySelector('[data-drawer]')?.getAttribute('data-drawer')).toBe(String(width === 951));
  }
  act(() => root.render(<Owners />));
  expect(host.querySelector('[data-home]')?.getAttribute('data-home')).toBe('false');
});

it('keeps the scrolled iOS home list in the covered route through rotation and back', () => {
  state.platform = 'ios';
  function HomeRoute({ focused }: { focused: boolean }) {
    const resident = useResidentHomeList();
    const list = <ListProbe onSelect={() => {}} />;
    return <section data-home-route>{resident.enabled
      ? <ResidentHomeList focused={focused} top={80} left={0} right={0}>{list}</ResidentHomeList>
      : list}</section>;
  }
  const host = document.createElement('div'); const root = createRoot(host); roots.push(root);
  const render = (focused: boolean) => act(() => root.render(
    <ResidentHomeListProvider><HomeRoute focused={focused} /></ResidentHomeListProvider>,
  ));
  render(true);
  const list = host.querySelector('[data-home-route] [data-select]');
  expect(list).not.toBeNull();
  act(() => (host.querySelector('[data-scroll]') as HTMLButtonElement).click());
  for (const width of [669, 951, 430, 951]) {
    state.width = width; render(true);
    expect(host.querySelector('[data-home-route] [data-select]')).toBe(list);
    state.segments = ['sessions', '[sessionId]']; render(false);
    expect(host.querySelector('[data-home-route] [data-select]')).toBe(list);
    expect(list?.textContent).toBe('240');
    state.segments = []; render(true);
    expect(host.querySelector('[data-home-route] [data-select]')).toBe(list);
  }
  expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
});

it('does not draw the retained iOS sidebar over home during return', () => {
  state.platform = 'ios';
  state.segments = ['sessions', '[sessionId]'];
  const host = document.createElement('div'); const root = createRoot(host); roots.push(root);
  const render = () => act(() => root.render(<Scene detail homeSelect={() => {}} detailSelect={() => {}} />));
  render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-opacity')).toBe('1');
  state.segments = []; render();
  expect(host.querySelector('[data-host]')?.getAttribute('data-opacity')).toBe('0');
  expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
});

it('revokes an unmounted iOS drawer while the next task waits for measurement', () => {
  state.platform = 'ios'; state.segments = ['sessions', '[sessionId]'];
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const oldSelect = vi.fn(), nextSelect = vi.fn();
  const render = (task: string | null) => act(() => root.render(<ResidentHomeListProvider>
    {task ? <ResidentHomeList key={task} focused top={80} left={0} right={0}>
      <ListProbe onSelect={task === 'old' ? oldSelect : nextSelect} />
    </ResidentHomeList> : null}
  </ResidentHomeListProvider>));
  render('old');
  expect(host.querySelector('[data-select]')).not.toBeNull();
  state.deferMeasure = true; render('old');
  state.segments = []; render(null);
  act(() => { while (state.measurements.length) state.measurements.shift()!(); });
  state.segments = ['sessions', '[sessionId]']; render('next');
  expect(host.querySelector('[data-select]')).toBeNull();
  act(() => { while (state.measurements.length) state.measurements.shift()!(); });
  act(() => (host.querySelector('[data-select]') as HTMLButtonElement).click());
  expect(nextSelect).toHaveBeenCalledOnce(); expect(oldSelect).not.toHaveBeenCalled();
});

it('keeps the new drawer entry when an older retained owner unmounts later', () => {
  state.platform = 'ios'; state.segments = ['sessions', '[sessionId]'];
  const host = document.createElement('div'), root = createRoot(host); roots.push(root);
  const oldSelect = vi.fn(), nextSelect = vi.fn();
  const render = (old: boolean, next: boolean) => act(() => root.render(<ResidentHomeListProvider>
    {old ? <ResidentHomeList key="old" focused={!next} top={80} left={0} right={0}>
      <ListProbe onSelect={oldSelect} />
    </ResidentHomeList> : null}
    {next ? <ResidentHomeList key="next" focused top={80} left={0} right={0}>
      <ListProbe onSelect={nextSelect} />
    </ResidentHomeList> : null}
  </ResidentHomeListProvider>));
  render(true, false); render(true, true);
  const list = host.querySelector('[data-select]');
  render(false, true);
  expect(host.querySelector('[data-select]')).toBe(list);
  act(() => (list as HTMLButtonElement).click());
  expect(nextSelect).toHaveBeenCalledOnce(); expect(oldSelect).not.toHaveBeenCalled();
});

it('restores the saved sidebar width when Android reports a release after the available range changed', async () => {
  sidebarStorage.getItem.mockResolvedValue('365');
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  expect(pane.width()).toBe(365);
  act(() => state.pan.handlers.onStart());
  act(() => state.pan.handlers.onUpdate({ translationX: -21 }));
  expect(pane.width()).toBe(344);
  state.width = 780;
  await pane.render();
  await act(async () => state.pan.handlers.onEnd({ translationX: 60 }));
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
  state.width = 1000;
  await pane.render();
  expect(pane.width()).toBe(365);
});

it('does not replace the remembered wide Android width when cancelling a drag in a temporarily narrower pane', async () => {
  sidebarStorage.getItem.mockResolvedValue('410');
  const pane = mountSavedAndroidTaskWidth();
  state.width = 860;
  await pane.render();
  expect(pane.width()).toBe(380);
  act(() => state.pan.handlers.onStart());
  act(() => state.pan.handlers.onUpdate({ translationX: -31 }));
  expect(pane.width()).toBe(349);
  act(() => state.pan.handlers.onFinalize({}, false));
  expect(pane.width()).toBe(380);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
  state.width = 1000;
  await pane.render();
  expect(pane.width()).toBe(410);
});

it('does not replace a clamped Android preference when a completed drag ends without changing the displayed width', async () => {
  sidebarStorage.getItem.mockResolvedValue('410');
  const pane = mountSavedAndroidTaskWidth();
  state.width = 860;
  await pane.render();
  expect(pane.width()).toBe(380);
  act(() => state.pan.handlers.onStart());
  act(() => state.pan.handlers.onUpdate({ translationX: -31 }));
  expect(pane.width()).toBe(349);
  await act(async () => state.pan.handlers.onEnd({ translationX: 0 }));
  expect(pane.width()).toBe(380);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
  state.width = 1000;
  await pane.render();
  expect(pane.width()).toBe(410);
});

it.each(['before', 'after'])('resumes the Android width restore when the first drag is cancelled and storage resolves %s cancellation', async timing => {
  let finishRead!: (value: string | null) => void;
  sidebarStorage.getItem.mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  expect(pane.width()).toBe(400);
  act(() => state.pan.handlers.onStart());
  act(() => state.pan.handlers.onUpdate({ translationX: -55 }));
  expect(pane.width()).toBe(345);
  if (timing === 'before') {
    await act(async () => finishRead('365'));
    expect(pane.width()).toBe(345);
  }
  act(() => state.pan.handlers.onFinalize({}, false));
  if (timing === 'after') {
    expect(pane.width()).toBe(400);
    await act(async () => finishRead('365'));
  }
  expect(pane.width()).toBe(365);
  expect(sidebarStorage.getItem).toHaveBeenCalledTimes(1);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
});

it('keeps the remembered Android width when an accessibility increment is already at the temporary boundary', async () => {
  sidebarStorage.getItem.mockResolvedValue('410');
  const pane = mountSavedAndroidTaskWidth();
  state.width = 860;
  await pane.render();
  expect(pane.width()).toBe(380);
  await act(async () => state.divider.onAccessibilityAction({ nativeEvent: { actionName: 'increment' } }));
  expect(pane.width()).toBe(380);
  expect(sidebarStorage.setItem).not.toHaveBeenCalled();
  state.width = 1000;
  await pane.render();
  expect(pane.width()).toBe(410);
});

it('honors a completed Android drag over a storage response that finishes afterward', async () => {
  let finishRead!: (value: string | null) => void;
  sidebarStorage.getItem.mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
  const pane = mountSavedAndroidTaskWidth();
  await pane.render();
  act(() => state.pan.handlers.onStart());
  await act(async () => state.pan.handlers.onEnd({ translationX: -32 }));
  expect(pane.width()).toBe(368);
  await act(async () => finishRead('365'));
  expect(pane.width()).toBe(368);
  expect(sidebarStorage.getItem).toHaveBeenCalledTimes(1);
  expect(sidebarStorage.setItem.mock.calls.map(([, value]) => value)).toEqual(['368']);
});
