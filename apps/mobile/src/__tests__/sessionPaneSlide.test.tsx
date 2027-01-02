// @vitest-environment jsdom
import { act, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { ResidentHomeList, ResidentHomeListProvider, useSessionPaneLayout, useSessionSidebarToggleControl, useSessionSidebarWidthPreference, useSlidingSidebarColumn } from '@/session/ResidentHomeList';
import { MessageHistoryOverlay, RecentMessageHistories, RecentMessageHistoriesProvider } from '@/session/RecentMessageHistories';
import { PaneBody, PaneRightAnchor, SessionPaneMotionProvider, useSessionPaneMotion, useSettledPaneWidth, type SessionPaneMotion } from '@/session/sessionPaneMotion';
import { SessionSidebarToggle } from '@/session/SessionSidebarToggle';
import { recentTaskKey, rememberRecentTask } from '@/session/recentTasks';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const env = vi.hoisted(() => ({
  os: 'android',
  segments: ['sessions', '[sessionId]'] as string[],
  geometry: {} as WindowGeometry,
  reduceMotion: false as boolean | null,
  stored: null as null | { width: number | null; collapsed: boolean },
  storedReady: null as null | Promise<void>,
  writes: [] as Array<{ width?: number | null; collapsed?: boolean }>,
  slides: [] as number[],
  steps: [] as Array<string | { resumed: number; duration: number }>,
  held: false,
  uiQueue: null as null | Array<() => void>,
  order: null as null | string[],
  reactions: new Set<() => void>(),
  frames: [] as Array<() => void>,
  appListeners: new Set<(state: string) => void>(),
  pan: {} as Record<string, (...args: any[]) => any>,
  tap: {} as Record<string, (...args: any[]) => any>,
  tapConfig: {} as Record<string, unknown>,
  slidingTouch: {} as Record<string, (...args: any[]) => any>,
  slidingTouchConfig: {} as Record<string, unknown>,
  tapsInWorklet: true,
  measured: [300, 40, 44, 44],
  native: false,
  paneWidth: 560,
  styles: new Map<string, () => any>(),
  listUpdates: null as boolean | null,
}));

vi.mock('react-native-reanimated', async () => {
  const React = await import('react');
  return {
    default: { View: ({ children, testID, style }: any) => {
      if (testID) env.styles.set(testID, () => Object.assign({}, ...[style].flat(Infinity).map((part: any) => typeof part === 'function' ? part() : part)));
      return <div data-testid={testID}>{children}</div>;
    } },
    cancelAnimation: () => undefined,
    runOnJS: (fn: unknown) => fn,
    runOnUI: (fn: () => void) => () => {
      if (env.uiQueue) return void env.uiQueue.push(fn);
      if (!env.order) return fn();
      queueMicrotask(() => { env.order?.push('slide'); fn(); });
    },
    useAnimatedStyle: (style: () => unknown) => style,
    useSharedValue: (initial: unknown) => React.useRef({ value: initial }).current,
    useAnimatedReaction: (prepare: () => unknown, react: (value: unknown, previous: unknown) => void) => {
      const latest = React.useRef({ prepare, react });
      latest.current = { prepare, react };
      const previous = React.useRef<unknown>(null);
      React.useEffect(() => {
        const run = () => {
          const value = latest.current.prepare();
          latest.current.react(value, previous.current);
          previous.current = value;
        };
        env.reactions.add(run);
        return () => { env.reactions.delete(run); };
      }, []);
    },
    executeOnUIRuntimeSync: (fn: () => void) => () => {
      env.steps.push('held');
      env.held = true;
      fn();
    },
    withTiming: (to: number, { duration }: { duration: number }) => {
      if (env.held) env.steps.push({ resumed: to, duration });
      else env.slides.push(to);
      env.held = false;
      return NaN;
    },
  };
});
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    AppState: { addEventListener: (_: string, listener: (state: string) => void) => {
      env.appListeners.add(listener);
      return { remove: () => { env.appListeners.delete(listener); } };
    } },
    Platform: { get OS() { return env.os; } },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    StyleSheet: { create: (value: unknown) => value, absoluteFill: {}, hairlineWidth: 1 },
    Pressable: ({ testID, onPress }: any) => <button data-testid={testID} onClick={onPress} />,
    View: ({ ref, onLayout, children }: any) => {
      React.useImperativeHandle(ref, () => ({ measureInWindow: (cb: any) => cb(...env.measured) }), []);
      React.useEffect(() => { onLayout?.(); }, [onLayout]);
      return <div>{children}</div>;
    },
  };
});
vi.mock('expo-router', () => ({ useSegments: () => env.segments, useIsFocused: () => true, useGlobalSearchParams: () => ({}) }));
vi.mock('expo-router/react-navigation', async () => {
  const React = await import('react');
  return { useIsFocused: () => true, NavigationContext: React.createContext(null), NavigationRouteContext: React.createContext(null) };
});
vi.mock('expo-image', () => ({ Image: {} }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: 'none', appearance: {} }) }));
vi.mock('@/session/NativeResidentHistory', () => {
  const Host = ({ style, children }: any) => <div data-testid="historyHost" data-width={style.width}>{children}</div>;
  const Slot = () => null;
  return {
    get NativeHistoryHost() { return env.native ? Host : null; },
    get NativeHistorySlot() { return env.native ? Slot : null; },
    needsResidentHistoryUpgrade: false,
  };
});
vi.mock('@/session/androidHistoryPressure', () => ({ observeAndroidHistoryPressure: () => undefined }));
vi.mock('@/session/webviewRuntimeAssets', () => ({ clearWebViewRuntimeCache: () => undefined }));
vi.mock('expo-constants', () => ({ default: { executionEnvironment: 'standalone' }, ExecutionEnvironment: { StoreClient: 'storeClient' } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/platform/gestureHandler', () => ({
  GestureDetector: ({ children }: any) => children,
  NativeControlPressable: ({ onPress }: any) => <button onClick={onPress} />,
  Gesture: Object.fromEntries((['Pan', 'Tap', 'Manual'] as const).map(name => [name, () => {
    const handlers: typeof env.pan = {};
    if (name === 'Pan') env.pan = handlers;
    if (name === 'Manual') env.slidingTouch = handlers;
    const chain: any = new Proxy({}, { get: (_target, key: string) => (value: any) => {
      if (key === 'onBegin') env.tap = handlers;
      if (key.startsWith('on')) handlers[key] = value;
      else if (name === 'Tap') env.tapConfig[key] = value;
      else if (name === 'Manual') env.slidingTouchConfig[key] = value;
      return chain;
    } });
    return chain;
  }])),
}));
vi.mock('@/session/sidebarTap', async () => {
  const { sidebarTap } = await vi.importActual<typeof import('@/session/sidebarTap')>('@/session/sidebarTap');
  return { get sidebarTapsInWorklet() { return env.tapsInWorklet; }, sidebarTap };
});
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => env.reduceMotion }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ AnimationVisibilityProvider: ({ children }: any) => children }));
vi.mock('@/session/remoteSessionStore', () => ({
  RemoteSessionStoreSubscriptionGate: ({ enabled, children }: any) => { env.listUpdates = enabled; return children; },
  remoteSessionStore: { releaseIdleMessageCaches: () => undefined },
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => env.geometry,
  usePaneViewport: () => ({ width: env.paneWidth, height: 880 }),
  PaneViewportProvider: ({ children }: any) => children,
}));
vi.mock('@/session/sessionSidebarPreferences', () => ({
  readSessionSidebarPreferences: async () => { await env.storedReady; return env.stored; },
  writeSessionSidebarPreferences: async (value: { width?: number | null; collapsed?: boolean }) => { env.writes.push(value); },
}));
vi.mock('@/session/SessionSidebarToggleButton', async () => {
  const React = await import('react');
  return {
    SessionSidebarToggleButton: ({ collapsed, onPress }: any) => {
      const [, release] = React.useState(0);
      env.order?.push(collapsed ? 'collapsed page' : 'expanded page');
      return <button data-testid="toggle" data-collapsed={String(collapsed)} onClick={() => { release(count => count + 1); onPress(); }}
        onMouseUp={() => onPress({ nativeEvent: { touches: [] } })} />;
    },
  };
});

const OPEN = 280;
const geometry = (patch: Partial<WindowGeometry> = {}): WindowGeometry => ({
  width: 840, height: 880, insets: { top: 24, right: 0, bottom: 20, left: 0 }, regularWidth: true, regularHeight: true,
  barEdge: 'none', regions: [], reservedRegionsSupported: true, ...patch,
});

let root: ReturnType<typeof createRoot>;
let container: HTMLElement;
let motion: SessionPaneMotion;
let committed: number[];
let reflows: Array<{ text: number; page: number }>;
let setWidth: (width: number) => void;
let column: ReturnType<typeof useSlidingSidebarColumn>;

function Page() {
  const { detail } = useSessionPaneLayout();
  const toggle = useSessionSidebarToggleControl();
  motion = useSessionPaneMotion()!;
  setWidth = useSessionSidebarWidthPreference().setWidth;
  column = useSlidingSidebarColumn();
  const text = useSettledPaneWidth(840, detail.width, true);
  const [measured, setMeasured] = useState(text);
  useLayoutEffect(() => { env.steps.push(`wrapped ${text}`); setMeasured(text); }, [text]);
  useLayoutEffect(() => { env.steps.push(`placed ${measured}`); }, [measured]);
  if (reflows.at(-1)?.text !== text || reflows.at(-1)?.page !== detail.width) reflows.push({ text, page: detail.width });
  if (committed.at(-1) !== detail.x) committed.push(detail.x);
  const button = toggle ? <SessionSidebarToggle toggle={toggle} /> : null;
  return env.segments[1] === '[sessionId]' ? <MessageHistoryOverlay>{button}</MessageHistoryOverlay> : button;
}
const render = async () => {
  await act(async () => root.render(<SessionPaneMotionProvider><RecentMessageHistoriesProvider>
    <ResidentHomeListProvider><Page /></ResidentHomeListProvider>
  </RecentMessageHistoriesProvider></SessionPaneMotionProvider>));
};
const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = (id = 'toggle') => act(async () => find(id)!.click());
const arriveAt = (edge: number) => act(async () => {
  motion.edge.value = edge;
  for (let pass = 0; pass < 2; pass++) env.reactions.forEach(run => run());
});
const nextFrame = () => act(async () => env.frames.splice(0).forEach(run => run()));
const moveTo = async (edge: number) => { await arriveAt(edge); await nextFrame(); };

beforeEach(async () => {
  vi.stubEnv('EXPO_OS', 'android');
  env.frames = [];
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => env.frames.push(run));
  Object.assign(env, { os: 'android', segments: ['sessions', '[sessionId]'], geometry: geometry(), reduceMotion: false, stored: null, storedReady: null, writes: [], slides: [], steps: [], held: false, uiQueue: null, order: null, native: false, tapsInWorklet: true, paneWidth: 560, measured: [300, 40, 44, 44] });
  committed = [];
  reflows = [];
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const echoes = () => ['Echo', 'Follower'].map(name => {
  const { width, transform: [{ translateX }, { translateY }] } = env.styles.get(`session.sidebarToggle${name}`)!();
  return { left: translateX, right: translateX + width, top: translateY };
});
const parked = { left: -44, right: 0, top: -44 };
const touchDown = (x: number, y = 60) => {
  let state = 'undetermined';
  const finish = (to: string) => () => {
    const wasActive = state === 'active';
    if (state !== 'failed' && state !== 'end') state = to;
    if (wasActive) env.slidingTouch.onEnd!({}, to === 'end');
  };
  const manager = {
    begin: () => { state = 'began'; }, activate: () => { if (state === 'began') state = 'active'; }, fail: finish('failed'), end: finish('end'),
  };
  const at = (absoluteX: number, absoluteY: number) => ({ numberOfTouches: 1, allTouches: [{ absoluteX, absoluteY }] });
  env.slidingTouch.onTouchesDown!(at(x, y), manager);
  return {
    caught: state === 'active',
    move: (toX: number, toY = y) => act(async () => { if (state === 'active') env.slidingTouch.onTouchesMove!(at(toX, toY), manager); }),
    lift: () => act(async () => { if (state === 'active') env.slidingTouch.onTouchesUp!({}, manager); }),
  };
};
const catches = (...xs: number[]) => xs.map(x => touchDown(x).caught);
const pressEcho = (x = 322) => touchDown(x).lift();

const drag = async (...edges: number[]) => {
  await act(async () => env.pan.onStart({ translationX: 0 }));
  const from = motion.edge.value;
  for (const edge of edges) await act(async () => env.pan.onUpdate({ translationX: edge - from }));
};
const enterAppState = (state: string) => act(async () => env.appListeners.forEach(listener => listener(state)));
const fingerTap = (at: { absoluteX: number; absoluteY: number; x: number; y: number }) => {
  env.tap.onBegin!(at);
  env.tap.onEnd!(at, true);
};
const drop = () => act(async () => { env.pan.onEnd({}, true); env.pan.onFinalize({}, true); });

describe('dragging the divider', () => {
  it('follows the finger without layouts, covers the sidebar, then carries it below its minimum', async () => {
    await render();
    await drag(260, 200, 330);
    expect(motion.edge.value).toBe(330);
    expect(motion.carry.value).toBe(240);
    expect([committed, env.writes]).toEqual([[OPEN], []]);
    await drag(2000);
    expect(motion.edge.value).toBe(420);
    await drag(350.4);
    await drop();
    await moveTo(350.4);
    expect(committed).toEqual([OPEN, 350]);
    expect(motion.edge.value).toBe(350);
    expect(env.writes).toEqual([{ width: 350, collapsed: false }]);
  });

  it('springs back to the minimum and lays out once it gets there', async () => {
    await render();
    await drag(190);
    await drop();
    expect([env.slides, committed]).toEqual([[240], [OPEN]]);
    await moveTo(240);
    expect(committed).toEqual([OPEN, 240]);
  });

  it('collapses past the threshold and reopens at the width from before the drag', async () => {
    await render();
    await drag(120);
    await drop();
    expect(env.slides).toEqual([0]);
    expect(env.writes).toEqual([{ collapsed: true }]);
    await moveTo(0);
    expect(find('toggle')!.dataset.collapsed).toBe('true');
    await press();
    await moveTo(OPEN);
    expect(committed).toEqual([OPEN, 0, OPEN]);
  });

  it('returns to the resting width when the gesture is interrupted', async () => {
    await render();
    await drag(340);
    await act(async () => { env.pan.onEnd({}, false); env.pan.onFinalize({}, false); });
    await moveTo(OPEN);
    expect([committed, env.writes]).toEqual([[OPEN], []]);
    expect(motion.isSliding()).toBe(false);
  });

  it.each(['inactive', 'background'])('lets go of the divider when the app becomes %s mid-drag', async appState => {
    await render();
    await drag(340);
    await enterAppState(appState);
    expect([motion.isSliding(), motion.edge.value]).toEqual([false, OPEN]);
    await act(async () => env.pan.onUpdate({ translationX: 100 }));
    await drop();
    expect([motion.edge.value, committed, env.writes]).toEqual([OPEN, [OPEN], []]);
  });

  it('can be grabbed again while springing back', async () => {
    await render();
    await drag(200);
    await drop();
    await moveTo(220);
    await drag(300);
    expect(committed).toEqual([OPEN]);
    await drop();
    await moveTo(300);
    expect(committed).toEqual([OPEN, 300]);
  });

  it('keeps the released width when the sidebar is toggled before the slide lands', async () => {
    env.stored = { width: 320, collapsed: false };
    await render();
    await drag(190);
    await drop();
    await moveTo(210);
    await press();
    await press();
    expect(env.slides).toEqual([240, 0, 240]);
    expect(env.writes).toEqual([{ width: 240, collapsed: false }, { collapsed: true }, { collapsed: false }]);
    await moveTo(240);
    expect(committed.at(-1)).toBe(240);
  });

  it('still tracks the finger but skips the slide when motion is reduced', async () => {
    env.reduceMotion = true;
    await render();
    await drag(200);
    expect(motion.edge.value).toBe(200);
    await drop();
    expect([committed, motion.edge.value, env.slides]).toEqual([[OPEN, 240], 240, []]);
  });
});

describe('sliding the task sidebar', () => {
  it.each([[['sessions', 'new']], [['companions', 'groups', '[groupId]']]])('slides and reverses in place on %j too', async segments => {
    env.segments = segments;
    await render();
    await press();
    expect([env.slides, committed]).toEqual([[0], [OPEN]]);
    await moveTo(120);
    await pressEcho();
    expect(env.slides).toEqual([0, OPEN]);
  });

  it('commits one layout, only after the slide arrives, while the preference follows the tap', async () => {
    await render();
    await press();
    expect(env.writes).toEqual([{ collapsed: true }]);
    expect(env.slides).toEqual([0]);
    await moveTo(140);
    expect(committed).toEqual([OPEN]);
    await moveTo(0.5);
    expect(committed).toEqual([OPEN, 0]);
    expect(motion.edge.value).toBe(0);
    expect(find('toggle')!.dataset.collapsed).toBe('true');
    await press();
    expect(find('toggle')!.dataset.collapsed).toBe('false');
  });

  it.each(['mid-slide', 'after the slide'])('keeps sliding while the list waits for the opening body, and lets it update again %s', async moment => {
    const show = (yielding: boolean) => act(async () => root.render(<SessionPaneMotionProvider><RecentMessageHistoriesProvider>
      <ResidentHomeListProvider><Page />
        <ResidentHomeList focused column yielding={yielding} top={0} left={0} right={0}><button data-testid="row" /></ResidentHomeList>
      </ResidentHomeListProvider>
    </RecentMessageHistoriesProvider></SessionPaneMotionProvider>));
    await show(true);
    expect([!!find('row'), env.listUpdates]).toEqual([true, false]);
    await press();
    await moveTo(140);
    if (moment === 'mid-slide') {
      await show(false);
      expect([motion.isSliding(), motion.edge.value, env.listUpdates]).toEqual([true, 140, true]);
    }
    await pressEcho();
    await moveTo(OPEN);
    if (moment === 'after the slide') await show(false);
    expect([env.slides, committed, env.listUpdates]).toEqual([[0, OPEN], [OPEN], true]);
  });

  it('starts moving before the page re-renders for the tap, even when the button re-renders itself', async () => {
    await render();
    await press();
    await moveTo(0);
    env.order = [];
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    try {
      find('toggle')!.click();
      await vi.waitFor(() => expect(find('toggle')!.dataset.collapsed).toBe('false'));
    } finally {
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    }
    expect(env.order.filter(step => step !== 'collapsed page').slice(0, 2)).toEqual(['slide', 'expanded page']);
  });

  it('rewraps the text once, as the slide starts, and leaves the page alone until it arrives', async () => {
    await render();
    await press();
    expect(reflows).toEqual([{ text: 560, page: 560 }, { text: 840, page: 560 }]);
    await moveTo(140);
    expect(reflows).toHaveLength(2);
    await pressEcho();
    expect(reflows.at(-1)).toEqual({ text: 560, page: 560 });
    await moveTo(OPEN);
    expect(find('toggle')!.dataset.collapsed).toBe('false');
    expect(committed).toEqual([OPEN]);
  });

  it('holds the pane still between rewrapping the text and putting it back in place, then arrives on time', async () => {
    await render();
    env.steps = [];
    await press();
    expect(env.steps).toEqual(['held', 'wrapped 840', 'placed 840', { resumed: 0, duration: expect.any(Number) }]);
    const { duration } = env.steps[3] as { duration: number };
    expect(duration).toBeGreaterThan(0);
    expect(duration).toBeLessThanOrEqual(150);
    expect(env.slides).toEqual([0]);
  });

  it('waits for the rewrapped text when the slide reaches a busy UI thread late', async () => {
    await render();
    env.uiQueue = [];
    env.steps = [];
    await press();
    expect(env.steps).toEqual(['held', 'wrapped 840', 'placed 840']);
    const [start, ...rest] = env.uiQueue;
    env.uiQueue = null;
    start!();
    expect([env.slides, env.steps.length]).toEqual([[], 3]);
    rest.forEach(run => run());
    expect(env.steps.at(-1)).toEqual({ resumed: 0, duration: expect.any(Number) });
    await moveTo(0);
    expect(committed).toEqual([OPEN, 0]);
  });

  describe('on iOS, where rewrapping pauses the slide', () => {
    beforeEach(() => {
      env.os = 'ios';
      vi.useFakeTimers({ toFake: ['setTimeout'] });
    });
    const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

    it('slides most of the way before rewrapping the text once', async () => {
      await render();
      await press();
      await wait(80);
      expect([env.slides, reflows]).toEqual([[0], [{ text: 560, page: 560 }]]);
      await wait(20);
      expect(reflows).toEqual([{ text: 560, page: 560 }, { text: 840, page: 560 }]);
      await moveTo(0);
      await wait(500);
      expect([reflows.at(-1), reflows.filter(step => step.text === 840 && step.page === 560)]).toEqual([{ text: 840, page: 840 }, [{ text: 840, page: 560 }]]);
      expect(committed).toEqual([OPEN, 0]);
    });

    const listen = () => {
      const heard: string[] = [];
      motion.onAim(edge => heard.push(`aim ${edge}`));
      motion.onSettle(edge => heard.push(`settle ${edge}`));
      return heard;
    };

    it('drops the first rewrap when the tap is taken back straight away', async () => {
      env.tapsInWorklet = false;
      await render();
      const heard = listen();
      await press();
      await wait(40);
      await arriveAt(166);
      await act(async () => find('session.sidebarToggleFollower')!.querySelector('button')!.click());
      expect(env.slides).toEqual([0, OPEN]);
      await wait(60);
      expect(heard).toEqual([]);
      await wait(40);
      expect([heard, reflows]).toEqual([[`aim ${OPEN}`], [{ text: 560, page: 560 }]]);
      await moveTo(OPEN);
      expect(heard).toEqual([`aim ${OPEN}`, `settle ${OPEN}`]);
    });

    it('rewraps the text before settling when the slide arrives ahead of the timer', async () => {
      await render();
      const heard = listen();
      await press();
      await moveTo(0);
      expect(heard).toEqual(['aim 0', 'settle 0']);
      await wait(500);
      expect([heard, committed]).toEqual([['aim 0', 'settle 0'], [OPEN, 0]]);
    });
  });

  it('keeps right-aligned group messages against the screen edge for the whole slide', async () => {
    env.segments = ['companions', 'groups', '[groupId]'];
    const Group = () => <PaneBody testID="body" active detail={useSessionPaneLayout().detail} windowWidth={840}>
      <PaneRightAnchor testID="own"><p>Mine</p></PaneRightAnchor>
    </PaneBody>;
    const rightEdge = () => {
      const [body, own] = ['body', 'own'].map(id => env.styles.get(id)!());
      return body.transform[0].translateX + own.left + own.transform[0].translateX + body.width;
    };
    const renderGroup = () => act(async () => root.render(<SessionPaneMotionProvider><RecentMessageHistoriesProvider>
      <ResidentHomeListProvider><Page /><Group /></ResidentHomeListProvider>
    </RecentMessageHistoriesProvider></SessionPaneMotionProvider>));
    await renderGroup();
    expect(rightEdge()).toBe(840);
    for (const stops of [[200, 90, 0], [90, 200, OPEN]]) {
      await press();
      for (const edge of stops) {
        await moveTo(edge);
        expect(rightEdge()).toBe(840);
      }
      await renderGroup();
    }
  });

  it('resizes the native history host once and ignores the frames in between', async () => {
    const params = { deviceId: 'pc', deviceName: 'PC', sessionId: 'task' };
    setMobileAuthOwner('one');
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params });
    Object.assign(env, { native: true, measured: [OPEN, 0, 560, 880] });
    const widths: string[] = [];
    const renderHistory = async () => {
      await act(async () => root.render(<SessionPaneMotionProvider><RecentMessageHistoriesProvider><ResidentHomeListProvider>
        <Page /><RecentMessageHistories activeKey={recentTaskKey(params)}><p>History</p></RecentMessageHistories>
      </ResidentHomeListProvider></RecentMessageHistoriesProvider></SessionPaneMotionProvider>));
      const width = find('historyHost')!.dataset.width!;
      if (widths.at(-1) !== width) widths.push(width);
    };
    await renderHistory();
    await press();
    await renderHistory();
    env.measured = [140, 0, 700, 880];
    await moveTo(140);
    await renderHistory();
    Object.assign(env, { paneWidth: 840, measured: [0, 0, 840, 880] });
    await moveTo(0);
    await renderHistory();
    expect(widths).toEqual(['560', '840']);
  });

  it('starts on the UI thread when the finger lifts, before the script hears about the tap', async () => {
    await render();
    await act(async () => {
      env.tap.onBegin!({ absoluteX: 322, absoluteY: 60, x: 22, y: 20 });
      env.order = [];
      env.tap.onEnd!({ absoluteX: 322, absoluteY: 60, x: 22, y: 20 }, true);
      expect([env.slides, env.order]).toEqual([[0], []]);
    });
    env.order = null;
    expect(env.slides).toEqual([0]);
    expect(env.writes).toEqual([{ collapsed: true }]);
    await moveTo(0);
    expect(committed).toEqual([OPEN, 0]);
    await act(async () => fingerTap({ absoluteX: 22, absoluteY: 60, x: 22, y: 20 }));
    expect(env.slides).toEqual([0, OPEN]);
    await moveTo(OPEN);
    expect(committed).toEqual([OPEN, 0, OPEN]);
  });

  const reportTouch = () => find('toggle')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

  it.each(['before', 'after'])('toggles once when the pressable also reports the touch %s the tap ends', async order => {
    await render();
    for (const [edge, collapsed] of [[0, true], [OPEN, false]] as const) {
      const at = { absoluteX: 322, absoluteY: 60, x: 22, y: 20 };
      await act(async () => {
        env.tap.onBegin!(at);
        if (order === 'before') reportTouch();
        env.tap.onEnd!(at, true);
        if (order === 'after') reportTouch();
      });
      expect(env.slides.at(-1)).toBe(edge);
      expect(env.writes.at(-1)).toEqual({ collapsed });
      await moveTo(edge);
    }
    expect(env.slides).toEqual([0, OPEN]);
  });

  it('toggles twice for two quick touches the script hears about late', async () => {
    env.reduceMotion = true;
    await render();
    const at = { absoluteX: 322, absoluteY: 60, x: 22, y: 20 };
    await act(async () => { fingerTap(at); fingerTap(at); reportTouch(); reportTouch(); });
    expect(env.writes).toEqual([{ collapsed: true }, { collapsed: false }]);
    expect(find('toggle')!.dataset.collapsed).toBe('false');
  });

  it.each([
    ['a few dp off the button', { absoluteX: 352, absoluteY: 60, x: 52, y: 20 }, true, [0]],
    ['on a button that slid from under the finger', { absoluteX: 320, absoluteY: 60, x: 160, y: 20 }, true, [0]],
    ['far to the right', { absoluteX: 372, absoluteY: 60, x: 72, y: 20 }, true, []],
    ['far below', { absoluteX: 322, absoluteY: 120, x: 22, y: 80 }, true, []],
    ['by the system', { absoluteX: 322, absoluteY: 60, x: 22, y: 20 }, false, []],
  ])('judges a finger released %s by where the button was pressed', async (_name, release, successful, slides) => {
    await render();
    await act(async () => {
      env.tap.onBegin!({ absoluteX: 342, absoluteY: 60, x: 42, y: 20 });
      env.tap.onEnd!(release, successful);
    });
    expect(env.slides).toEqual(slides);
    expect(env.writes).toEqual(slides.map(() => ({ collapsed: true })));
  });

  it('keeps the tap alive while the finger wanders off the button', async () => {
    await render();
    expect(env.tapConfig.shouldCancelWhenOutside).toBe(false);
  });

  it('leaves the panes to the script when the tap must not slide', async () => {
    env.reduceMotion = true;
    await render();
    await act(async () => fingerTap({ absoluteX: 322, absoluteY: 60, x: 22, y: 20 }));
    expect([env.slides, committed]).toEqual([[], [OPEN, 0]]);
  });

  it('honours two taps that land before the page re-renders', async () => {
    await render();
    await act(async () => { find('toggle')!.click(); find('toggle')!.click(); });
    expect(env.slides).toEqual([0, OPEN]);
    expect(find('toggle')!.dataset.collapsed).toBe('false');
    expect(env.writes.at(-1)).toEqual({ collapsed: false });
  });

  it.each([
    ['toggle', async () => { await press(); await moveTo(0); }, 840],
    ['divider release', async () => { await drag(350.4); await drop(); await moveTo(350.4); }, 490],
  ] as const)('rewraps the text before the page catches up after a %s', async (_name, act, width) => {
    await render();
    await act();
    expect(reflows).toEqual([{ text: 560, page: 560 }, { text: width, page: 560 }, { text: width, page: width }]);
  });

  it('lets the page catch up only after the last animated frame is on screen', async () => {
    await render();
    await press();
    await arriveAt(0.5);
    expect(motion.edge.value).toBe(0);
    expect(reflows.at(-1)).toEqual({ text: 840, page: 560 });
    await nextFrame();
    expect(reflows.at(-1)).toEqual({ text: 840, page: 840 });
  });

  it('keeps sliding when an earlier layout commits underneath', async () => {
    await render();
    await press();
    await moveTo(140);
    await act(async () => setWidth(300));
    expect(motion.isSliding()).toBe(true);
    expect(env.steps.at(-1)).toMatchObject({ resumed: 0 });
    await moveTo(0);
    expect(motion.isSliding()).toBe(false);
  });

  it('reverses from the original button position without committing the abandoned layout', async () => {
    await render();
    await press();
    await moveTo(120);
    await pressEcho();
    expect(env.slides).toEqual([0, OPEN]);
    expect(find('toggle')!.dataset.collapsed).toBe('false');
    await moveTo(OPEN);
    expect(committed).toEqual([OPEN]);
    expect(env.writes.at(-1)).toEqual({ collapsed: false });
    expect(catches(322, 122, 42)).toEqual([false, false, false]);
  });

  it('catches a finger where the button was and where it is now, and nothing else', async () => {
    await render();
    expect(catches(322)).toEqual([false]);
    await act(async () => fingerTap({ absoluteX: 322, absoluteY: 60, x: 22, y: 20 }));
    for (const edge of [240, 180, 170, 168, 166]) await arriveAt(edge);
    expect(catches(301, 343, 187, 229)).toEqual([true, true, true, true]);
    expect(catches(184, 236, 298, 346)).toEqual([false, false, false, false]);
    expect([touchDown(322, 38).caught, touchDown(322, 86).caught]).toEqual([false, false]);
    await moveTo(0);
    expect(catches(322, 42)).toEqual([false, false]);
    await act(async () => fingerTap({ absoluteX: 42, absoluteY: 60, x: 22, y: 20 }));
    for (const edge of [80, 160, 162, 164, 166]) await arriveAt(edge);
    expect(catches(21, 63, 187, 229, 100, 300)).toEqual([true, true, true, true, false, false]);
  });

  it.each([
    ['closing', false, 300, [220, 149, 80]],
    ['opening', true, 20, [60, 131, 200]],
  ] as const)('turns back when the screen still shows the button a frame behind while %s', async (_name, collapsed, x, [first, shown, now]) => {
    env.stored = { width: null, collapsed };
    env.measured = [x, 40, 44, 44];
    await render();
    await press();
    for (const edge of [first, shown, now]) await arriveAt(edge);
    const middle = 20 + shown + 22;
    expect(catches(middle)).toEqual([true]);
    await pressEcho(middle);
    expect(env.slides).toEqual(collapsed ? [OPEN, 0] : [0, OPEN]);
    expect(env.writes).toEqual([{ collapsed: !collapsed }, { collapsed }]);
  });

  it.each([['before', arriveAt], ['after', moveTo]] as const)('turns back when a finger that landed mid-slide lifts %s the page catches up', async (_name, arrive) => {
    await render();
    await act(async () => fingerTap({ absoluteX: 322, absoluteY: 60, x: 22, y: 20 }));
    await arriveAt(166);
    const finger = touchDown(208);
    await arrive(0);
    await finger.lift();
    expect(env.slides).toEqual([0, OPEN]);
    expect(env.writes).toEqual([{ collapsed: true }, { collapsed: false }]);
    await arriveAt(166);
    expect(catches(42, 208)).toEqual([true, true]);
  });

  it('lets go of places the button only passed between frames', async () => {
    await render();
    await press();
    for (const edge of [250, 180, 80, 5]) await arriveAt(edge);
    expect(catches(302, 222, 122, 47)).toEqual([true, true, true, true]);
    expect(catches(172, 72)).toEqual([false, false]);
    await arriveAt(1);
    expect(catches(222, 122)).toEqual([false, true]);
  });

  it('ignores a finger that slides away and back, is joined by another or is taken by the system', async () => {
    await render();
    await press();
    const finger = touchDown(322);
    await finger.move(372);
    await finger.move(322);
    await finger.lift();
    const manager = { fail: vi.fn() };
    env.slidingTouch.onTouchesDown!({ numberOfTouches: 2, allTouches: [{ absoluteX: 322, absoluteY: 60 }, { absoluteX: 10, absoluteY: 300 }] }, manager);
    expect(manager.fail).toHaveBeenCalledOnce();
    await act(async () => env.slidingTouch.onEnd!({}, false));
    expect(env.slides).toEqual([0]);
  });

  it('stays out of pages and windows without a sidebar', async () => {
    await render();
    expect(env.slidingTouchConfig.enabled).toBe(true);
    env.segments = ['index'];
    await render();
    expect(env.slidingTouchConfig.enabled).toBe(false);
    Object.assign(env, { segments: ['sessions', '[sessionId]'], geometry: geometry({ width: 400, regularWidth: false }) });
    await render();
    expect(env.slidingTouchConfig.enabled).toBe(false);
  });

  describe('where taps only reach the script', () => {
    beforeEach(() => { env.tapsInWorklet = false; });
    const pressFollower = () => act(async () => find('session.sidebarToggleFollower')!.querySelector('button')!.click());

    it.each([['open', false, 300], ['collapsed', true, 20]])('keeps a button at the start and another on the move while %s', async (_name, collapsed, x) => {
      env.stored = { width: null, collapsed };
      env.measured = [x, 40, 44, 44];
      await render();
      expect(echoes()).toEqual([parked, parked]);
      await press();
      await arriveAt(166);
      expect(echoes()).toEqual([{ left: x, right: x + 44, top: 40 }, { left: 186, right: 230, top: 40 }]);
      await pressFollower();
      expect(env.slides).toEqual(collapsed ? [OPEN, 0] : [0, OPEN]);
      await moveTo(collapsed ? 0 : OPEN);
      expect(echoes()).toEqual([parked, parked]);
    });

    it.each([['before', arriveAt], ['after', moveTo]] as const)('starts over from where it landed when pressed %s the page catches up', async (_name, arrive) => {
      await render();
      await press();
      await arrive(0);
      await pressFollower();
      await arriveAt(166);
      expect(echoes()).toEqual([{ left: 20, right: 64, top: 40 }, { left: 186, right: 230, top: 40 }]);
    });
  });

  it('drops the settled text width once the page has caught up', async () => {
    await render();
    await press();
    await moveTo(0);
    env.reduceMotion = true;
    await render();
    await press();
    expect(reflows.at(-1)).toEqual({ text: 560, page: 560 });
  });

  it('switches directly when motion is reduced or not yet known', async () => {
    for (const reduceMotion of [true, null]) {
      env.reduceMotion = reduceMotion;
      await render();
      const before = committed.at(-1);
      await press();
      expect(committed.at(-1)).not.toBe(before);
      expect(motion.edge.value).toBe(committed.at(-1));
    }
    expect(env.slides).toEqual([]);
  });

  describe('while the stored preferences are still loading', () => {
    let load: () => void;
    beforeEach(() => { env.storedReady = new Promise(resolve => { load = resolve; }); });
    const loadStored = () => act(async () => load());

    it('keeps the sidebar open when it was just resized', async () => {
      env.stored = { width: 320, collapsed: true };
      await render();
      await drag(190);
      await drop();
      await loadStored();
      await moveTo(240);
      expect([committed.at(-1), motion.edge.value]).toEqual([240, 240]);
      expect(column).toMatchObject({ open: true, live: true, dismissed: false });
    });

    it('lands on the stored width when it arrives mid-slide', async () => {
      env.stored = { width: 320, collapsed: false };
      await render();
      await press();
      await press();
      await moveTo(150);
      await loadStored();
      expect(motion.edge.value).toBe(150);
      await moveTo(OPEN);
      expect([committed.at(-1), motion.edge.value]).toEqual([320, 320]);
    });
  });

  it('shows a stored collapsed sidebar without sliding', async () => {
    env.stored = { width: 320, collapsed: true };
    await render();
    expect(committed.at(-1)).toBe(0);
    expect(motion.edge.value).toBe(0);
    expect(env.slides).toEqual([]);
  });

  it('finishes in place when the window changes or the app leaves the foreground', async () => {
    await render();
    await press();
    await moveTo(150);
    const settled: number[] = [];
    const unsubscribe = motion.onSettle(edge => settled.push(edge));
    env.geometry = geometry({ width: 900 });
    await render();
    unsubscribe();
    expect(settled).toEqual([0]);
    expect(motion.isSliding()).toBe(false);
    expect([committed.at(-1), motion.edge.value]).toEqual([0, 0]);
    await press();
    await moveTo(90);
    await enterAppState('background');
    expect(motion.isSliding()).toBe(false);
    expect([committed.at(-1), motion.edge.value]).toEqual([OPEN, OPEN]);
  });

  it('slides both panes across the hinge when split at the fold', async () => {
    env.geometry = geometry({ regions: [{ kind: 'division', x: 420, y: 0, width: 20, height: 880 }] });
    await render();
    expect([committed, motion.edge.value]).toEqual([[440], 440]);
    await press();
    expect([env.slides, committed]).toEqual([[0], [440]]);
    await moveTo(0);
    expect(committed).toEqual([440, 0]);
    expect(column).toMatchObject({ open: false, live: false, dismissed: true });
    await press();
    await moveTo(440);
    expect([env.slides, committed]).toEqual([[0, 440], [440, 0, 440]]);
  });
});
