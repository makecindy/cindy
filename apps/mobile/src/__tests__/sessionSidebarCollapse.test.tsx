// @vitest-environment jsdom
import { act, useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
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
  setItemGate: null as null | (() => Promise<void>),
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
      if (state.setItemGate) await state.setItemGate();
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

beforeEach(async () => {
  state.getItemGate = null;
  state.setItemGate = null;
  await writeSessionSidebarPreferences({ width: null, collapsed: false });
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

  it('keeps fold alignment when expanded and takes the full safe area when collapsed under splitAtFold for both 0dp crease and physical hinge', () => {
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
      expect(expanded.sidebarCollapsed).toBe(false);
      expect(expanded.sidebarWidth).toBe(390);
      expect(expanded.sidebarGap).toBe(hingeWidth);
      expect(expanded.resizeBounds).toBeNull();
      expect(expanded.detail).toMatchObject({ x: 400 + hingeWidth, y: 24, width: 410 - hingeWidth, height: 856 });

      const collapsed = sessionPaneLayout(folded, 320, true);
      expect(collapsed.persistent).toBe(true);
      expect(collapsed.canCollapseSidebar).toBe(true);
      expect(collapsed.sidebarCollapsed).toBe(true);
      expect(collapsed.sidebarWidth).toBe(0);
      expect(collapsed.sidebarGap).toBe(0);
      expect(collapsed.resizeBounds).toBeNull();
      expect(collapsed.detail).toEqual({ x: 10, y: 24, width: 800, height: 856 });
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

  it('auto-collapses when dragging divider left past threshold and restores pre-drag valid width on expand', async () => {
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
    await vi.waitFor(() => {
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 350, collapsed: false }));
    });
    state.setItemCalls = [];
    expect(layoutRef.current?.sidebarWidth).toBe(350);

    act(() => state.pan.handlers.onStart());
    act(() => state.pan.handlers.onUpdate({ translationX: -200 }));
    expect(layoutRef.current?.sidebarWidth).toBe(240);
    expect(state.setItemCalls).toHaveLength(0);

    act(() => state.pan.handlers.onEnd({ translationX: -(350 - (SIDEBAR_COLLAPSE_THRESHOLD - 10)) }, true));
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

  it('preserves collapsed preference and saved width across flat and splitAtFold switches without losing draft or scroll position', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    state.platform = 'android';
    state.segments = ['sessions', '[sessionId]'];
    const flatGeometry = geometry({ width: 800, height: 880 });
    const foldGeometry = (hingeWidth: number) => geometry({
      width: 820,
      height: 900,
      insets: { top: 24, right: 10, bottom: 20, left: 10 },
      regions: [{ kind: 'division', x: 400, y: 0, width: hingeWidth, height: 900 }],
    });
    state.geometry = flatGeometry;

    let conversationMounts = 0;
    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    const widthPrefRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };

    function FoldTransitionScene() {
      const layout = useSessionPaneLayout();
      const toggle = useSessionSidebarToggleControl();
      const pref = useSessionSidebarWidthPreference();
      const [draft, setDraft] = useState('draft across fold');
      layoutRef.current = layout;
      widthPrefRef.current = pref;
      useEffect(() => { conversationMounts += 1; }, []);
      return <>
        <ResidentHomeList focused top={0} left={0} right={0}>
          <div data-testid="home.list">Tasks</div>
        </ResidentHomeList>
        <div data-testid="detail.pane" data-width={layout.detail.width}>
          {toggle ? <SessionSidebarToggleButton collapsed={toggle.collapsed} onPress={toggle.onToggle} testID="session.sidebarToggle" /> : null}
          <ChatIdentityHeader
            testIDPrefix="companion"
            sidebarToggle={toggle}
            mark={null}
            title="Asuka"
            subtitle="Online"
            identityLabel="Asuka"
            onBack={() => {}}
          />
          <div data-testid="message.scroller" />
          <input data-testid="composer.draft" value={draft} onChange={e => setDraft(e.target.value)} />
        </div>
      </>;
    }

    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    const rerender = () => act(() => root.render(<ResidentHomeListProvider><FoldTransitionScene /></ResidentHomeListProvider>));
    rerender();

    const scroller = host.querySelector('[data-testid="message.scroller"]') as HTMLDivElement;
    scroller.scrollTop = 180;

    act(() => widthPrefRef.current!.setWidth(340));
    act(() => (host.querySelector('[data-testid="session.sidebarToggle"]') as HTMLButtonElement).click());
    await vi.waitFor(() => {
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 340, collapsed: true }));
    });
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.detail.width).toBe(800);
    expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
    const persistedCollapsed = state.storage.get('cindy.mobile.session-sidebar.v1');
    state.setItemCalls = [];

    for (const hingeWidth of [0, 24]) {
      state.geometry = foldGeometry(hingeWidth);
      rerender();

      expect(layoutRef.current?.persistent).toBe(true);
      expect(layoutRef.current?.canCollapseSidebar).toBe(true);
      expect(layoutRef.current?.sidebarCollapsed).toBe(true);
      expect(layoutRef.current?.sidebarWidth).toBe(0);
      expect(layoutRef.current?.sidebarGap).toBe(0);
      expect(layoutRef.current?.resizeBounds).toBeNull();
      expect(layoutRef.current?.detail).toEqual({ x: 10, y: 24, width: 800, height: 856 });
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
      expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('false');
      const foldToggle = host.querySelector('[data-testid="session.sidebarToggle"]') as HTMLButtonElement;
      const companionToggle = host.querySelector('[data-testid="companion.sidebarToggle"]') as HTMLButtonElement;
      expect(foldToggle).not.toBeNull();
      expect(companionToggle).not.toBeNull();
      expect(foldToggle.getAttribute('aria-label')).toBe('home.drawer.openA11y');
      expect(foldToggle.getAttribute('aria-expanded')).toBe('false');
      expect(host.querySelector('[data-testid="session.paneDivider"]')).toBeNull();
      expect(state.pan.config.enabled).toBe(false);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.setItemCalls).toHaveLength(0);
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(persistedCollapsed);
      expect(widthPrefRef.current?.width).toBe(340);
      expect(conversationMounts).toBe(1);
      expect((host.querySelector('[data-testid="composer.draft"]') as HTMLInputElement).value).toBe('draft across fold');
      expect(scroller.scrollTop).toBe(180);

      act(() => foldToggle.click());
      await vi.waitFor(() => {
        expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 340, collapsed: false }));
      });
      expect(layoutRef.current?.canCollapseSidebar).toBe(true);
      expect(layoutRef.current?.sidebarCollapsed).toBe(false);
      expect(layoutRef.current?.sidebarWidth).toBe(390);
      expect(layoutRef.current?.sidebarGap).toBe(hingeWidth);
      expect(layoutRef.current?.resizeBounds).toBeNull();
      expect(layoutRef.current?.detail).toEqual({ x: 400 + hingeWidth, y: 24, width: 410 - hingeWidth, height: 856 });
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
      expect(host.querySelector('[data-subscriptions]')?.getAttribute('data-subscriptions')).toBe('true');
      expect(foldToggle.getAttribute('aria-label')).toBe('home.drawer.closeA11y');
      expect(foldToggle.getAttribute('aria-expanded')).toBe('true');
      expect(widthPrefRef.current?.width).toBe(340);
      expect(conversationMounts).toBe(1);
      expect((host.querySelector('[data-testid="composer.draft"]') as HTMLInputElement).value).toBe('draft across fold');
      expect(scroller.scrollTop).toBe(180);

      act(() => companionToggle.click());
      await vi.waitFor(() => {
        expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 340, collapsed: true }));
      });
      expect(layoutRef.current?.sidebarCollapsed).toBe(true);
      expect(layoutRef.current?.sidebarWidth).toBe(0);
      expect(layoutRef.current?.sidebarGap).toBe(0);
      expect(layoutRef.current?.detail).toEqual({ x: 10, y: 24, width: 800, height: 856 });
      expect(foldToggle.getAttribute('aria-label')).toBe('home.drawer.openA11y');
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
      expect(widthPrefRef.current?.width).toBe(340);
      state.setItemCalls = [];

      state.geometry = flatGeometry;
      rerender();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(layoutRef.current?.canCollapseSidebar).toBe(true);
      expect(layoutRef.current?.sidebarCollapsed).toBe(true);
      expect(layoutRef.current?.sidebarWidth).toBe(0);
      expect(layoutRef.current?.sidebarGap).toBe(0);
      expect(layoutRef.current?.detail.width).toBe(800);
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
      expect(host.querySelector('[data-testid="session.sidebarToggle"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="companion.sidebarToggle"]')).not.toBeNull();
      expect(state.setItemCalls).toHaveLength(0);
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(persistedCollapsed);
      expect(conversationMounts).toBe(1);
      expect((host.querySelector('[data-testid="composer.draft"]') as HTMLInputElement).value).toBe('draft across fold');
      expect(scroller.scrollTop).toBe(180);
    }

    act(() => (host.querySelector('[data-testid="session.sidebarToggle"]') as HTMLButtonElement).click());
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(340);
    expect(layoutRef.current?.detail.width).toBe(460);
    expect(conversationMounts).toBe(1);
    expect((host.querySelector('[data-testid="composer.draft"]') as HTMLInputElement).value).toBe('draft across fold');
    expect(scroller.scrollTop).toBe(180);
  });

  it('exposes and operates sidebar toggle across task, companion, group chat, new session, and iOS vertical rail under splitAtFold', () => {
    const fold = geometry({
      width: 951,
      height: 669,
      barEdge: 'right',
      insets: { top: 0, right: 84, bottom: 0, left: 0 },
      regions: [{ kind: 'division', x: 430, y: 0, width: 20, height: 669 }],
    });

    for (const [os, segments, kind] of [
      ['android', ['sessions', '[sessionId]'], 'task'],
      ['android', ['sessions', '[sessionId]'], 'companion'],
      ['android', ['companions', 'groups', '[groupId]'], 'group'],
      ['android', ['sessions', 'new'], 'new'],
      ['ios', ['companions', 'groups', '[groupId]'], 'group'],
    ] as const) {
      vi.stubEnv('EXPO_OS', os);
      state.platform = os;
      state.segments = [...segments];
      state.geometry = fold;
      state.toolbarButtons = [];

      const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
      function CheckScene() {
        const layout = useSessionPaneLayout();
        const toggle = useSessionSidebarToggleControl();
        layoutRef.current = layout;
        return <>
          <ResidentHomeList focused top={0} left={0} right={0}>
            <div data-testid="home.list">Tasks</div>
          </ResidentHomeList>
          {kind === 'task' && toggle ? (
            <SessionSidebarToggleButton collapsed={toggle.collapsed} onPress={toggle.onToggle} testID="session.sidebarToggle" />
          ) : null}
          {kind === 'new' && toggle ? (
            <SessionSidebarToggleButton collapsed={toggle.collapsed} onPress={toggle.onToggle} testID="newSession.sidebarToggle" />
          ) : null}
          {kind === 'companion' || kind === 'group' ? (
            <ChatIdentityHeader
              testIDPrefix={kind === 'companion' ? 'companion' : 'botGroup'}
              sidebarToggle={toggle}
              mark={null}
              title={kind === 'companion' ? 'Asuka' : 'Group'}
              subtitle="3 members"
              identityLabel={kind}
              onBack={() => {}}
            />
          ) : null}
        </>;
      }

      const host = document.createElement('div');
      const root = createRoot(host);
      roots.push(root);
      act(() => root.render(<ResidentHomeListProvider><CheckScene /></ResidentHomeListProvider>));

      expect(layoutRef.current?.persistent).toBe(true);
      expect(layoutRef.current?.canCollapseSidebar).toBe(true);
      expect(layoutRef.current?.sidebarCollapsed).toBe(false);
      expect(layoutRef.current?.sidebarWidth).toBe(430);
      expect(layoutRef.current?.sidebarGap).toBe(20);
      expect(layoutRef.current?.resizeBounds).toBeNull();
      expect(layoutRef.current?.detail).toEqual({ x: 450, y: 0, width: 417, height: 669 });
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');

      const control = (os === 'ios'
        ? host.querySelector('[data-toolbar-icon="sidebar.left"]')
        : host.querySelector(kind === 'task'
          ? '[data-testid="session.sidebarToggle"]'
          : kind === 'new'
            ? '[data-testid="newSession.sidebarToggle"]'
            : `[data-testid="${kind === 'companion' ? 'companion' : 'botGroup'}.sidebarToggle"]`)) as HTMLButtonElement;
      expect(control).not.toBeNull();
      expect(control.getAttribute('aria-label')).toBe('home.drawer.closeA11y');
      if (os !== 'ios') expect(control.getAttribute('aria-expanded')).toBe('true');

      act(() => control.click());
      expect(layoutRef.current?.sidebarCollapsed).toBe(true);
      expect(layoutRef.current?.sidebarWidth).toBe(0);
      expect(layoutRef.current?.sidebarGap).toBe(0);
      expect(layoutRef.current?.resizeBounds).toBeNull();
      expect(layoutRef.current?.detail).toEqual({ x: 0, y: 0, width: 867, height: 669 });
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('none');
      expect(control.getAttribute('aria-label')).toBe('home.drawer.openA11y');
      if (os !== 'ios') expect(control.getAttribute('aria-expanded')).toBe('false');

      act(() => control.click());
      expect(layoutRef.current?.sidebarCollapsed).toBe(false);
      expect(layoutRef.current?.sidebarWidth).toBe(430);
      expect(layoutRef.current?.sidebarGap).toBe(20);
      expect(layoutRef.current?.detail).toEqual({ x: 450, y: 0, width: 417, height: 669 });
      expect(host.querySelector('[data-host]')?.getAttribute('data-pointer')).toBe('box-none');
      expect(control.getAttribute('aria-label')).toBe('home.drawer.closeA11y');
      if (os !== 'ios') expect(control.getAttribute('aria-expanded')).toBe('true');
    }
  });

  it('aborts an in-progress divider drag cleanly when entering splitAtFold mid-drag while keeping the header toggle usable', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    state.platform = 'android';
    state.segments = ['sessions', '[sessionId]'];
    const flatGeometry = geometry({ width: 800, height: 880 });
    const halfFoldGeometry = geometry({
      width: 820,
      height: 900,
      insets: { top: 24, right: 10, bottom: 20, left: 10 },
      regions: [{ kind: 'division', x: 400, y: 0, width: 0, height: 900 }],
    });
    state.geometry = flatGeometry;

    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    const widthPrefRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };

    function MidDragScene() {
      layoutRef.current = useSessionPaneLayout();
      widthPrefRef.current = useSessionSidebarWidthPreference();
      toggleRef.current = useSessionSidebarToggleControl();
      return <>
        <ResidentHomeList focused top={0} left={0} right={0}><div /></ResidentHomeList>
        {toggleRef.current ? (
          <SessionSidebarToggleButton collapsed={toggleRef.current.collapsed} onPress={toggleRef.current.onToggle} testID="session.sidebarToggle" />
        ) : null}
      </>;
    }

    const host = document.createElement('div');
    const root = createRoot(host);
    roots.push(root);
    const rerender = () => act(() => root.render(<ResidentHomeListProvider><MidDragScene /></ResidentHomeListProvider>));
    rerender();

    act(() => widthPrefRef.current!.setWidth(350));
    await vi.waitFor(() => {
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 350, collapsed: false }));
    });
    state.setItemCalls = [];
    expect(layoutRef.current?.sidebarWidth).toBe(350);

    const activeHandlers = state.pan.handlers;
    act(() => activeHandlers.onStart());
    act(() => activeHandlers.onUpdate({ translationX: -200 }));
    expect(layoutRef.current?.sidebarWidth).toBe(240);

    state.geometry = halfFoldGeometry;
    rerender();

    expect(layoutRef.current?.canCollapseSidebar).toBe(true);
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(390);
    expect(layoutRef.current?.sidebarGap).toBe(0);
    expect(layoutRef.current?.resizeBounds).toBeNull();
    expect(layoutRef.current?.detail).toEqual({ x: 400, y: 24, width: 410, height: 856 });
    expect(widthPrefRef.current?.width).toBe(350);
    expect(state.pan.config.enabled).toBe(false);
    expect(state.setItemCalls).toHaveLength(0);

    act(() => activeHandlers.onEnd({ translationX: -(350 - (SIDEBAR_COLLAPSE_THRESHOLD - 10)) }, true));
    act(() => activeHandlers.onFinalize({}, true));
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(widthPrefRef.current?.width).toBe(350);
    expect(state.setItemCalls).toHaveLength(0);

    act(() => state.pan.handlers.onStart());
    act(() => state.pan.handlers.onEnd({ translationX: -300 }, true));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(state.setItemCalls).toHaveLength(0);

    const foldToggle = host.querySelector('[data-testid="session.sidebarToggle"]') as HTMLButtonElement;
    expect(foldToggle).not.toBeNull();
    expect(foldToggle.getAttribute('aria-label')).toBe('home.drawer.closeA11y');
    act(() => foldToggle.click());
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.sidebarWidth).toBe(0);
    expect(layoutRef.current?.sidebarGap).toBe(0);
    expect(layoutRef.current?.detail).toEqual({ x: 10, y: 24, width: 800, height: 856 });
    expect(widthPrefRef.current?.width).toBe(350);
    expect(foldToggle.getAttribute('aria-label')).toBe('home.drawer.openA11y');
    await vi.waitFor(() => {
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 350, collapsed: true }));
    });

    act(() => foldToggle.click());
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(390);
    expect(layoutRef.current?.sidebarGap).toBe(0);
    expect(layoutRef.current?.detail).toEqual({ x: 400, y: 24, width: 410, height: 856 });
    expect(widthPrefRef.current?.width).toBe(350);
    await vi.waitFor(() => {
      expect(state.storage.get('cindy.mobile.session-sidebar.v1')).toBe(JSON.stringify({ width: 350, collapsed: false }));
    });
    state.setItemCalls = [];

    state.geometry = flatGeometry;
    rerender();

    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    expect(layoutRef.current?.sidebarWidth).toBe(350);
    expect(layoutRef.current?.detail.width).toBe(450);
    expect(state.pan.config.enabled).toBe(true);
    expect(state.setItemCalls).toHaveLength(0);

    act(() => state.pan.handlers.onStart());
    act(() => state.pan.handlers.onUpdate({ translationX: -30 }));
    act(() => state.pan.handlers.onEnd({ translationX: -30 }, true));
    act(() => state.pan.handlers.onFinalize({}, true));
    expect(layoutRef.current?.sidebarWidth).toBe(320);
    expect(layoutRef.current?.sidebarCollapsed).toBe(false);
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
    let initialRead = false;
    state.getItemGate = () => {
      state.getItemGate = null;
      initialRead = true;
      return pendingStored;
    };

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

    await vi.waitFor(() => expect(initialRead).toBe(true));
    await act(async () => {
      resolveStored(JSON.stringify({ width: 316, collapsed: true }));
      await pendingStored;
      await Promise.resolve();
    });
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    expect(layoutRef.current?.detail.width).toBe(800);

    let resolveLate!: (raw: string | null) => void;
    const pendingLate = new Promise<string | null>(resolve => { resolveLate = resolve; });
    let lateRead = false;
    state.getItemGate = () => {
      state.getItemGate = null;
      lateRead = true;
      return pendingLate;
    };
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
    await vi.waitFor(() => expect(lateRead).toBe(true));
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

  it('persists both width and collapsed intent when updates occur in the same render batch', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    const key = 'cindy.mobile.session-sidebar.v1';
    await writeSessionSidebarPreferences({ width: 316, collapsed: false });
    const widthRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };
    function Scene() {
      widthRef.current = useSessionSidebarWidthPreference();
      toggleRef.current = useSessionSidebarToggleControl();
      return null;
    }
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><Scene /></ResidentHomeListProvider>));
    await act(async () => { await readSessionSidebarPreferences(); });
    expect(widthRef.current?.width).toBe(316);
    act(() => {
      widthRef.current!.setWidth(332);
      toggleRef.current!.onToggle();
    });
    await vi.waitFor(() => {
      expect(state.storage.get(key)).toBe(JSON.stringify({ width: 332, collapsed: true }));
    });
  });

  it.each([
    ['toggle', { width: 316, collapsed: false }, { width: 316, collapsed: true }],
    ['resize', { width: 316, collapsed: true }, { width: 332, collapsed: true }],
  ] as const)('does not overwrite an untouched persisted preference when the user chooses %s before hydration', async (action, initial, expected) => {
    vi.stubEnv('EXPO_OS', 'android');
    const key = 'cindy.mobile.session-sidebar.v1';
    await writeSessionSidebarPreferences(initial);
    let hydrate!: (raw: string) => void;
    const pending = new Promise<string>(resolve => { hydrate = resolve; });
    let waiting = false;
    state.getItemGate = () => {
      state.getItemGate = null;
      waiting = true;
      return pending;
    };
    const widthRef: { current: ReturnType<typeof useSessionSidebarWidthPreference> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };
    function Scene() {
      widthRef.current = useSessionSidebarWidthPreference();
      toggleRef.current = useSessionSidebarToggleControl();
      return null;
    }
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><Scene /></ResidentHomeListProvider>));
    await vi.waitFor(() => expect(waiting).toBe(true));
    act(() => {
      if (action === 'toggle') toggleRef.current!.onToggle();
      else widthRef.current!.setWidth(332);
    });
    await act(async () => {
      hydrate(JSON.stringify(initial));
      await pending;
    });
    await vi.waitFor(() => expect(state.storage.get(key)).toBe(JSON.stringify(expected)));
  });


  it.each([
    ['collapse', 'during', -180],
    ['collapse', 'after', -180],
    ['cancel', 'during', -180],
    ['cancel', 'after', -180],
    ['cancel', 'during', 35],
    ['cancel', 'after', 35],
    ['commit', 'during', 35],
    ['commit', 'after', 35],
  ] as const)('handles divider %s with hydration %s a %i dp drag', async (outcome, timing, delta) => {
    vi.stubEnv('EXPO_OS', 'android');
    const key = 'cindy.mobile.session-sidebar.v1';
    const stored = { width: 316, collapsed: false };
    await writeSessionSidebarPreferences(stored);
    state.setItemCalls = [];
    let hydrate!: (raw: string) => void;
    const pending = new Promise<string>(resolve => { hydrate = resolve; });
    let waiting = false;
    state.getItemGate = () => {
      state.getItemGate = null;
      waiting = true;
      return pending;
    };
    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };
    function Scene() {
      layoutRef.current = useSessionPaneLayout();
      toggleRef.current = useSessionSidebarToggleControl();
      return <ResidentHomeList focused top={0} left={0} right={0}><div /></ResidentHomeList>;
    }
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    act(() => root.render(<ResidentHomeListProvider><Scene /></ResidentHomeListProvider>));
    await vi.waitFor(() => expect(waiting).toBe(true));
    expect(layoutRef.current?.sidebarWidth).toBe(280);
    const handlers = state.pan.handlers;
    act(() => handlers.onStart());
    act(() => handlers.onUpdate({ translationX: delta }));
    const duringWidth = delta === 35 ? 315 : 240;
    expect(layoutRef.current?.sidebarWidth).toBe(duringWidth);
    expect(state.setItemCalls).toHaveLength(0);
    const finishHydration = async () => {
      await act(async () => {
        hydrate(JSON.stringify(stored));
        await pending;
      });
    };
    if (timing === 'during') {
      await finishHydration();
      expect(layoutRef.current?.sidebarWidth).toBe(duringWidth);
    }
    const successful = outcome !== 'cancel';
    act(() => handlers.onEnd({ translationX: delta }, successful));
    act(() => handlers.onFinalize({}, successful));
    if (timing === 'after') await finishHydration();
    if (outcome === 'collapse') {
      expect(layoutRef.current?.sidebarCollapsed).toBe(true);
      await vi.waitFor(() => expect(state.storage.get(key)).toBe(JSON.stringify({ width: 316, collapsed: true })));
      act(() => toggleRef.current!.onToggle());
      expect(layoutRef.current?.sidebarWidth).toBe(316);
      await vi.waitFor(() => expect(state.storage.get(key)).toBe(JSON.stringify(stored)));
    } else if (outcome === 'cancel') {
      expect(layoutRef.current?.sidebarCollapsed).toBe(false);
      expect(layoutRef.current?.sidebarWidth).toBe(316);
      await act(async () => root.render(<ResidentHomeListProvider key="reopened"><Scene /></ResidentHomeListProvider>));
      expect(state.setItemCalls).toHaveLength(0);
      expect(state.storage.get(key)).toBe(JSON.stringify(stored));
      expect(layoutRef.current?.sidebarWidth).toBe(316);
      expect(layoutRef.current?.sidebarCollapsed).toBe(false);
    } else {
      expect(layoutRef.current?.sidebarWidth).toBe(315);
      await vi.waitFor(() => expect(state.storage.get(key)).toBe(JSON.stringify({ width: 315, collapsed: false })));
    }
  });


  it('hydrates a remounted layout only after the previous preference write settles', async () => {
    vi.stubEnv('EXPO_OS', 'android');
    const key = 'cindy.mobile.session-sidebar.v1';
    await writeSessionSidebarPreferences({ width: 316, collapsed: false });
    const layoutRef: { current: ReturnType<typeof useSessionPaneLayout> | null } = { current: null };
    const toggleRef: { current: ReturnType<typeof useSessionSidebarToggleControl> } = { current: undefined };
    function Scene() {
      layoutRef.current = useSessionPaneLayout();
      toggleRef.current = useSessionSidebarToggleControl();
      return null;
    }
    const first = createRoot(document.createElement('div'));
    roots.push(first);
    act(() => first.render(<ResidentHomeListProvider><Scene /></ResidentHomeListProvider>));
    await act(async () => { await readSessionSidebarPreferences(); });
    expect(layoutRef.current?.sidebarWidth).toBe(316);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let writing = false;
    state.setItemGate = () => {
      state.setItemGate = null;
      writing = true;
      return pending;
    };
    act(() => toggleRef.current!.onToggle());
    await vi.waitFor(() => expect(writing).toBe(true));
    act(() => first.unmount());
    roots.splice(roots.indexOf(first), 1);

    let newRead = false;
    state.getItemGate = () => {
      state.getItemGate = null;
      newRead = true;
      return Promise.resolve(state.storage.get(key) ?? null);
    };
    const second = createRoot(document.createElement('div'));
    roots.push(second);
    act(() => second.render(<ResidentHomeListProvider><Scene /></ResidentHomeListProvider>));
    await act(async () => { await Promise.resolve(); });
    const readBeforeWriteFinished = newRead;
    await act(async () => {
      release();
      await pending;
      await readSessionSidebarPreferences();
    });
    expect(readBeforeWriteFinished).toBe(false);
    expect(newRead).toBe(true);
    expect(await readSessionSidebarPreferences()).toEqual({ width: 316, collapsed: true });
    expect(layoutRef.current?.sidebarCollapsed).toBe(true);
    act(() => toggleRef.current!.onToggle());
    expect(layoutRef.current?.sidebarWidth).toBe(316);
  });

  it('keeps previous stored fields on a failed merge read and allows the next queued change', async () => {
    const key = 'cindy.mobile.session-sidebar.v1';
    await writeSessionSidebarPreferences({ width: 316, collapsed: false });
    state.setItemCalls = [];
    state.getItemGate = () => {
      state.getItemGate = null;
      return Promise.reject(new Error('synthetic preference read failure'));
    };
    await Promise.all([
      writeSessionSidebarPreferences({ collapsed: true }),
      writeSessionSidebarPreferences({ width: 332 }),
    ]);
    expect(state.setItemCalls).toEqual([[key, JSON.stringify({ width: 332, collapsed: false })]]);
  });

  it('merges queued single-field changes in order with exactly one write for each', async () => {
    const key = 'cindy.mobile.session-sidebar.v1';
    await writeSessionSidebarPreferences({ width: 316, collapsed: false });
    state.setItemCalls = [];
    const readsBefore = vi.mocked(AsyncStorage.getItem).mock.calls.length;
    await Promise.all([
      writeSessionSidebarPreferences({ width: 332 }),
      writeSessionSidebarPreferences({ collapsed: true }),
      writeSessionSidebarPreferences({ width: 345 }),
      writeSessionSidebarPreferences({ collapsed: false }),
    ]);
    expect(state.setItemCalls).toEqual([
      [key, JSON.stringify({ width: 332, collapsed: false })],
      [key, JSON.stringify({ width: 332, collapsed: true })],
      [key, JSON.stringify({ width: 345, collapsed: true })],
      [key, JSON.stringify({ width: 345, collapsed: false })],
    ]);
    expect(vi.mocked(AsyncStorage.getItem).mock.calls.length - readsBefore).toBe(4);
  });

});
