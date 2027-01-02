// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement, memo, Profiler, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type Context, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as expoRouter from 'expo-router';
import { NavigationContext } from 'expo-router/react-navigation';
import { Platform } from 'react-native';
import { StackRouter } from 'expo-router/build/react-navigation/routers/StackRouter';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { PendingOpenFill } from '@/session/PendingOpenFill';
import { beginPendingOpen, cancelWaitingOpen, PENDING_OPEN_FALLBACK_MS, usePendingOpen, usePendingOpenArrival, useShownSelection } from '@/session/pendingOpen';
import { TaskListTransitionContext, useTaskListTransition } from '@/session/SessionDrawerNavigationContext';
import { NewSessionLayout } from '@/session/NewSessionLayout';
import { taskListSessionTarget } from '@/session/sessionDrawerNavigation';
import { SessionTaskLayout, type SessionTaskChrome } from '@/session/SessionTaskLayout';
import { resolveMobileSessionRowStatus } from '@/session/sessionRightStatus';
import { useSessionSendNavigation } from '@/session/useSessionSendNavigation';
import { useTaskListNavigation } from '@/session/useTaskListNavigation';
import { motionDuration } from '@/theme/tokens';
import { forwardNavigationLock, navigationTargetKey } from '@/utils/navigationLock';
import { useNavigationReady } from '@/utils/useGuardedPush';
import { reduceStack, stackState } from './navigationFixture';

const h = vi.hoisted(() => ({ reduceMotion: false, collapsed: false, push: vi.fn(), List: null as any, Other: null as any }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ status: 'online', connectionEpoch: 1 }) }));
vi.mock('react-native', () => ({
  Keyboard: { dismiss() {} }, Platform: { OS: 'android' }, Alert: { alert: vi.fn() },
  View: ({ children }: any) => <div>{children}</div>,
  StyleSheet: { absoluteFill: { position: 'absolute' }, create: <T,>(styles: T) => styles },
}));
vi.mock('react-native-reanimated', () => ({ default: { View: ({ testID, style }: any) => {
  const flat = Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
  return <i data-testid={testID} data-opacity={flat.opacity} data-fade={`${flat.transitionProperty}:${flat.transitionDuration}`} />;
} }, cancelAnimation: vi.fn() }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => h.reduceMotion, getCachedReduceMotionEnabled: () => h.reduceMotion }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surfaceChip: '#eee' }, mode: 'light' }) }));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => undefined, isWallpaperActive: () => false, wallpaperRaisedFill: () => '' }));
vi.mock('@/theme/WallpaperBackdrop', () => ({ WallpaperBackdrop: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true, user: { id: 'me' }, getAccessToken: async () => 'token' }) }));
vi.mock('expo-router/react-navigation', async () => {
  const { createContext, useContext } = await import('react');
  const NavigationContext = createContext<any>(null);
  return { NavigationContext, usePreventRemove: () => {}, useIsFocused: () => useContext(NavigationContext).isFocused() };
});
vi.mock('expo-router', async () => {
  const { createContext, useContext, useEffect } = await import('react');
  const { NavigationContext } = await import('expo-router/react-navigation') as any;
  const RouteParams = createContext({});
  const useFocused = () => (useContext(NavigationContext) as any).isFocused();
  return {
    RouteParams, useLocalSearchParams: () => useContext(RouteParams), usePathname: () => '',
    useFocusEffect: (effect: () => void | (() => void)) => { const focused = useFocused(); useEffect(() => focused ? effect() : undefined, [effect, focused]); },
    useNavigation: () => useContext(NavigationContext), useIsFocused: useFocused,
    useRouter: () => ({ push: h.push }),
  };
});
vi.mock('@/session/useSessionHeaderHeight', () => ({ useSessionHeaderHeight: () => 44 }));
vi.mock('@/session/mobileDurableOutbox', () => ({ mobileDurableOutbox: { getSnapshot: () => none, subscribe: () => () => {} } }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => [], getSessionDeviceId: () => 'mac', resolveCanonicalDeviceId: (id: string) => id,
    getCompanionHomeTarget: () => null, getCompanionHomeDeviceId: () => null, onSessionRemoved: () => () => {} },
  useRemoteSessionLinkTarget: () => null, useRemoteSessionDetail: () => local,
}));
vi.mock('@/session/PluginSessionPage', () => ({ PluginSessionPage: () => null }));
vi.mock('@/session/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: any) => children, CompanionHomeEntryResolver: () => null }));
vi.mock('@/session/RecentMessageHistories', () => ({ MessageHistoryOverlay: ({ children }: any) => children }));
vi.mock('@/session/NativeResidentHistory', () => ({ NativeTaskDrawerHost: null, NativeHistoryHost: null, NativeHistorySlot: null }));
vi.mock('@/session/ResidentHomeList', () => ({ useSessionSidebarWidthPreference: () => ({ width: null }),
  useSessionPaneLayout: () => ({ persistent: true, sidebarCollapsed: h.collapsed, sidebarWidth: 320, detail: { x: 320, y: 0, width: 680, height: 800 } }) }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindowDimensions: () => ({ width: 1000, height: 800, fontScale: 1 }),
  useAdaptiveWindow: () => ({ barEdge: 'none', width: 1000, height: 800, insets: { top: 0, left: 0, right: 0, bottom: 0 }, regions: [], regularWidth: true, reservedRegionsSupported: false }),
  PaneViewportProvider: ({ children }: any) => children,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key, language: 'en' } }));
vi.mock('@/session/SessionListDrawer', () => ({ SessionListDrawer: (props: any) => <h.List {...props} /> }));
const none: never[] = [], local = { source: 'local' };

const homeSource = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8');
const teammatesSource = readFileSync(resolve(process.cwd(), 'src/session/HomeTeammatesSection.tsx'), 'utf8');
function handler(source: string, name: string) {
  const tree = ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let found: ts.Expression | undefined;
  (function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) found = node.initializer;
    ts.forEachChild(node, visit);
  })(tree);
  if (ts.isCallExpression(found!)) found = found.arguments[0];
  const code = ts.transpileModule(`const run = ${found!.getText(tree)};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return (scope: Record<string, unknown>) => new Function(...Object.keys(scope), `${code}\nreturn run;`)(...Object.values(scope));
}
const openSession = handler(homeSource, 'openSession'), openGroup = handler(teammatesSource, 'openGroup');

type Route = { key: string; name: string; params?: object };
const ROUTES = ['index', 'sessions/[sessionId]', 'sessions/new', 'companions/groups/[groupId]', 'settings'];
const config = { routeNames: ROUTES, routeParamList: {}, routeGetIdList: {} };
const router = StackRouter({ initialRouteName: 'index' });
const RouteParams = (expoRouter as unknown as { RouteParams: Context<object> }).RouteParams;
let root: Root, host: HTMLDivElement;
let stack: ReturnType<typeof stackState>;
let show: (next: typeof stack) => void;
let stalled: object[] | null, swipeOpen: boolean, wide: boolean, rows: number;
let send: ReturnType<typeof useSessionSendNavigation>;
let drawn: string[], painted: string[];
const setError = vi.fn(), selected = vi.fn(), keepPriority = vi.fn();
const creatingRef = { current: false };
const lists = new Map<string, { task(id: string, extra?: object, fork?: boolean): void; group(id: string): void }>();
const frames = new Map<number, FrameRequestCallback>();
const rounds: Array<() => void> = [];
let frameId = 0;

function dispatch(action: object) {
  if (stalled) stalled.push(action);
  else show(stack = reduceStack(router as never, stack, action as never, config as never));
}
const navigations = new Map<string, any>();
function navigationFor(key: string) {
  if (!navigations.has(key)) navigations.set(key, {
    isFocused: () => stack.routes[stack.index].key === key, getState: () => stack, setOptions() {}, dispatch, addListener: () => () => {},
    replaceParams: (params: object) => dispatch({ type: 'REPLACE_PARAMS', payload: { params }, source: key }),
  });
  return navigations.get(key);
}

const Row = memo(function Row({ kind, id }: { kind: 'task' | 'group'; id: string }) {
  drawn.push(id);
  return <Profiler id={id} onRender={(_id, phase) => { if (phase !== 'mount') painted.push(id); }}>
    <div data-row={id}><PendingOpenFill kind={kind} id={id} deviceId="mac" /></div></Profiler>;
});
h.List = function List({ onSelectSession, runNavigation, currentSessionId }: any) {
  const navigation = useContext(NavigationContext as Context<any>);
  const guardedPush = useTaskListNavigation({ sidebar: wide, runNavigation });
  const navigationReady = useNavigationReady();
  const beginPendingOpen = usePendingOpen();
  const swipeRegistry = { closeOpenRow: () => swipeOpen };
  const task = openSession({
    canOpenSession: () => true, performance, swipeRegistry, holdViewedPriorityRank: (_hold: object, id: string) => keepPriority(id), advanceViewedPriorityHold() {}, homeViewedPriorityHold: {},
    priorityContextRef: {}, leftHomeForSessionRef: {}, applyPriorityHoldAfterOpening() {}, workerTargets: { current: new Map() },
    taskListSessionTarget, remoteSessionStore: { getSessionDeviceId: () => null }, startSessionOpen() {}, setError, t: (key: string) => key, rememberTask() {},
    navigationHost: { current: { onSelectSession: onSelectSession && ((item: any) => { selected(item.session.id); onSelectSession(item); }), currentSessionId } },
    navigationReady, guardedPush, beginPendingOpen, cancelWaitingOpen,
  });
  const group = openGroup({ swipeRegistry, navigationReady, beginPendingOpen, Keyboard: { dismiss() {} }, push: guardedPush,
    botGroupRoute: (on: { deviceId: string }, groupId: string) => ({ pathname: '/companions/groups/[groupId]', params: { groupId, deviceId: on.deviceId } }) });
  lists.set(navigation.key, {
    task: (id, extra, fork) => task({ session: { id, deviceLinkDeviceId: 'mac' }, ...extra }, fork),
    group: id => group({ host: { deviceId: 'mac' }, item: { ref: { id } } }),
  });
  return <section data-list={navigation.key}>
    {Array.from({ length: rows }, (_, index) => <Row key={index} kind="task" id={index < 26 ? String.fromCharCode(97 + index) : `row-${index}`} />)}
    {['team', 'other'].map(id => <Row key={id} kind="group" id={id} />)}
  </section>;
};
function TaskContent({ chrome }: { chrome: SessionTaskChrome }) {
  send = useSessionSendNavigation('open');
  chrome.deferSendNavigationRef.current = send.deferSendNavigation;
  return null;
}
function GroupPage({ params, focused }: { params: object; focused: boolean }) {
  usePendingOpenArrival(params, focused);
  return <h.List />;
}
function Page({ route, focused }: { route: Route; focused: boolean }): ReactNode {
  if (route.name === 'index') return <h.List />;
  if (route.name === 'sessions/[sessionId]') return <SessionTaskLayout>{chrome => <TaskContent chrome={chrome} />}</SessionTaskLayout>;
  if (route.name === 'sessions/new') return <NewSessionLayout creatingRef={creatingRef}>{null}</NewSessionLayout>;
  return route.name === 'settings' ? null : <GroupPage params={route.params!} focused={focused} />;
}
function App() {
  const [shown, setShown] = useState(stack);
  show = setShown;
  const transition = useTaskListTransition();
  const top = shown.routes[shown.index].key;
  useEffect(() => { transition.finish({ type: 'state' }); }, [shown, transition.finish]);
  useLayoutEffect(() => { h.push.mockImplementation((href: any) => dispatch({ type: 'PUSH', payload: { name: href.pathname.slice(1), params: href.params } })); }, []);
  return <TaskListTransitionContext.Provider value={wide ? transition.run : undefined}>{shown.routes.map(route =>
    <NavigationContext.Provider key={route.key} value={Object.assign(navigationFor(route.key), { key: route.key })}>
      <RouteParams.Provider value={route.params ?? {}}><Page route={route} focused={route.key === top} /></RouteParams.Provider>
    </NavigationContext.Provider>)}</TaskListTransitionContext.Provider>;
}

function nextRound() { act(() => { for (const callback of rounds.splice(0)) callback(); }); }
function frame() { nextRound(); act(() => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(0); } }); }
const settle = () => { for (let index = 0; index < 4; index++) frame(); };
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const topKey = () => stack.routes[stack.index].key;
const list = (key = topKey()) => lists.get(key)!;
const task = (id: string, extra?: object) => act(() => list().task(id, extra));
const group = (id: string) => act(() => list().group(id));
const fills = () => [...host.querySelectorAll(`[data-list="${topKey()}"] [data-testid="home.pendingOpen"]`)];
const lit = () => fills().map(fill => fill.closest('[data-row]')!.getAttribute('data-row'));
const names = () => stack.routes.map(({ name, params }) => {
  const { sessionId, groupId } = (params ?? {}) as Record<string, string>;
  return sessionId ?? groupId ?? (name === 'index' ? 'home' : name);
});
const land = () => { const waiting = stalled!; stalled = null; act(() => { for (const action of waiting) dispatch(action); }); };
const render = () => act(() => root.render(<App />));
function openTask(id: string) {
  render();
  task(id); settle(); advance(motionDuration.exit);
  expect(names()).toEqual(['home', id]);
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => rounds.push(callback));
  frames.clear(); rounds.length = 0; navigations.clear(); lists.clear(); vi.clearAllMocks();
  stalled = null; swipeOpen = false; wide = true; creatingRef.current = false; rows = 4; drawn = []; painted = []; h.reduceMotion = false;
  forwardNavigationLock.reset(); setMobileAuthOwner('first');
  stack = stackState(config as never, 'index');
  host = document.createElement('div'); root = createRoot(host);
});
afterEach(() => {
  settle(); advance(5000);
  act(() => root.unmount());
  vi.useRealTimers(); vi.unstubAllGlobals();
});

describe.each([['phone', false], ['two panes', true]])('tapping a row on %s', (_name, isWide) => {
  beforeEach(() => { wide = isWide; });

  it.each([['task', 'b'], ['group', 'team']] as const)('lights the %s at once, enters after it was drawn, and fades once the page is up', (kind, id) => {
    render();
    if (kind === 'task') task(id); else group(id);
    expect(lit()).toEqual([id]);
    expect(names()).toEqual(['home']);
    stalled = []; settle(); advance(400);
    expect(lit()).toEqual([id]);
    land();
    expect(names()).toEqual(['home', id]);
    expect(fills().map(fill => [fill.getAttribute('data-opacity'), fill.getAttribute('data-fade')])).toEqual([['0', `opacity:${motionDuration.exit}`]]);
    advance(motionDuration.exit);
    expect(lit()).toEqual([]);
  });

  it.each([['task', 'b'], ['group', 'team']] as const)('enters the %s right after its light is handed over, without spending a frame on the light, and only once', (kind, id) => {
    render();
    if (kind === 'task') task(id); else group(id);
    expect([lit(), names()]).toEqual([[id], ['home']]);
    stalled = [];
    nextRound();
    if (isWide) { expect(stalled).toEqual([]); frame(); }
    expect(stalled).toHaveLength(1);
    expect(lit()).toEqual([id]);
    settle();
    expect(stalled).toHaveLength(1);
    land();
    expect(names()).toEqual(['home', id]);
  });

  it('still enters on the next frame when other work keeps the app busy, and only once', () => {
    render();
    stalled = [];
    task('b');
    const busy = rounds.splice(0);
    settle();
    expect(stalled).toHaveLength(1);
    rounds.push(...busy); nextRound();
    expect(stalled).toHaveLength(1);
    land();
    expect(names()).toEqual(['home', 'b']);
  });

  it('enters on a browser that cannot call back between frames, and only once', () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    render();
    stalled = [];
    task('b');
    expect(lit()).toEqual(['b']);
    settle();
    expect(stalled).toHaveLength(1);
    land();
    expect(names()).toEqual(['home', 'b']);
  });

  it('enters only the last of several taps that land before anything was sent', () => {
    render();
    act(() => { list().task('a'); list().group('team'); list().task('c'); list().task('b'); });
    expect(lit()).toEqual(['b']);
    settle();
    expect(names()).toEqual(['home', 'b']);
  });

  it('ignores another row once the first was sent, and takes one again when its page is up', () => {
    render();
    stalled = [];
    task('a'); settle();
    const sent = stalled.length;
    group('team'); task('b'); settle();
    expect(lit()).toEqual(['a']);
    expect(stalled).toHaveLength(sent);
    land();
    expect(names()).toEqual(['home', 'a']);
    act(() => dispatch({ type: 'POP_TO_TOP' }));
    group('team');
    expect(lit()).toEqual(['team']);
    settle();
    expect(names()).toEqual(['home', 'team']);
  });

  it('goes dark when the page never comes, and the next row opens', () => {
    render();
    stalled = [];
    task('a'); settle();
    advance(PENDING_OPEN_FALLBACK_MS - 1);
    expect(lit()).toEqual(['a']);
    advance(1);
    expect(lit()).toEqual([]);
    stalled = null;
    group('team'); settle();
    expect(names()).toEqual(['home', 'team']);
  });

  it('leaves a lock another entry took alone, and does not light a row that could not open', () => {
    render();
    expect(forwardNavigationLock.shouldAllow('settings')).toBe(true);
    task('a'); group('team'); settle();
    expect(lit()).toEqual([]);
    expect(names()).toEqual(['home']);
    expect(forwardNavigationLock.held()).toBe(true);
    forwardNavigationLock.reset();
    stalled = [];
    task('a'); settle();
    advance(PENDING_OPEN_FALLBACK_MS - 100);
    expect(forwardNavigationLock.shouldAllow('settings')).toBe(true);
    advance(100);
    expect(lit()).toEqual([]);
    expect(forwardNavigationLock.held()).toBe(true);
  });
});

describe('the list beside an open task', () => {
  it('neither lights nor switches while another entry holds the lock', () => {
    openTask('a');
    keepPriority.mockClear();
    expect(forwardNavigationLock.shouldAllow('settings')).toBe(true);
    task('b');
    expect(lit()).toEqual([]);
    settle();
    expect([selected.mock.calls, keepPriority.mock.calls, names()]).toEqual([[], [], ['home', 'a']]);
    expect(forwardNavigationLock.held()).toBe(true);
  });

  it('gives up a lit switch when another entry takes the lock before the frame', () => {
    openTask('a');
    keepPriority.mockClear();
    task('b');
    expect(lit()).toEqual(['b']);
    expect(forwardNavigationLock.shouldAllow('settings')).toBe(true);
    settle();
    expect(lit()).toEqual([]);
    expect([selected.mock.calls, keepPriority.mock.calls, names()]).toEqual([[], [], ['home', 'a']]);
    expect(forwardNavigationLock.held()).toBe(true);
  });

  it('switches tasks in place, then opens a group with nothing left lit', () => {
    openTask('a');
    const page = topKey();
    task('b');
    expect([lit(), selected.mock.calls]).toEqual([['b'], []]);
    settle(); advance(motionDuration.exit);
    expect(selected).toHaveBeenCalledExactlyOnceWith('b');
    expect([names(), topKey(), lit()]).toEqual([['home', 'b'], page, []]);
    group('team');
    expect(lit()).toEqual(['team']);
    settle(); advance(motionDuration.exit);
    expect([names(), lit()]).toEqual([['home', 'b', 'team'], []]);
  });

  it('still opens groups after one that never came and a switch in place', () => {
    openTask('a');
    stalled = [];
    group('team'); settle();
    task('b'); settle();
    expect(selected).not.toHaveBeenCalled();
    advance(PENDING_OPEN_FALLBACK_MS);
    stalled = null;
    task('b'); settle();
    expect(names()).toEqual(['home', 'b']);
    group('other'); settle();
    expect(names()).toEqual(['home', 'b', 'other']);
    advance(motionDuration.exit);
    expect(lit()).toEqual([]);
  });

  it('switches only to the last task tapped before the frame', () => {
    openTask('a');
    act(() => { list().task('b'); list().task('c'); });
    settle();
    expect(selected.mock.calls).toEqual([['c']]);
    expect(names()).toEqual(['home', 'c']);
  });

  it('drops a tap that is still waiting when the open task is tapped', () => {
    openTask('a');
    act(() => { list().group('team'); list().task('a'); });
    expect(lit()).toEqual([]);
    settle();
    expect(names()).toEqual(['home', 'a']);
  });

  it.each(['task', 'group'] as const)('goes to the first row it handed to a message still being sent, never to a later one (%s)', kind => {
    openTask('a');
    let finish!: () => boolean;
    act(() => { finish = send.beginSendHandoff(); });
    if (kind === 'task') task('b'); else group('team');
    settle();
    task('c'); settle();
    expect(lit()).toEqual([kind === 'task' ? 'b' : 'team']);
    expect(names()).toEqual(['home', 'a']);
    let left = false;
    act(() => { left = finish(); });
    settle();
    expect(left).toBe(true);
    expect(names()).toEqual(kind === 'task' ? ['home', 'b'] : ['home', 'a', 'team']);
  });
});

describe('a tap that leads nowhere', () => {
  it('goes dark at once when a task is being created, and the next row opens as soon as that fails', () => {
    render();
    act(() => dispatch({ type: 'PUSH', payload: { name: 'sessions/new', params: {} } }));
    creatingRef.current = true;
    task('a'); frame();
    expect(lit()).toEqual([]);
    group('team'); frame();
    expect(lit()).toEqual([]);
    expect(keepPriority).not.toHaveBeenCalled();
    creatingRef.current = false;
    task('b');
    expect(lit()).toEqual(['b']);
    settle();
    expect(names()).toEqual(['home', 'sessions/new', 'b']);
  });

  it('goes dark at once when the lock still refuses the same page', () => {
    render();
    forwardNavigationLock.shouldAllow(navigationTargetKey({ pathname: '/companions/groups/[groupId]', params: { groupId: 'team', deviceId: 'mac' } }));
    advance(700);
    group('team');
    expect(lit()).toEqual(['team']);
    frame();
    expect(lit()).toEqual([]);
    group('other'); settle();
    expect(names()).toEqual(['home', 'other']);
  });

  it('gives up two seconds after the tap even when it was never sent', () => {
    render();
    task('a');
    advance(PENDING_OPEN_FALLBACK_MS - 1);
    expect(lit()).toEqual(['a']);
    advance(1);
    expect(lit()).toEqual([]);
    settle();
    expect(names()).toEqual(['home']);
  });

  it('lets the next account open a row while the previous one was still on its way', () => {
    wide = false;
    render();
    stalled = [];
    task('a'); settle();
    act(() => setMobileAuthOwner('second'));
    expect(lit()).toEqual([]);
    stalled = null;
    forwardNavigationLock.reset();
    group('team'); settle();
    expect(names()).toEqual(['home', 'team']);
  });

  it.each([[false, 0], [true, 1]])('forgets only its own unsent tap when a list goes away (sent=%s)', (sent, left) => {
    let begin!: ReturnType<typeof usePendingOpen>;
    const Source = () => { begin = usePendingOpen(); return null; };
    const draw = (first: boolean, second: boolean) => act(() => root.render(<>
      {first ? <Source key="first" /> : null}{second ? <h.Other /> : null}
      <PendingOpenFill kind="task" id="a" deviceId="mac" /></>));
    h.Other = function Other() { usePendingOpen(); return null; };
    const drawn = () => host.querySelectorAll('[data-testid="home.pendingOpen"]').length;
    const go = vi.fn();
    draw(true, true);
    act(() => begin({ kind: 'task', id: 'a', deviceId: 'mac' })!.go(go));
    if (sent) frame();
    draw(true, false);
    expect(drawn()).toBe(1);
    draw(false, false);
    expect(drawn()).toBe(left);
    settle();
    expect(go).toHaveBeenCalledTimes(sent ? 1 : 0);
  });

  it.each([[false, 0], [true, 1]])('drops an unsent tap from a list that outlives its page when that page goes away (sent=%s)', (sent, opened) => {
    const enter = vi.fn();
    const Shown = ({ focused }: { focused: boolean }) => { usePendingOpenArrival({ groupId: 'team' }, focused); return null; };
    act(() => root.render(<Shown focused />));
    act(() => { beginPendingOpen({ kind: 'group', id: 'other', deviceId: 'mac' })!.go(enter); });
    if (sent) settle();
    act(() => root.render(<Shown focused={false} />));
    settle();
    expect(enter).toHaveBeenCalledTimes(opened);
  });

  it('keeps waiting for the tapped row while the open page only fills in its own details', () => {
    const Shown = ({ params }: { params: object }) => { usePendingOpenArrival(params, true); return null; };
    const show = (params: object) => act(() => root.render(<Shown params={params} />));
    const tap = (id: string) => {
      let accepted = false;
      act(() => {
        const request = beginPendingOpen({ kind: 'task', id, deviceId: 'mac' });
        accepted = !!request;
        request?.go(() => {});
      });
      return accepted;
    };
    show({ sessionId: 'a' });
    expect(tap('b')).toBe(true);
    settle();
    show({ sessionId: 'a', deviceId: 'mac', resourceId: 'bot' });
    expect(tap('c')).toBe(false);
    show({ sessionId: 'b', deviceId: 'mac' });
    expect(tap('c')).toBe(true);
  });

  it('does nothing on a list that already lost the screen', () => {
    wide = false;
    render();
    const home = topKey();
    task('a'); settle();
    act(() => { lists.get(home)!.task('b'); lists.get(home)!.group('team'); });
    settle();
    expect(names()).toEqual(['home', 'a']);
    expect(host.querySelector(`[data-list="${home}"] [data-row="b"] i, [data-list="${home}"] [data-row="team"] i`)).toBeNull();
  });

  it('leaves swipes, missing tasks and a finished branch without a light', () => {
    render();
    swipeOpen = true; task('a'); group('team');
    swipeOpen = false; task('a', { session: { id: 'a' } });
    expect(setError).toHaveBeenCalledOnce();
    expect(lit()).toEqual([]);
    act(() => list().task('a', {}, true));
    expect(lit()).toEqual([]);
    settle();
    expect(names()).toEqual(['home', 'a']);
  });

  it('goes dark at once when navigation throws', () => {
    wide = false;
    render();
    task('a');
    h.push.mockImplementationOnce(() => { throw new Error('boom'); });
    expect(() => frame()).toThrow('boom');
    act(() => {});
    expect(lit()).toEqual([]);
  });

  it('never enters after the app went to the background or the account changed', () => {
    const change = new Function('nextState', 'cancelWaitingOpen', homeSource.match(/if \(nextState === 'background'\) cancelWaitingOpen\(\);/)![0]);
    render();
    task('a');
    act(() => change('inactive', cancelWaitingOpen));
    expect(lit()).toEqual(['a']);
    act(() => change('background', cancelWaitingOpen));
    expect(lit()).toEqual([]);
    settle();
    task('a');
    act(() => setMobileAuthOwner('second'));
    settle();
    expect(lit()).toEqual([]);
    expect(names()).toEqual(['home']);
  });
});

describe('the light itself', () => {
  it('disappears without a fade under reduced motion', () => {
    h.reduceMotion = true;
    wide = false;
    render(); task('a');
    expect(lit()).toEqual(['a']);
    frame();
    expect(names()).toEqual(['home', 'a']);
    expect(host.querySelector('[data-testid="home.pendingOpen"]')).toBeNull();
  });

  it('updates only the old and the new fill in a list of hundreds', () => {
    rows = 400;
    render();
    drawn = []; painted = [];
    task('a');
    expect(painted).toEqual(['a']);
    painted = [];
    task('b');
    expect(painted.sort()).toEqual(['a', 'b']);
    expect(drawn).toEqual([]);
  });

  const rowWiring = ts.transpileModule(homeSource.match(/const highlightSidebarSelection = [\s\S]*?const active = .*;/)![0]
    .replace(/const highlightSidebarSelection = .*/, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const useRow = new Function('item', 'groupExpanded', 'group', 'highlightSidebarSelection', 'sessionIsRunning',
    'useHomeActiveSelectionValue', 'useShownSelection', 'resolveMobileSessionRowStatus', `${rowWiring}\nreturn { active, isCurrent, opens };`);

  const rowState = new Function('group', 'groupExpanded', 'selected', 'isCurrent',
    `return ${homeSource.match(/accessibilityState=\{(group \? .*selected \|\| isCurrent \})\}/)![1]};`);

  it.each([[true, false], [false, true]])('turns the current task row dark while another opens beside it, and still reads it as selected (highlighted=%s)', (highlightSidebarSelection, staysOn) => {
    const on = new Set<string>(), spoken = new Set<string>();
    const TaskRow = ({ id }: { id: string }) => {
      const { active, isCurrent } = useRow({ session: { id, deviceLinkDeviceId: 'mac' } }, false, undefined, highlightSidebarSelection, false,
        () => id === 'a', useShownSelection, resolveMobileSessionRowStatus);
      for (const [set, value] of [[on, active], [spoken, isCurrent]] as const) { if (value) set.add(id); else set.delete(id); }
      return null;
    };
    act(() => root.render(<>{['a', 'b'].map(id => createElement(TaskRow, { key: id, id }))}</>));
    act(() => { beginPendingOpen({ kind: 'task', id: 'b', deviceId: 'mac' }); });
    expect(on.has('a')).toBe(staysOn);
    expect([...spoken]).toEqual(['a']);
    act(() => cancelWaitingOpen());
    expect([...on]).toEqual(['a']);
    expect([rowState(undefined, false, false, true), rowState(undefined, false, false, false)]).toEqual([{ selected: true }, { selected: false }]);
    expect(rowState({}, true, false, true)).toEqual({ expanded: true, selected: true });
  });

  it('lights a folded automation group for the run it really opens, and only that run once it is unfolded', () => {
    const run = (id: string, scheduleInfo?: object) => ({ session: { id, deviceLinkDeviceId: 'mac' }, pendingInteractionCount: 0, scheduleInfo });
    const automationGroup = { items: [run('primary'), run('failed', { hasUnreadFailedRun: true })], sessionIds: [] };
    const group = { ...run('primary'), automationGroup };
    const shownFor = (expanded: boolean) => {
      let opens!: { id: string };
      const Probe = () => { ({ opens } = useRow(group, expanded, automationGroup, true, false, () => false, useShownSelection, resolveMobileSessionRowStatus)); return null; };
      act(() => root.render(<Probe key={String(expanded)} />));
      return opens.id;
    };
    expect(shownFor(false)).toBe('failed');
    expect(shownFor(true)).toBe('');
  });

  describe('while the list beside learns about the new task later', () => {
    const PlainList = h.List;
    const chosen = { id: null as string | null, listeners: new Set<() => void>() };
    const choose = (id: string | null) => act(() => { chosen.id = id; for (const listener of [...chosen.listeners]) listener(); });
    const highlighted = () => Platform.OS === 'ios';
    const useChosen = () => useSyncExternalStore(listener => { chosen.listeners.add(listener); return () => { chosen.listeners.delete(listener); }; }, () => chosen.id);
    const TaskRow = ({ id, group }: { id: string; group?: { items: object[]; sessionIds: string[] } }) => {
      const { active, opens } = useRow({ session: { id, deviceLinkDeviceId: 'mac' }, pendingInteractionCount: 0, automationGroup: group }, false, group, highlighted(), false,
        () => { const now = useChosen(); return now === id || !!now && !!group?.sessionIds.includes(now); },
        useShownSelection, resolveMobileSessionRowStatus);
      return <div data-late={group ? 'group' : id} data-active={active ? 'yes' : 'no'}><PendingOpenFill {...opens} becomesCurrent hidden={active} /></div>;
    };
    const runs = { items: [{ id: 'x', hasUnreadFailedRun: true }, { id: 'b' }].map(({ id, ...scheduleInfo }) => ({ session: { id, deviceLinkDeviceId: 'mac' }, pendingInteractionCount: 0, scheduleInfo })), sessionIds: ['x', 'b'] };
    const folds = new Set<(next: boolean) => void>();
    const setFolded = (next: boolean) => { for (const fold of folds) fold(next); };
    const Runs = () => {
      const [fold, setFold] = useState(false);
      useLayoutEffect(() => { folds.add(setFold); return () => { folds.delete(setFold); }; }, []);
      return fold ? <TaskRow id="x" group={runs} /> : <TaskRow id="b" />;
    };
    const on = () => [...host.querySelectorAll(`[data-beside="${topKey()}"] [data-late]`)]
      .filter(row => row.getAttribute('data-active') === 'yes' || row.querySelector('i[data-opacity="1"]'))
      .map(row => row.getAttribute('data-late'));
    function openFromA(id: string) {
      openTask('a'); choose('a');
      expect(on()).toEqual(['a']);
      task(id);
      expect(on()).toEqual([id]);
      settle();
      expect(names()).toEqual(['home', id]);
    }

    beforeEach(() => {
      chosen.id = null;
      h.List = function ListWithLateRows(props: any) {
        const { key } = useContext(NavigationContext as Context<any>);
        return <><PlainList {...props} /><aside data-beside={key}>
          <TaskRow id="a" /><Runs /><TaskRow id="c" />
          <div data-late="topic"><PendingOpenFill kind="task" id="topic" deviceId="mac" /></div>
        </aside></>;
      };
    });
    afterEach(() => { h.List = PlainList; h.collapsed = false; Object.assign(Platform, { OS: 'android', isPad: undefined }); });

    it('keeps the tapped row lit, and only that row, until the list takes over', () => {
      openFromA('b');
      expect(on()).toEqual(['b']);
      advance(motionDuration.exit);
      expect(on()).toEqual(['b']);
      advance(400);
      expect(on()).toEqual(['b']);
      choose('b');
      expect(on()).toEqual(['b']);
      expect(host.querySelector(`[data-beside="${topKey()}"] i`)).toBeNull();
      choose('c');
      expect(on()).toEqual(['c']);
    });

    it('takes the next tap while the list is still behind', () => {
      openFromA('b');
      task('c');
      expect(on()).toEqual(['c']);
      settle(); advance(motionDuration.exit);
      expect(names()).toEqual(['home', 'c']);
      expect(on()).toEqual(['c']);
      choose('b');
      expect(on()).toEqual(['c']);
      choose('c');
      expect(on()).toEqual(['c']);
    });

    it('still fades a row that never becomes the current one, without lighting the old row again', () => {
      openFromA('topic');
      expect(on()).toEqual([]);
      advance(motionDuration.exit);
      expect(host.querySelector(`[data-beside="${topKey()}"] i`)).toBeNull();
      expect(on()).toEqual([]);
      choose('topic');
      expect(on()).toEqual([]);
    });

    it('gives up two seconds after the tap when the list never takes over', () => {
      openFromA('b');
      advance(PENDING_OPEN_FALLBACK_MS - 1);
      expect(on()).toEqual(['b']);
      advance(1);
      expect(on()).toEqual(['a']);
    });

    it('leaves nothing lit after going back or changing accounts before the list caught up', () => {
      openTask('a');
      expect(on()).toEqual(['a']);
      act(() => dispatch({ type: 'POP_TO_TOP' }));
      expect(on()).toEqual([]);
      advance(700);
      task('b'); settle(); advance(motionDuration.exit);
      expect(on()).toEqual(['b']);
      act(() => setMobileAuthOwner('second'));
      expect(on()).toEqual([]);
    });

    it('hands over to the group that was folded over the run it opened, not to the run the group itself would open', () => {
      openFromA('b');
      act(() => setFolded(true));
      expect(on()).toEqual([]);
      choose('b');
      expect(on()).toEqual(['group']);
      act(() => setFolded(false));
      expect(on()).toEqual(['b']);
      expect(host.querySelector(`[data-beside="${topKey()}"] i`)).toBeNull();
    });

    it.each([true, false])('does not take the open page for the tapped one when only the list folds or unfolds (away=%s)', away => {
      h.collapsed = !away;
      openTask('a'); choose('a');
      stalled = [];
      task('b'); settle();
      const sent = stalled.length;
      h.collapsed = away;
      render();
      task('c'); settle();
      expect(stalled).toHaveLength(sent);
      expect(on()).toContain('b');
      expect(on()).not.toContain('c');
      land();
      expect(names()).toEqual(['home', 'b']);
      advance(motionDuration.exit);
      expect(on().includes('b')).toBe(!away);
    });

    it('drops the kept light when the list folds away before it caught up', () => {
      openFromA('b');
      expect(on()).toEqual(['b']);
      h.collapsed = true;
      render();
      expect(host.querySelector(`[data-beside="${topKey()}"] i`)).toBeNull();
      h.collapsed = false;
      render();
      expect(on()).toEqual(['a']);
    });

    it.each(['a folded-away list', 'an iPad'])('fades on arrival as before with %s', kind => {
      if (kind === 'an iPad') Object.assign(Platform, { OS: 'ios', isPad: true });
      else h.collapsed = true;
      render();
      task('b');
      expect(on()).toEqual(['b']);
      settle();
      expect(names()).toEqual(['home', 'b']);
      expect(on()).toEqual([]);
      advance(motionDuration.exit);
      expect(host.querySelector(`[data-beside="${topKey()}"] i`)).toBeNull();
    });
  });
});
