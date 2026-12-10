// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => {
  function special(key: string | symbol): unknown | undefined {
    if (key === 'then' || key === 'prototype') return undefined;
    if (key === Symbol.toPrimitive) return (hint: string) => (hint === 'number' ? 0 : '');
    if (key === Symbol.iterator) return () => ({ next: () => ({ done: true, value: undefined }) });
    if (key === 'constructor' || key === 'toString' || key === 'name') {
      return key === 'toString' ? () => '[stub]' : key === 'constructor' ? Object : '[stub]';
    }
    if (key === Symbol.toStringTag) return 'Object';
    return undefined;
  }
  function nativeStub(): any {
    const store: Record<string | symbol, unknown> = {};
    function stubValue(): any {
      const value: any = (..._args: unknown[]) => stubValue();
      return new Proxy(value, {
        get(_t, key: string | symbol) {
          const sp = special(key);
          if (sp !== undefined || key === 'then' || key === 'prototype') return sp;
          if (key === '__esModule') return false;
          if (key in store) return store[key];
          store[key] = stubValue();
          return store[key];
        },
        set(_t, key: string | symbol, v: unknown) { store[key] = v; return true; },
        apply() { return stubValue(); },
        construct() { return stubValue(); },
      });
    }
    return new Proxy({}, {
      get(_t, key: string | symbol) {
        const sp = special(key);
        if (sp !== undefined || key === 'then' || key === 'prototype') return sp;
        if (key === '__esModule') return true;
        if (key in store) return store[key];
        store[key] = stubValue();
        return store[key];
      },
      set(_t, key: string | symbol, v: unknown) { store[key] = v; return true; },
      has() { return true; },
    });
  }
  function makeRecursive(): any {
    const store = new Map<string | symbol, unknown>();
    const fn: any = () => makeRecursive();
    return new Proxy(fn, {
      get(_t, key: string | symbol) {
        const sp = special(key);
        if (sp !== undefined || key === 'then' || key === 'prototype') return sp;
        if (!store.has(key)) store.set(key, makeRecursive());
        return store.get(key);
      },
      has() { return true; },
      apply() { return makeRecursive(); },
      construct() { return makeRecursive(); },
    });
  }
  return { stubModule: () => nativeStub(), recursive: () => makeRecursive() };
});
const stubModule = stubs.stubModule;
vi.mock('expo', () => stubs.stubModule());
vi.mock('expo-crypto', () => stubs.stubModule());
vi.mock('expo-modules-core', () => stubs.stubModule());
vi.mock('expo-updates', () => stubs.stubModule());
vi.mock('expo-clipboard', () => stubs.stubModule());
vi.mock('expo-glass-effect', () => stubs.stubModule());
vi.mock('expo-audio', () => stubs.stubModule());
vi.mock('expo-image-picker', () => stubs.stubModule());
vi.mock('expo-sharing', () => stubs.stubModule());
vi.mock('expo-video', () => stubs.stubModule());
vi.mock('expo-web-browser', () => stubs.stubModule());
vi.mock('expo-notifications', () => stubs.stubModule());
vi.mock('expo-network', () => stubs.stubModule());
vi.mock('expo-image-manipulator', () => stubs.stubModule());
vi.mock('expo-secure-store', () => stubs.stubModule());
vi.mock('expo-paste-input', () => stubs.stubModule());
vi.mock('expo-media-library', () => stubs.stubModule());
vi.mock('expo-linking', () => stubs.stubModule());
vi.mock('expo-document-picker', () => stubs.stubModule());
vi.mock('expo-camera', () => stubs.stubModule());
vi.mock('expo-haptics', () => stubs.stubModule());
vi.mock('expo-splash-screen', () => stubs.stubModule());
vi.mock('expo-asset', () => stubs.stubModule());
vi.mock('expo-font', () => stubs.stubModule());
vi.mock('expo-sqlite', () => stubs.stubModule());
vi.mock('expo-file-system', () => stubs.stubModule());
vi.mock('react-native-gesture-handler', () => stubs.stubModule());
vi.mock('react-native-reanimated', () => stubs.stubModule());
vi.mock('react-native-keyboard-controller', () => stubs.stubModule());
vi.mock('react-native-svg', () => stubs.stubModule());
vi.mock('react-native-view-shot', () => stubs.stubModule());
vi.mock('@react-native-menu/menu', () => stubs.stubModule());
vi.mock('react-native-webview', () => stubs.stubModule());
vi.mock('@react-native-async-storage/async-storage', () => stubs.stubModule());
vi.mock('@react-native-google-signin/google-signin', () => stubs.stubModule());
vi.mock('react-native-screens', () => stubs.stubModule());
vi.mock('react-native-uitextview', () => stubs.stubModule());
vi.mock('react-native-web', () => stubs.stubModule());
vi.mock('react-native-worklets', () => stubs.stubModule());
vi.mock('@expo/ui', () => stubs.stubModule());
vi.mock('@expo/ui/swift-ui', () => stubs.stubModule());
vi.mock('@expo/ui/swift-ui/modifiers', () => stubs.stubModule());
vi.mock('@expo/ui/jetpack-compose', () => stubs.stubModule());
vi.mock('@expo/ui/jetpack-compose/modifiers', () => stubs.stubModule());
vi.mock('@expo/dom-webview', () => stubs.stubModule());

vi.mock('react-native', () => {
  const rnBase = stubs.recursive();
  const { createElement } = require('react');
  const comp = (tag: string) => function Tagged({ children }: any) { return createElement(tag, null, children ?? null); };
  const none = function None() { return null; };
  const base: Record<string, unknown> = {
    Alert: { alert: vi.fn() },
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Dimensions: (() => { const win = { width: 400, height: 800, scale: 2, fontScale: 1 }; const screen = { width: 400, height: 800, scale: 2, fontScale: 1 }; return { get: (kind: string) => (kind === 'screen' ? screen : win), addEventListener: () => ({ remove() {} }) }; })(),
    I18nManager: { isRTL: false, allowRTL: () => {}, forceRTL: () => {} },
    InteractionManager: { runAfterInteractions: (fn: () => void) => fn() },
    Keyboard: { addListener: () => ({ remove() {} }), dismiss() {}, metrics: () => ({ height: 0 }), isVisible: () => false },
    PixelRatio: { get: () => 2, getFontScale: () => 1 },
    Platform: { OS: 'android', select: (o: any) => o.android ?? o.default, Version: 34 },
    StyleSheet: { create: (s: any) => s, hairlineWidth: 1, flatten: (s: any) => s },
    View: comp('div'),
    Text: comp('span'),
    Pressable: comp('div'),
    ScrollView: comp('div'),
    FlatList: none,
    TextInput: none,
    Switch: none,
    Modal: comp('div'),
    ActivityIndicator: function ActivityIndicator() { return createElement('span', null, 'loading'); },
    KeyboardAvoidingView: comp('div'),
    StatusBar: none,
    useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1, scale: 2 }),
    useColorScheme: () => 'light',
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      isBoldTextEnabled: async () => false,
      isScreenReaderEnabled: async () => false,
      isGrayscaleEnabled: async () => false,
      isInvertColorsEnabled: async () => false,
      prefersReducedTransparency: async () => false,
      addEventListener: () => ({ remove() {} }),
      setAccessibilityFocus: () => {},
      announceForAccessibility: () => {},
    },
    Animated: {
      createAnimatedComponent: (C: any) => C ?? none,
      View: none,
      Text: none,
      ScrollView: none,
      FlatList: none,
      Value: class { constructor(public value: number) {} setValue(v: number) { this.value = v; } interpolate() { return this.value; } addListener() { return { remove() {} }; } removeListener() {} stopAnimation() {} },
      timing: () => ({ start() {}, stop() {} }),
      spring: () => ({ start() {}, stop() {} }),
      decay: () => ({ start() {}, stop() {} }),
      event: () => () => {},
      loop: () => ({ start() {}, stop() {} }),
    },
  };
  return new Proxy(base, {
    has() { return true; },
    get(target, key: string | symbol) {
      if (key === 'then' || key === '__esModule') return undefined;
      if (key in target) return (target as Record<string | symbol, unknown>)[key];
      return rnBase;
    },
  });
});
vi.mock('react-native-safe-area-context', () => {
  const { createElement, createContext } = require('react');
  const insets = { top: 0, bottom: 0, left: 0, right: 0 };
  const comp = (tag: string) => function Tagged({ children }: any) { return createElement(tag, null, children ?? null); };
  return {
    SafeAreaView: comp('div'),
    SafeAreaProvider: comp('div'),
    SafeAreaInsetsContext: createContext(insets),
    useSafeAreaInsets: () => insets,
  };
});
vi.mock('expo-image', () => ({ Image: function Image() { return null; } }));
vi.mock('expo-status-bar', () => ({ StatusBar: function StatusBar() { return null; } }));
vi.mock('expo-blur', () => ({ BlurView: function BlurView({ children }: any) { return children ?? null; } }));
vi.mock('lucide-react-native', () => {
  const icons = new Map<string | symbol, unknown>();
  return new Proxy({}, {
    has: () => true,
    get: (_t, key: string | symbol) => {
      if (key === 'then' || key === '__esModule') return undefined;
      if (!icons.has(key)) icons.set(key, key === 'createLucideIcon' ? () => function Icon() { return null; } : function Icon() { return null; });
      return icons.get(key);
    },
  });
});

const h = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  sheetProps: [] as any[],
  deviceStatus: 'online' as 'online' | 'offline',
  invoke: vi.fn(async (_deviceId: string, channel: string) => undefined as unknown),
}));
vi.mock('expo-router', () => {
  const navigation = { addListener: () => () => {}, setOptions() {}, navigate() {}, goBack() {} };
  const router = { back() {}, push() {}, replace() {}, dismissTo() {}, canGoBack: () => false };
  return {
    Stack: { Screen: () => null },
    useIsFocused: () => true,
    useFocusEffect: () => {},
    useLocalSearchParams: () => h.params,
    useGlobalSearchParams: () => h.params,
    useSegments: () => [],
    useNavigation: () => navigation,
    useRouter: () => router,
  };
});
vi.mock('expo-router/react-navigation', () => {
  const { createContext } = require('react');
  const NoNavigation = { addListener: () => () => {}, emit: () => {}, setOptions() {}, navigate() {}, goBack() {}, getState: () => ({ index: 0, routes: [] }), getParent: () => null };
  return {
    HeaderHeightContext: createContext(null),
    NavigationContext: createContext(NoNavigation),
    NavigationContainerContext: createContext(NoNavigation),
    NavigationRouteContext: createContext(null),
    useIsFocused: () => true,
  };
});
vi.mock('expo-constants', () => ({
  default: { nativeAppVersion: null, expoConfig: null, executionEnvironment: 'storeClient' },
  ExecutionEnvironment: { StoreClient: 'storeClient', Bare: 'bare' },
}));
vi.mock('@/auth/AuthContext', () => {
  const auth = { accountGeneration: 1, deviceId: 'phone', user: { id: 'me' }, status: 'authenticated' };
  return { useAuth: () => auth };
});
vi.mock('@/device-link/DeviceLinkContext', () => {
  const link = {
    status: 'online',
    connectionEpoch: 1,
    invoke: h.invoke,
    subscribe: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
    getConnectionEpoch: () => 1,
    getDevicePresenceEpoch: () => 0,
    getPresenceAvailability: () => null,
    getConnectionState: () => ({ status: h.deviceStatus }),
    openLink: vi.fn(),
    holdBackgroundConnection: () => () => {},
    onAgentsChanged: () => () => {},
    onRemoteResourceChanged: () => () => {},
    presenceVersion: 0,
    availabilityVersion: 0,
    getSubscriptionIdentity: () => null,
    recoveringDeviceIds: new Set<string>(),
  };
  return {
    useDeviceLink: () => link,
    subscribeRemoteProjectAliasesChanged: () => () => {},
    subscribeRemoteComposerDraftChanged: () => () => {},
  };
});
vi.mock('@/session/NewTaskSelectionSheet', () => ({
  NewTaskSelectionSheet: (props: any) => {
    h.sheetProps.push(props);
    return null;
  },
}));

import { NewRemoteSessionContent } from '../../app/sessions/new';
import { RecentMessageHistoriesProvider } from '@/session/RecentMessageHistories';
import { remoteSessionStore } from '@/session/remoteSessionStore';

const DEVICE = 'pc';
const HOST_RECENT_DIRS = Array.from({ length: 7 }, (_, index) => ({
  path: `/repo/project-${index}`,
  lastUsedAt: `2026-01-01T00:0${6 - index}:00.000Z`,
}));

const originalConsoleError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    const first = String(args[0] ?? '');
    if (first.includes('getSnapshot') || first.includes('Maximum update depth')) {
      originalConsoleError('WARN-STACK', first.slice(0, 80), new Error('warn').stack);
    }
  };
});
afterAll(() => {
  console.error = originalConsoleError;
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.params = { deviceId: DEVICE };
  h.sheetProps.length = 0;
  h.deviceStatus = 'online';
  h.invoke.mockReset().mockImplementation(async (_deviceId: string, channel: string) =>
    channel === 'local-db:recent-workdirs:list' ? HOST_RECENT_DIRS : undefined);
  remoteSessionStore.clear();
});

afterEach(async () => {
  remoteSessionStore.clear();
});

async function renderScreen(): Promise<Root> {
  const creatingRef = { current: false };
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(RecentMessageHistoriesProvider, null, createElement(NewRemoteSessionContent, { creatingRef }))));
    await act(async () => {});
    await act(async () => {});
  } catch (error) {
    console.error('RENDER-STACK', (error as Error)?.stack);
    throw error;
  }
  return root;
}

it('settles an offline catalog with unknown presence without remote reads', async () => {
  h.deviceStatus = 'offline';
  h.invoke.mockImplementation(async (_deviceId, channel) => {
    if (channel === 'local-db:recent-workdirs:list' || channel.includes('project-alias')) {
      return new Promise(() => {});
    }
    return undefined;
  });
  const root = await renderScreen();
  try {
    await act(async () => h.sheetProps.at(-1).onWorkspaceSearchChange('missing'));
    const last = h.sheetProps.at(-1);
    expect(last.workspaceQuery).toBe('missing');
    expect(last.workspaces).toEqual([]);
    expect(last.workspaceCatalogPending).toBe(false);
    expect(h.invoke.mock.calls.filter(([, channel]) =>
      channel === 'local-db:recent-workdirs:list' || channel.includes('project-alias'))).toEqual([]);
  } finally {
    await act(async () => root.unmount());
  }
});

it('serves the full project list to the picker sheet on an empty query', async () => {
  const root = await renderScreen();
  try {
    const last = h.sheetProps.at(-1);
    expect(last).toBeTruthy();
    expect(last.workspaces.map((row: { workingDir: string }) => row.workingDir).sort())
      .toEqual([...HOST_RECENT_DIRS.map((row) => row.path)].sort());
  } finally {
    await act(async () => root.unmount());
  }
});
