vi.mock('@/session/TaskDrawerPresentation', () => ({ TaskDrawerPresentationProvider: ({ children }: any) => children }));
// @vitest-environment jsdom
import { act, useCallback, useContext, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NavigationContext, NavigationProvider, NavigationRouteContext, useFocusEffect, useIsFocused, useRoute } from 'expo-router/react-navigation';
import { SharedTaskListProvider, SharedTaskListContent } from '@/session/SharedTaskList';
import { SessionDrawerNavigationContext } from '@/session/SessionDrawerNavigationContext';
import { useRemoteSessionStoreVisibility } from '@/session/remoteSessionStore';
const state = vi.hoisted(() => ({ segments: ['companions', 'groups', '[groupId]'], persistent: true, sidebarCollapsed: false, column: null as null | { dismissed: boolean }, mounts: 0, unmounts: 0 }));
vi.mock('react-native', () => ({ View: ({ children, pointerEvents, style }: any) => <div data-input={pointerEvents} data-width={style?.width}>{children}</div>, StyleSheet: { hairlineWidth: 1, create: (styles: any) => styles } }));
vi.mock('expo-router', () => ({ useSegments: () => state.segments }));
vi.mock('expo-router/react-navigation', async () => {
  const React = await import('react');
  const NavigationContext = React.createContext<any>(null);
  const NavigationRouteContext = React.createContext<any>(undefined);
  const FocusedRouteKeyContext = React.createContext<string | undefined>(undefined);
  const IsFocusedContext = React.createContext<boolean | undefined>(undefined);
  function NavigationProvider({ route, navigation, children }: { route: { key?: string }; navigation: any; children: React.ReactNode }) {
    const parentIsFocused = React.useContext(IsFocusedContext);
    const focusedRouteKey = React.useContext(FocusedRouteKeyContext);
    const isFocused = route.key === undefined
      ? (parentIsFocused ?? true)
      : (parentIsFocused == null || parentIsFocused ? focusedRouteKey === route.key : false);
    return React.createElement(
      NavigationRouteContext.Provider,
      { value: route },
      React.createElement(
        NavigationContext.Provider,
        { value: navigation },
        React.createElement(IsFocusedContext.Provider, { value: isFocused }, children),
      ),
    );
  }
  function useIsFocused() {
    const isFocused = React.useContext(IsFocusedContext);
    if (isFocused === undefined) throw new Error('Missing IsFocusedContext');
    return isFocused;
  }
  function useRoute() {
    return React.useContext(NavigationRouteContext);
  }
  function useFocusEffect(effect: () => void | (() => void)) {
    const navigation = React.useContext(NavigationContext);
    React.useEffect(() => {
      let focused = false;
      let cleanup: void | (() => void);
      if (navigation?.isFocused?.()) {
        cleanup = effect();
        focused = true;
      }
      const unsubFocus = navigation?.addListener?.('focus', () => {
        if (focused) return;
        cleanup?.();
        cleanup = effect();
        focused = true;
      });
      const unsubBlur = navigation?.addListener?.('blur', () => {
        cleanup?.();
        cleanup = undefined;
        focused = false;
      });
      return () => {
        cleanup?.();
        unsubFocus?.();
        unsubBlur?.();
      };
    }, [effect, navigation]);
  }
  return { NavigationContext, NavigationProvider, NavigationRouteContext, useFocusEffect, useIsFocused, useRoute };
});
vi.mock('@/session/NativeResidentHistory', () => ({
  NativeTaskDrawerHost: ({ children, surfaceId }: any) => <div data-native-host={surfaceId}>{children}</div>,
  NativeHistorySlot: ({ surfaceId, onDock }: any) => <button data-native-slot={surfaceId} onClick={onDock}>dock</button>,
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({ width: 1194, insets: { top: 0, left: 0 } }) }));
vi.mock('@/session/ResidentHomeList', () => ({ LocalHomeList: ({ children }: any) => children, useSessionPaneLayout: () => ({ persistent: state.persistent, sidebarCollapsed: state.sidebarCollapsed }), useSlidingSidebarColumn: () => state.column }));
vi.mock('@/session/sessionPaneMotion', () => ({ useSessionPaneMotion: () => state.column && {}, PaneColumnClip: ({ width, children }: any) => <div data-clip={width}>{children}</div> }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surface: 'white', border: 'gray' } }) }));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: 'none' }) }));
const groupAction = vi.fn(() => true), taskAction = vi.fn(() => true);
const rootNav = { isFocused: () => true, addListener: () => () => {} } as any;
const groupNav = { isFocused: () => true, addListener: () => () => {} } as any;
const taskNav = { isFocused: () => true, addListener: () => () => {} } as any;
let root: ReturnType<typeof createRoot>, host: HTMLDivElement;
function RootHost({ account = 'first', children }: { account?: string; children: React.ReactNode }) {
  return <NavigationProvider route={{ key: undefined, name: 'root' } as any} navigation={rootNav}>
    <SharedTaskListProvider key={account}>{children}</SharedTaskListProvider>
  </NavigationProvider>;
}
function Home() {
  const [value, setValue] = useState('');
  const action = useContext(SessionDrawerNavigationContext);
  const route = useContext(NavigationRouteContext);
  const focused = useIsFocused();
  useEffect(() => { state.mounts++; return () => { state.unmounts++; }; }, []);
  return <><input value={value} onChange={event => setValue(event.target.value)} />
    <button data-select data-focused={String(focused)} onClick={() => { setValue('kept search'); action?.('/settings'); }}>{route?.name}</button></>;
}
function Owner({ name, active = true, onDock }: { name: 'group' | 'task'; active?: boolean; onDock?: () => void }) {
  const navigation = name === 'group' ? groupNav : taskNav;
  return <NavigationContext.Provider value={navigation}><NavigationRouteContext.Provider value={{ key: name, name }}>
    <SessionDrawerNavigationContext.Provider value={name === 'group' ? groupAction : taskAction}>
      <SharedTaskListContent width={400} height={669} active={active} onDock={onDock}><Home /></SharedTaskListContent>
    </SessionDrawerNavigationContext.Provider>
  </NavigationRouteContext.Provider></NavigationContext.Provider>;
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.segments = ['companions', 'groups', '[groupId]']; state.persistent = true; state.sidebarCollapsed = false; state.column = null; state.mounts = 0; state.unmounts = 0;
  groupNav.isFocused = () => true; taskNav.isFocused = () => true;
  groupAction.mockClear(); taskAction.mockClear(); host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
it('keeps the same sidebar, search and native slot when group and task routes replace each other', () => {
  const show = (name: 'group' | 'task') => act(() => root.render(<RootHost><Owner key={name} name={name} /></RootHost>));
  show('group'); const input = host.querySelector('input')!, slot = host.querySelector('[data-native-slot]');
  act(() => (host.querySelector('[data-select]') as HTMLElement).click());
  show('task');
  expect(host.querySelector('input')).toBe(input); expect(input.value).toBe('kept search');
  expect(host.querySelector('[data-native-slot]')).toBe(slot);
  act(() => (host.querySelector('[data-select]') as HTMLElement).click());
  expect(taskAction).toHaveBeenCalledOnce(); expect(groupAction).toHaveBeenCalledOnce();
  show('group'); expect(state.mounts).toBe(1); expect(state.unmounts).toBe(0);
});
it('ignores a departing route cleanup after its successor has published', () => {
  const show = (old: boolean) => act(() => root.render(<RootHost>
    {old ? <Owner key="group" name="group" /> : null}<Owner key="task" name="task" />
  </RootHost>));
  show(true); show(false);
  expect(host.querySelector('[data-select]')?.textContent).toBe('task');
  expect(host.querySelector('[data-input]')?.getAttribute('data-input')).toBe('auto');
  expect(state.mounts).toBe(1);
});
it('parks the list outside detail routes and acknowledges docking after rotation', () => {
  const onDock = vi.fn();
  const show = () => act(() => root.render(<RootHost><Owner name="group" active={false} onDock={onDock} /></RootHost>));
  show(); const input = host.querySelector('input');
  expect(host.querySelector('[data-select]')?.getAttribute('data-focused')).toBe('false');
  state.segments = ['settings']; show(); expect(host.querySelector('[data-native-slot]')).toBeNull();
  state.segments = ['sessions', '[sessionId]']; state.persistent = false; show(); expect(host.querySelector('[data-native-slot]')).toBeNull();
  state.persistent = true; show(); act(() => (host.querySelector('[data-native-slot]') as HTMLElement).click());
  expect(onDock).toHaveBeenCalledOnce(); expect(host.querySelector('input')).toBe(input); expect(state.mounts).toBe(1);
});
it('discards the retained list on account replacement', () => {
  const show = (account: string) => act(() => root.render(<RootHost account={account}><Owner name="group" /></RootHost>));
  show('first'); act(() => (host.querySelector('[data-select]') as HTMLElement).click());
  show('second'); expect(host.querySelector('input')?.value).toBe(''); expect(state.mounts).toBe(2); expect(state.unmounts).toBe(1);
});

it('scopes real IsFocusedContext and useFocusEffect for inactive drawers and blurred route owners', () => {
  let ownerFocused = true;
  const listeners = { focus: new Set<() => void>(), blur: new Set<() => void>() };
  const liveNav = {
    isFocused: () => ownerFocused,
    addListener: (event: 'focus' | 'blur', cb: () => void) => {
      listeners[event]?.add(cb);
      return () => { listeners[event]?.delete(cb); };
    },
  } as any;
  const events: string[] = [];
  let observedFocused = false;
  let observedRouteName: string | undefined;
  function FocusProbe() {
    observedFocused = useIsFocused();
    observedRouteName = useRoute().name;
    useFocusEffect(useCallback(() => {
      events.push('focus');
      return () => { events.push('blur'); };
    }, []));
    useEffect(() => { state.mounts++; return () => { state.unmounts++; }; }, []);
    return <div data-probe-focused={String(observedFocused)}>{observedRouteName}</div>;
  }
  const renderDrawer = (active: boolean) => act(() => root.render(
    <RootHost>
      <NavigationContext.Provider value={liveNav}>
        <NavigationRouteContext.Provider value={{ key: 'task-1', name: 'sessions/[sessionId]' }}>
          <SharedTaskListContent width={400} height={669} active={active}>
            <FocusProbe />
          </SharedTaskListContent>
        </NavigationRouteContext.Provider>
      </NavigationContext.Provider>
    </RootHost>,
  ));

  renderDrawer(false);
  expect(observedFocused).toBe(false);
  expect(observedRouteName).toBe('sessions/[sessionId]');
  expect(events).toEqual([]);

  renderDrawer(true);
  expect(observedFocused).toBe(true);
  expect(observedRouteName).toBe('sessions/[sessionId]');
  expect(events).toEqual(['focus']);

  act(() => {
    ownerFocused = false;
    for (const cb of [...listeners.blur]) cb();
  });
  expect(observedFocused).toBe(false);
  expect(events).toEqual(['focus', 'blur']);

  act(() => {
    ownerFocused = true;
    for (const cb of [...listeners.focus]) cb();
  });
  expect(observedFocused).toBe(true);
  expect(events).toEqual(['focus', 'blur', 'focus']);

  renderDrawer(false);
  expect(observedFocused).toBe(false);
  expect(events).toEqual(['focus', 'blur', 'focus', 'blur']);
  expect(state.mounts).toBe(1);
  expect(state.unmounts).toBe(0);
});

it('pauses RemoteSessionStoreSubscriptionGate while the shared task list is inactive', () => {
  const readActive: { current: (() => boolean) | null } = { current: null };
  const resumes = vi.fn();
  function StoreGateProbe() {
    const { isActive, onResume } = useRemoteSessionStoreVisibility();
    readActive.current = isActive;
    useEffect(() => onResume(resumes), [onResume]);
    return <div data-store-active={String(isActive())} />;
  }
  const renderList = (active: boolean) => act(() => root.render(
    <RootHost>
      <NavigationContext.Provider value={taskNav}>
        <NavigationRouteContext.Provider value={{ key: 'task-gate', name: 'sessions/[sessionId]' }}>
          <SharedTaskListContent width={400} height={669} active={active}>
            <StoreGateProbe />
          </SharedTaskListContent>
        </NavigationRouteContext.Provider>
      </NavigationContext.Provider>
    </RootHost>,
  ));

  renderList(false);
  expect(readActive.current?.()).toBe(false);
  expect(resumes).not.toHaveBeenCalled();

  renderList(true);
  expect(readActive.current?.()).toBe(true);
  expect(resumes).toHaveBeenCalledTimes(1);

  renderList(false);
  expect(readActive.current?.()).toBe(false);
});

it('hides the native column slot on iOS while sidebarCollapsed is true without unmounting the retained list', () => {
  const show = () => act(() => root.render(<RootHost><Owner name="task" active={!state.sidebarCollapsed} /></RootHost>));
  show();
  const input = host.querySelector('input')!;
  expect(host.querySelector('[data-native-slot]')).not.toBeNull();
  act(() => (host.querySelector('[data-select]') as HTMLElement).click());
  state.sidebarCollapsed = true;
  show();
  expect(host.querySelector('[data-native-slot]')).toBeNull();
  expect(host.querySelector('input')).toBe(input);
  expect(input.value).toBe('kept search');
  state.sidebarCollapsed = false;
  show();
  expect(host.querySelector('[data-native-slot]')).not.toBeNull();
  expect(host.querySelector('input')).toBe(input);
  expect(state.mounts).toBe(1);
  expect(state.unmounts).toBe(0);
});

it('slides the same native slot away and back, ignoring input while it is dismissed', () => {
  const show = (dismissed: boolean, sidebarCollapsed: boolean) => {
    Object.assign(state, { column: { dismissed }, sidebarCollapsed });
    act(() => root.render(<RootHost><Owner name="task" /></RootHost>));
    return host.querySelector<HTMLElement>('[data-clip="1194"] [data-native-slot]')!;
  };
  const slot = show(false, false);
  expect(slot.parentElement!.dataset.input).toBe('auto');
  expect(slot.parentElement!.dataset.width).toBe('400');
  for (const settled of [false, true]) {
    expect(show(true, settled)).toBe(slot);
    expect(slot.parentElement!.dataset.input).toBe('none');
  }
  expect(show(false, true)).toBe(slot);
  expect(slot.parentElement!.dataset.input).toBe('auto');
  expect([state.mounts, state.unmounts]).toEqual([1, 0]);
});
