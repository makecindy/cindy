// @vitest-environment jsdom
import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import {
  ResidentHomeList,
  ResidentHomeListProvider,
  useSessionPaneLayout,
  useSessionSidebarToggleControl,
  useSessionSidebarWidthPreference,
} from '@/session/ResidentHomeList';
import { ChatIdentityHeader } from '@/session/ChatIdentityHeader';
import { SessionSidebarToggleButton } from '@/session/SessionSidebarToggleButton';
import {
  parseSessionSidebarPreferences,
  readSessionSidebarPreferences,
  writeSessionSidebarPreferences,
} from '@/session/sessionSidebarPreferences';
import { SIDEBAR_COLLAPSE_THRESHOLD } from '@/session/taskListWidth';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const state = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios',
  segments: ['sessions', '[sessionId]'] as string[],
  geometry: {
    width: 800,
    height: 880,
    insets: { top: 24, right: 0, bottom: 20, left: 0 },
    regularWidth: true,
    regularHeight: true,
    barEdge: 'none' as 'none' | 'left' | 'right',
    regions: [] as WindowGeometry['regions'],
    reservedRegionsSupported: true,
  },
  pan: { handlers: {}, config: {} } as {
    handlers: Record<string, (...args: any[]) => any>;
    config: Record<string, any>;
  },
  storage: new Map<string, string>(),
  getItemGate: null as null | (() => Promise<string | null>),
  setItemCalls: [] as Array<[string, string]>,
  toolbarButtons: [] as Array<Record<string, unknown>>,
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => {
      if (state.getItemGate) return state.getItemGate();
      return state.storage.get(key) ?? null;
    }),
    setItem: vi.fn(async (key: string, value: string) => {
      state.setItemCalls.push([key, value]);
      state.storage.set(key, value);
    }),
  },
}));
vi.mock('expo-constants', () => ({
  default: { executionEnvironment: 'standalone' },
  ExecutionEnvironment: { StoreClient: 'storeClient' },
}));
vi.mock('expo-router', () => ({
  useSegments: () => state.segments,
  Stack: {
    Screen: () => null,
    Toolbar: Object.assign(
      ({ children }: any) => <div data-toolbar>{children}</div>,
      {
        Button: (props: any) => {
          state.toolbarButtons.push(props);
          return <button data-toolbar-icon={props.icon} aria-label={props.accessibilityLabel} onClick={props.onPress} />;
        },
        View: ({ children }: any) => <div>{children}</div>,
      },
    ),
  },
}));
vi.mock('@/platform/gestureHandler', () => ({
  GestureDetector: ({ children }: any) => children,
  Gesture: {
    Pan: () => {
      const pan: typeof state.pan = { handlers: {}, config: {} };
      state.pan = pan;
      const chain: any = new Proxy({}, {
        get: (_target, key: string) => (value: any) => {
          if (key.startsWith('on')) pan.handlers[key] = value;
          else pan.config[key] = value;
          return chain;
        },
      });
      return chain;
    },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/hooks/useLoopingAnimation', () => ({
  AnimationVisibilityProvider: ({ children, visible }: any) => <div data-anim={String(visible)}>{children}</div>,
}));
vi.mock('@/session/remoteSessionStore', () => ({
  RemoteSessionStoreSubscriptionGate: ({ children, enabled }: any) => (
    <div data-subscriptions={String(enabled)}>{children}</div>
  ),
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => state.geometry,
}));
vi.mock('@/theme/wallpaper', () => ({ useWallpaper: () => ({ selected: 'none' }) }));
vi.mock('@/theme/useWallpaperReadingSurface', () => ({ useWallpaperReadingSurface: () => undefined }));
vi.mock('@/session/useLiquidGlassAvailable', () => ({ useLiquidGlassAvailable: () => false }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ mode: 'light', colors: tokens.lightColors }),
    useThemedStyles: (factory: (c: typeof tokens.lightColors) => unknown) => factory(tokens.lightColors),
  };
});
vi.mock('lucide-react-native', () => ({
  ChevronLeft: () => <span data-icon="back" />,
  PanelLeftClose: () => <span data-icon="collapse" />,
  PanelLeftOpen: () => <span data-icon="expand" />,
  Settings2: () => <span data-icon="settings" />,
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    Keyboard: { dismiss: vi.fn() },
    Platform: { get OS() { return state.platform; } },
    StyleSheet: { create: (v: any) => v, hairlineWidth: 1 },
    Pressable: ({ children, onPress, testID, accessibilityLabel, accessibilityState }: any) => (
      <button
        data-testid={testID}
        aria-label={accessibilityLabel}
        aria-expanded={accessibilityState?.expanded}
        onClick={onPress}
      >
        {typeof children === 'function' ? children({ pressed: false }) : children}
      </button>
    ),
    View: React.forwardRef(({ children, onLayout, testID, pointerEvents }: any, ref) => {
      React.useImperativeHandle(ref, () => ({
        measureInWindow: (cb: any) => cb(0, 0, 280, 800),
      }), []);
      React.useEffect(() => { onLayout?.(); }, [onLayout]);
      return <div data-testid={testID} data-pointer={pointerEvents}>{children}</div>;
    }),
  };
});
vi.mock('react-native-reanimated', () => ({
  runOnJS: (fn: unknown) => fn,
  default: {
    View: ({ children, pointerEvents, style }: any) => (
      <div data-host data-pointer={pointerEvents} data-opacity={Object.assign({}, ...[style].flat()).opacity}>
        {children}
      </div>
    ),
  },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => <span>{children}</span>,
}));

const roots: ReturnType<typeof createRoot>[] = [];

function geometry(patch: Partial<WindowGeometry> = {}): WindowGeometry {
  return {
    width: 800,
    height: 880,
    insets: { top: 24, right: 0, bottom: 20, left: 0 },
    regularWidth: true,
    regularHeight: true,
    barEdge: 'none',
    regions: [],
    reservedRegionsSupported: true,
    ...patch,
  };
}

beforeEach(() => {
  state.platform = 'android';
  state.segments = ['sessions', '[sessionId]'];
  state.geometry = geometry();
  state.pan = { handlers: {}, config: {} };
  state.storage.clear();
  state.getItemGate = null;
  state.setItemCalls = [];
  state.toolbarButtons = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  act(() => roots.splice(0).forEach(root => root.unmount()));
});

describe('sessionPaneLayout P0 + P1 rules', () => {
  it.each([
    [660, 260, 400],
    [680, 280, 400],
    [700, 280, 420],
    [780, 280, 500],
    [800, 280, 520],
    [840, 280, 560],
    [900, 280, 620],
  ])('tightens foldable default width at %ddp with 240dp minimum and >=400dp detail pane', (width, expectedSidebar, expectedDetail) => {
    vi.stubEnv('EXPO_OS', 'android');
    const layout = sessionPaneLayout(geometry({ width }));
    expect(layout.persistent).toBe(true);
    expect(layout.canCollapseSidebar).toBe(true);
    expect(layout.sidebarCollapsed).toBe(false);
    expect(layout.sidebarWidth).toBe(expectedSidebar);
    expect(layout.detail.width).toBe(expectedDetail);
    expect(layout.resizeBounds).toEqual({ min: 240, max: Math.min(420, width - 400) });
  });

  it('keeps 400dp default on large tablets (>900dp) while supporting collapse on iOS and Android', () => {
    for (const os of ['android', 'ios'] as const) {
      vi.stubEnv('EXPO_OS', os);
      const expanded = sessionPaneLayout(geometry({ width: 1180, height: 820, insets: { top: 24, right: 16, bottom: 20, left: 16 } }));
      expect(expanded.persistent).toBe(true);
      expect(expanded.canCollapseSidebar).toBe(true);
      expect(expanded.sidebarWidth).toBe(400);
      expect(expanded.detail).toMatchObject({ x: 416, width: 748 });

      const collapsed = sessionPaneLayout(geometry({ width: 1180, height: 820, insets: { top: 24, right: 16, bottom: 20, left: 16 } }), 350, true);
      expect(collapsed.persistent).toBe(true);
      expect(collapsed.sidebarCollapsed).toBe(true);
      expect(collapsed.sidebarWidth).toBe(0);
      expect(collapsed.sidebarGap).toBe(0);
      expect(collapsed.resizeBounds).toBeNull();
      expect(collapsed.detail).toMatchObject({ x: 16, width: 1148 });
    }
  });

  it('allows collapsing splitAtFold (both 0dp crease and separating hinge) to full safe width and restores fold alignment', () => {
    vi.stubEnv('EXPO_OS', 'android');
    for (const hingeWidth of [0, 24]) {
      const folded = geometry({
        width: 820,
        height: 900,
        insets: { top: 24, right: 10, bottom: 20, left: 10 },
        regions: [{ kind: 'division', x: 400, y: 0, width: hingeWidth, height: 900 }],
      });
      const expanded = sessionPaneLayout(folded, null, false);
      expect(expanded.persistent).toBe(true);
      expect(expanded.canCollapseSidebar).toBe(true);
      expect(expanded.sidebarWidth).toBe(390);
      expect(expanded.sidebarGap).toBe(hingeWidth);
      expect(expanded.detail).toMatchObject({ x: 400 + hingeWidth, width: 410 - hingeWidth });

      const collapsed = sessionPaneLayout(folded, null, true);
      expect(collapsed.persistent).toBe(true);
      expect(collapsed.sidebarCollapsed).toBe(true);
      expect(collapsed.sidebarWidth).toBe(0);
      expect(collapsed.sidebarGap).toBe(0);
      expect(collapsed.detail).toMatchObject({ x: 10, width: 800 });
    }
  });

  it('never enables collapse on narrow non-persistent windows', () => {
    vi.stubEnv('EXPO_OS', 'android');
    expect(sessionPaneLayout(geometry({ width: 659 }), null, true)).toMatchObject({
      persistent: false,
      canCollapseSidebar: false,
      sidebarCollapsed: false,
    });
    vi.stubEnv('EXPO_OS', 'ios');
    expect(sessionPaneLayout(geometry({ width: 759 }), null, true)).toMatchObject({
      persistent: false,
      canCollapseSidebar: false,
      sidebarCollapsed: false,
    });
  });
});

describe('dual-pane collapse across task, companion, group chat and divider drag', () => {
  it.each([
    ['task', ['sessions', '[sessionId]'], 'session.sidebarToggle'],
    ['companion', ['sessions', '[sessionId]'], 'companion.sidebarToggle'],
    ['group', ['companions', 'groups', '[groupId]'], 'botGroup.sidebarToggle'],
  ] as const)('toggles sidebar cleanly on %s header while preserving conversation draft and list state', (kind, segments, toggleTestId) => {
    vi.stubEnv('EXPO_OS', 'android');
    state.platform = 'android';
    state.segments = [...segments];
    state.geometry = geometry({ width: 800, height: 880 });

    let conversationMounts = 0;
    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    const widthPrefRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };

    function Scene() {
      const layout = useSessionPaneLayout();
      const toggle = useSessionSidebarToggleControl();
      const pref = useSessionSidebarWidthPreference();
      const [draft, setDraft] = useState('unsent draft');
      layoutRef.current = layout;
      widthPrefRef.current = pref;
      useEffect(() => { conversationMounts += 1; }, []);
      return <>
        <ResidentHomeList focused top={0} left={0} right={0}>
          <div data-testid="home.list">Tasks</div>
        </ResidentHomeList>
        <div data-testid="detail.pane" data-width={layout.detail.width}>
          {kind === 'task' ? (
            toggle ? <SessionSidebarToggleButton collapsed={toggle.collapsed} onPress={toggle.onToggle} testID="session.sidebarToggle" /> : null
          ) : (
            <ChatIdentityHeader
              testIDPrefix={kind === 'companion' ? 'companion' : 'botGroup'}
              sidebarToggle={toggle}
              mark={null}
              title={kind === 'companion' ? 'Asuka' : 'Design Group'}
              subtitle="Online"
              identityLabel={kind}
              onBack={() => {}}
            />
          )}
          <input data-testid="composer.draft" value={draft} onChange={e => setDraft(e.target.value)} />
        </div>
      </>;
    }

    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><Scene /></ResidentHomeListProvider>));

    expect(layoutRef.current?.sidebarWidth).toBe(280);
    expect(layoutRef.current?.detail.width).toBe(520);
    expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
    expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('true');

    act(() => widthPrefRef.current!.setWidth(340));
    expect(layoutRef.current?.sidebarWidth).toBe(340);
    expect(layoutRef.current?.detail.width).toBe(460);

    const toggleButton = host.querySelector(`[data-testid="${toggleTestId}"]`) as HTMLButtonElement;
    expect(toggleButton).not.toBeNull();
    expect(toggleButton.getAttribute('aria-label')).toBe('home.drawer.closeA11y');
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true');

    act(() => toggleButton.click());
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.sidebarWidth).toBe(0);
    expect(layoutRef.current?.detail.width).toBe(800);
    expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
    expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('false');
    expect(toggleButton.getAttribute('aria-label')).toBe('home.drawer.openA11y');
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');
    expect((host.querySelector('[data-testid="composer.draft"]') as HTMLInputElement).value).toBe('unsent draft');
    expect(conversationMounts).toBe(1);

    act(() => toggleButton.click());
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(340);
    expect(layoutRef.current?.detail.width).toBe(460);
    expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
    expect(conversationMounts).toBe(1);
  });

  it('exposes sidebar toggle in iOS vertical system bar rail for ChatIdentityHeader', () => {
    vi.stubEnv('EXPO_OS', 'ios');
    state.platform = 'ios';
    state.segments = ['companions', 'groups', '[groupId]'];
    state.geometry = geometry({ width: 951, height: 669, barEdge: 'right', insets: { top: 0, right: 84, bottom: 0, left: 0 } });

    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    function RailScene() {
      layoutRef.current = useSessionPaneLayout();
      const toggle = useSessionSidebarToggleControl();
      return (
        <ChatIdentityHeader
          testIDPrefix="botGroup"
          sidebarToggle={toggle}
          mark={null}
          title="Group"
          subtitle="3 members"
          identityLabel="Group"
          onBack={() => {}}
        />
      );
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><RailScene /></ResidentHomeListProvider>));

    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(280);
    const sidebarToolbarBtn = host.querySelector('[data-toolbar-icon="sidebar.left"]') as HTMLButtonElement;
    expect(sidebarToolbarBtn).not.toBeNull();
    expect(sidebarToolbarBtn.getAttribute('aria-label')).toBe('home.drawer.closeA11y');

    act(() => sidebarToolbarBtn.click());
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.detail.width).toBe(867);
    expect(sidebarToolbarBtn.getAttribute('aria-label')).toBe('home.drawer.openA11y');
  });

  it('auto-collapses when dragging divider left past threshold and restores pre-drag valid width on expand', () => {
    vi.stubEnv('EXPO_OS', 'android');
    state.platform = 'android';
    state.segments = ['sessions', '[sessionId]'];
    state.geometry = geometry({ width: 800, height: 880 });

    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    const widthPrefRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };

    function DividerScene() {
      layoutRef.current = useSessionPaneLayout();
      widthPrefRef.current = useSessionSidebarWidthPreference();
      toggleRef.current = useSessionSidebarToggleControl();
      return <ResidentHomeList focused top={0} left={0} right={0}><div /></ResidentHomeList>;
    }

    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><DividerScene /></ResidentHomeListProvider>));

    act(() => widthPrefRef.current!.setWidth(350));
    state.setItemCalls = [];
    expect(layoutRef.current?.sidebarWidth).toBe(350);

    act(() => state.pan.handlers.onStart());
    act(() => state.pan.handlers.onUpdate({ translationX: -200 }));
    expect(layoutRef.current?.sidebarWidth).toBe(240);
    expect(state.setItemCalls).toHaveLength(0);

    act(() => state.pan.handlers.onEnd({ translationX: -(350 - (SIDEBAR_COLLAPSE_THRESHOLD - 10)) }));
    act(() => state.pan.handlers.onFinalize({}, true));
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.sidebarWidth).toBe(0);
    expect(layoutRef.current?.detail.width).toBe(800);
    expect(widthPrefRef.current?.width).toBe(350);

    act(() => toggleRef.current!.onToggle());
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(350);
    expect(layoutRef.current?.detail.width).toBe(450);

    act(() => state.pan.handlers.onStart());
    act(() => state.pan.handlers.onUpdate({ translationX: -250 }));
    act(() => state.pan.handlers.onFinalize({}, false));
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(350);
  });

  it('hydrates persisted width and collapse state asynchronously without clobbering earlier user actions', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    expect(parseSessionSidebarPreferences('{"width":312,"collapsed":true}')).toEqual({ width: 312, collapsed: true });
    expect(parseSessionSidebarPreferences('{"width":99,"collapsed":false}')).toEqual({ width: null, collapsed: false });
    expect(parseSessionSidebarPreferences('{bad json')).toBeNull();

    await writeSessionSidebarPreferences({ width: 316, collapsed: true });
    expect(await readSessionSidebarPreferences()).toEqual({ width: 316, collapsed: true });

    let resolveStored!: (raw: string | null) => void;
    const pendingStored = new Promise<string | null>(resolve => { resolveStored = resolve; });
    state.getItemGate = () => pendingStored;

    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    function HydrateScene() {
      layoutRef.current = useSessionPaneLayout();
      return null;
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><HydrateScene /></ResidentHomeListProvider>));

    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(280);

    await act(async () => {
      resolveStored(JSON.stringify({ width: 316, collapsed: true }));
      await pendingStored;
      await Promise.resolve();
    });
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.detail.width).toBe(800);

    let resolveLate!: (raw: string | null) => void;
    const pendingLate = new Promise<string | null>(resolve => { resolveLate = resolve; });
    state.getItemGate = () => pendingLate;
    const widthPrefRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };
    function RaceScene() {
      layoutRef.current = useSessionPaneLayout();
      widthPrefRef.current = useSessionSidebarWidthPreference();
      toggleRef.current = useSessionSidebarToggleControl();
      return null;
    }
    const raceHost = document.createElement('div');
    const raceRoot = createRoot(raceHost);
    roots.push(raceRoot);
    act(() => raceRoot.render(<ResidentHomeListProvider><RaceScene /></ResidentHomeListProvider>));
    act(() => {
      widthPrefRef.current!.setWidth(332);
      toggleRef.current!.onToggle();
    });
    await act(async () => {
      resolveLate(JSON.stringify({ width: 256, collapsed: false }));
      await pendingLate;
      await Promise.resolve();
    });
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(widthPrefRef.current?.width).toBe(332);
  });
});
