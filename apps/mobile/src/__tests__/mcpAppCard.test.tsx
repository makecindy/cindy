import { createHash } from 'node:crypto';
// @vitest-environment jsdom
import { act, createElement, useEffect, useImperativeHandle, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Script } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { MCP_APP_CINDY_LINKS, mcpAppSandboxDocument } from '@cindy/maker-shared/mcp-apps';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MCP_APP_DEFAULT_HEIGHT, McpAppView } from '../session/mcpAppView';
import { MessageListVisibility, MessageListVisibilityContext } from '../session/messageListVisibility';
import { MessageListRevealContext, MessageListKeepKeyboardContext } from '../session/messageListReveal';

it('keeps focus geometry local and rejects invalid or stale focus events', async () => {
  const invoke = vi.fn();
  const view = new McpAppView(invoke, 'device', 'task', 'card', () => {}, () => {}, async () => {}, 0);
  const receive = (params: unknown, key = view.bridgeKey) => view.receive(JSON.stringify({ key,
    message: { jsonrpc: '2.0', method: 'ui/notifications/cindy-mobile-focus', params } }));
  receive({ top: 80, bottom: 200 });
  expect(view.state.focus).toEqual({ top: 80, bottom: 200 });
  receive({ top: -10, bottom: 999999 });
  expect(view.state.focus).toEqual({ top: 80, bottom: 200 });
  receive({ top: 10, bottom: 20 }, 'other-view');
  expect(view.state.focus).toEqual({ top: 80, bottom: 200 });
  receive(null);
  expect(view.state.focus).toBeUndefined();
  view.closing = true;
  receive({ top: 10, bottom: 20 });
  expect(view.state.focus).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it('cancels a quota wait when the device closes before its close listener is ready', async () => {
  let epoch = 0;
  let registered = false;
  const getEpoch = vi.fn(() => epoch);
  const onUserClose = vi.fn((_device: string, _listener: () => void) => {
    registered = true;
    epoch++;
    return () => {};
  });
  const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
    const input = (args[1] ?? {}) as { op?: string };
    if (input.op === 'open') throw new Error('MCP_APP_VIEW_LIMIT');
    return {};
  });
  const view = new McpAppView(invoke, 'device', 'task', 'card', () => {}, () => {}, async () => {}, 0,
    MCP_APP_DEFAULT_HEIGHT, false, getEpoch, onUserClose);
  let completed = false;
  const opening = view.open({});
  opening.then(() => { completed = true; });
  try {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(registered).toBe(true);
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(completed).toBe(true);
    expect(invoke.mock.calls.filter(([, , args]) => (args[1] as { op?: string }).op === 'open')).toHaveLength(1);
  } finally {
    await view.close();
  }
});

it('reveals the focused field again after keyboard layout and releases it on blur', async () => {
  const reveal = vi.fn(), release = vi.fn(), keepKeyboard = vi.fn(() => release);
  await act(async () => render(<MessageListRevealContext.Provider value={reveal}>
    <MessageListKeepKeyboardContext.Provider value={keepKeyboard}>
      <McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />
    </MessageListKeepKeyboardContext.Provider>
  </MessageListRevealContext.Provider>));
  const send = (params: unknown) => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls[0][1], message: { jsonrpc: '2.0', method: 'ui/notifications/cindy-mobile-focus', params },
  }) } });
  await act(async () => send({ top: 80, bottom: 200 }));
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  expect(reveal).toHaveBeenLastCalledWith({ top: 180, bottom: 300 });
  expect(keepKeyboard).toHaveBeenCalledOnce();
  reveal.mockClear();
  await act(async () => state.keyboardListeners.get('keyboardDidShow')!());
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  expect(reveal).toHaveBeenLastCalledWith({ top: 180, bottom: 300 });
  await act(async () => send(null));
  expect(release).toHaveBeenCalledOnce();
  reveal.mockClear();
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  expect(reveal).not.toHaveBeenCalled();
});

it('retains the focused document across viewability changes until blur', async () => {
  const release = vi.fn(), keepKeyboard = vi.fn(() => release);
  const card = (active: boolean) => <MessageListKeepKeyboardContext.Provider value={keepKeyboard}>
    <McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" active={active} />
  </MessageListKeepKeyboardContext.Provider>;
  await act(async () => render(card(true)));
  const send = (params: unknown) => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls[0][1], message: { jsonrpc: '2.0', method: 'ui/notifications/cindy-mobile-focus', params },
  }) } });
  await act(async () => send({ top: 80, bottom: 200 }));
  const slot = container.querySelector('[data-slot]')?.getAttribute('data-slot');
  await act(async () => render(card(false)));
  expect(container.querySelector('[data-slot]')?.getAttribute('data-slot')).toBe(slot);
  expect(release).not.toHaveBeenCalled();
  await act(async () => render(card(true)));
  expect(state.prepare).toHaveBeenCalledOnce();
  await act(async () => render(card(false)));
  await act(async () => send(null));
  expect(container.querySelector('[data-slot]')).toBeNull();
  expect(release).toHaveBeenCalledOnce();
});
const state = vi.hoisted(() => ({
  props: {} as Record<string, any>,
  inject: vi.fn(),
  invoke: vi.fn(),
  cachedSessions: [] as Array<{ id: string; deviceLinkDeviceId: string }>,
  readDeviceList: async () => ({ devices: [{ deviceId: 'settings-device', name: 'Settings fixture' }] }),
  getUserCloseEpoch: vi.fn(() => 0),
  onUserClose: vi.fn((_device: string, _listener: () => void) => () => {}),
  presence: () => true,
  subscribeSession: vi.fn(async () => {}),
  unsubscribeSession: vi.fn(async () => {}),
  maker: { clearSessionAttention: vi.fn(async () => {}) },
  back: vi.fn(),
  push: vi.fn(),
  showSessionOptions: vi.fn(),
  taskAction: vi.fn(),
  pageActivity: { attention: true },
  pageActivityEpoch: 0,
  pageActivityListeners: new Set<() => void>(),
  mode: 'light',
  platform: 'android',
  deviceOnline: true,
  safeAreaEdges: undefined as readonly string[] | undefined,
  entryStatusEdges: undefined as readonly string[] | undefined,
  prepare: vi.fn(),
  packageNative: false,
  random: 0,
  foreground: 'active',
  keyboardVisible: false,
  cardLayout: undefined as ((event: { nativeEvent: { layout: { width: number } } }) => void) | undefined,
  keyboardListeners: new Map<string, () => void>(),
  appStateListeners: new Set<(state: string) => void>(),
  memoryWarningListeners: new Set<() => void>(),
  surfaceAvailable: true,
  mounts: 0,
  webviews: [] as Array<any>,
}));
const storage = new Map<string, string>();
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { storage.delete(key); }),
  },
}));
vi.mock('../session/NativeMcpAppSurface', () => ({
  get mcpAppSurfaceAvailable() { return state.surfaceAvailable; },
  NativeMcpAppHost: ({ children, surfaceId }: any) => createElement('div', { 'data-host': surfaceId }, children),
  NativeMcpAppSlot: ({ surfaceId }: any) => createElement('div', { 'data-slot': surfaceId }),
}));
vi.mock('../session/mcpAppNativeDocument', () => ({
  prepareMcpAppNativeDocument: state.prepare,
  supportsNativeViewPackages: () => state.packageNative,
}));
vi.mock('react-native', () => ({
  View: ({ children, ref, onLayout, style }: any) => {
    if (onLayout) state.cardLayout = onLayout;
    const element = useRef<HTMLDivElement>(null);
    useImperativeHandle(ref, () => ({
      getBoundingClientRect: () => {
        const rect = element.current?.getBoundingClientRect();
        return rect && rect.width > 0 && rect.height > 0
          ? rect
          : DOMRect.fromRect({ x: 0, y: 80, width: 380, height: 60 });
      },
      measureInWindow: (callback: any) => callback(0, 100, 380, 320),
    }));
    return createElement('div', { ref: element, 'data-height': style?.height }, children);
  },
  Keyboard: { isVisible: () => state.keyboardVisible, addListener: (name: string, listener: () => void) => {
    state.keyboardListeners.set(name, listener);
    return { remove: () => state.keyboardListeners.delete(name) };
  } },
  ActivityIndicator: () => null,
  Pressable: ({ children, onPress }: { children?: React.ReactNode; onPress?: () => void }) =>
    createElement('button', { onClick: onPress }, children),
  Linking: { openURL: vi.fn() },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  Platform: { get OS() { return state.platform; } },
  AppState: {
    get currentState() { return state.foreground; },
    addEventListener: (name: string, listener: (state: string) => void) => {
      if (name === 'memoryWarning') {
        const handler = listener as () => void;
        state.memoryWarningListeners.add(handler);
        return { remove: () => state.memoryWarningListeners.delete(handler) };
      }
      state.appStateListeners.add(listener);
      return { remove: () => state.appStateListeners.delete(listener) };
    },
  },
}));
vi.mock('lucide-react-native', () => ({ Ellipsis: () => null }));
vi.mock('react-native-webview', () => ({
  WebView: ({ ref, ...props }: any) => {
    const index = useRef<number | undefined>(undefined);
    if (index.current === undefined) index.current = state.webviews.length;
    state.webviews[index.current] = props;
    state.props = props;
    useEffect(() => {
      ++state.mounts;
      return () => { state.webviews[index.current!] = undefined; };
    }, []);
    useImperativeHandle(ref, () => ({ injectJavaScript: state.inject }));
    return createElement('div', { 'data-testid': 'mcp-webview' });
  },
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: async (_algorithm: string, text: string) => createHash('sha256').update(text).digest('hex'),
  getRandomBytes: (length: number) => new Uint8Array(length).fill(++state.random),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { title: string }) => key === 'mcpApps.cardTitle' ? values?.title : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityRole }: { children: React.ReactNode; accessibilityRole?: string }) =>
    createElement('span', { role: accessibilityRole }, children),
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children, edges }: { children?: React.ReactNode; edges?: readonly string[] }) => {
    state.safeAreaEdges = edges;
    return createElement('div', { 'data-safe-area-edges': edges === undefined ? 'all' : edges.join(',') }, children);
  },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: state.invoke, getUserCloseEpoch: state.getUserCloseEpoch, onUserClose: state.onUserClose,
    readDeviceList: state.readDeviceList,
    status: state.deviceOnline ? 'online' : 'offline', connectionEpoch: 1, getPresenceAvailability: state.presence,
    subscribe: state.subscribeSession, unsubscribe: state.unsubscribeSession,
  }),
}));
vi.mock('expo-router', () => ({
  router: { push: state.push },
  useFocusEffect: () => {},
  useNavigation: () => ({ getState: () => undefined }),
  Stack: {
    Screen: () => null,
    Toolbar: Object.assign(({ children }: { children: React.ReactNode }) => <>{children}</>, {
      Button: ({ onPress, accessibilityLabel }: { onPress(): void; accessibilityLabel: string }) =>
        <button type="button" onClick={onPress}>{accessibilityLabel}</button>,
    }),
  },
}));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true }));
vi.mock('@/device-link/useSharedTaskAccess', () => ({ useSharedTaskAccess: () => {} }));
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => state.maker }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => state.push }));
vi.mock('@/utils/useGuardedBack', () => ({ useGuardedBack: () => state.back }));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({
  usesNativeStackHeader: () => state.platform === 'ios',
  simpleScreenSafeAreaEdges: () => (state.platform === 'ios' ? ['left', 'right', 'bottom'] : undefined),
  SimpleStackHeader: ({ onBack, title, right, rightToolbar }: {
    onBack(): void; title: string; right?: React.ReactNode; rightToolbar?: React.ReactNode;
  }) => <header><button type="button" onClick={onBack}>Back</button>{title}{right}{rightToolbar}</header>,
}));
vi.mock('../session/HomeHeaderGlassButton', () => ({
  HomeHeaderGlassButton: ({ onPress, accessibilityLabel }: { onPress(): void; accessibilityLabel: string }) =>
    <button type="button" onClick={onPress}>{accessibilityLabel}</button>,
}));
vi.mock('../session/useSessionListActions', async () => {
  const { useState } = await import('react');
  return { useSessionListActions: ({ preferredRpcDeviceId }: { preferredRpcDeviceId: string }) => {
    const [actionSheetSession, setActionSheetSession] = useState<RemoteSession | null>(null);
    return {
      actionSheetSession, setActionSheetSession, handleSessionSheetClosed: () => {}, renameSessionTarget: null,
      showSessionOptions: (session: RemoteSession) => {
        state.showSessionOptions(session.id, preferredRpcDeviceId);
        setActionSheetSession(session);
      },
      handleSessionSheetAction: (action: 'archive') => {
        state.taskAction(action);
        setActionSheetSession(null);
      },
    };
  } };
});
vi.mock('../session/SessionOptionsExpoSheet', () => ({
  SessionOptionsPresenter: ({ visible, onOpenSharing, sharingOnly, onAction, onClosed }: {
    visible: boolean; onOpenSharing(): void; sharingOnly: boolean; onAction(action: 'archive'): void; onClosed(): void;
  }) => <>
    {visible && <><button type="button" onClick={onOpenSharing}>Sharing</button>
      {!sharingOnly && <button type="button" onClick={() => onAction('archive')}>Archive</button>}</>}
    {!visible && <button type="button" onClick={onClosed}>Finish dismissal</button>}
  </>,
}));
vi.mock('../session/RenameSessionModal', () => ({ RenameSessionModal: () => null }));
vi.mock('../session/SessionEntryRecovery', () => ({
  SessionEntryStatus: ({ edges }: { edges?: readonly string[] }) => {
    state.entryStatusEdges = edges;
    return createElement('div', { 'data-testid': 'session-entry-status', 'data-edges': edges === undefined ? 'all' : edges.join(',') });
  },
}));
vi.mock('../session/remoteSessionStore', () => ({
  remoteSessionStore: {
    subscribe: (listener: () => void) => {
      state.pageActivityListeners.add(listener);
      return () => { state.pageActivityListeners.delete(listener); };
    },
    getSessionLiveActivity: () => state.pageActivity,
    getSessionActivityIncomingEpoch: () => state.pageActivityEpoch,
    acknowledgeSessionAttentionOptimistically: () => {
      state.pageActivity = { attention: false };
      for (const listener of state.pageActivityListeners) listener();
      return { cleared: true, incomingEpoch: state.pageActivityEpoch };
    },
    revertOptimisticSessionAttention: (_sessionId: string, epoch: number) => {
      if (epoch !== state.pageActivityEpoch) return;
      state.pageActivity = { attention: true };
      for (const listener of state.pageActivityListeners) listener();
    },
    getSessions: () => state.cachedSessions, getSessionDeviceId: () => undefined,
  },
}));
vi.mock('@/theme', () => {
  const colors = {
    surface: 'white',
    surfaceElevated: 'white',
    textPrimary: 'black',
    textSecondary: 'gray',
    textTertiary: 'gray',
    border: 'gray',
  };
  return {
    useTheme: () => ({ colors, mode: state.mode }),
    iconSize: { action: 18 },
    iconStroke: { regular: 2 },
    textStyles: {},
    fontWeight: {},
    radius: {},
    spacing: {},
  };
});
import { McpAppCard } from '../session/McpAppCard';
import { MCP_APP_OFFSCREEN_GRACE_MS, McpAppViewsProvider, useMcpAppGraceScope } from '../session/McpAppViews';
import { PluginSessionPage } from '../session/PluginSessionPage';
import { runMemoryPressureReleasers } from '../session/memoryPressureRegistry';
import { __testing as diskCacheTesting } from '../session/mcpAppFileDiskCache';
import { createRemoteMediaDiskCache, type RemoteMediaDiskCacheIO } from '../session/remoteMediaDiskCache';
import { MCP_APP_REMOTE_FILE_MAX_BYTES } from '../session/mcpAppRemoteFiles';
import {
  hasMobilePendingRemoteReadsForDevice,
  resetMobileRemoteReadReplayForTests,
} from '../session/remoteReadReplay';
import type { RemoteSession } from '../session/types';
import { __testing as authOwnerTesting, getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
const doc = {
  viewId: 'view',
  html: '<script>window.app=true</script>',
  csp: "default-src 'none'",
  prefersBorder: true,
  policy: { frameDomains: ['https://frame.example.org'] },
};
const nativeDocument = {
  source: { uri: 'http://127.0.0.1:5002/proxy.html' },
  resourceUrl: 'http://127.0.0.1:5001/resource.html',
  documentUrls: ['http://127.0.0.1:5002/proxy.html', 'http://127.0.0.1:5002/bootstrap',
    'http://127.0.0.1:5001/resource.html', 'http://127.0.0.1:5001/bootstrap'],
  close: async () => {},
};
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let ownerTestCounter = 0;
const render = (children: React.ReactNode) => root.render(<McpAppViewsProvider>{children}</McpAppViewsProvider>);
const changeAppState = (value: string) => {
  state.foreground = value;
  for (const listener of state.appStateListeners) listener(value);
};
const triggerMemoryWarning = () => {
  for (const listener of state.memoryWarningListeners) listener();
};
beforeEach(() => {
  vi.useFakeTimers();
  authOwnerTesting.reset();
  diskCacheTesting.reset();
  resetMobileRemoteReadReplayForTests();
  storage.clear();
  setMobileAuthOwner(`mcp-test-${++ownerTestCounter}`);
  state.random = 0;
  state.keyboardVisible = false;
  state.cardLayout = undefined;
  state.mounts = 0;
  state.webviews = [];
  state.surfaceAvailable = true;
  state.packageNative = false;
  state.foreground = 'active';
  state.appStateListeners.clear();
  state.memoryWarningListeners.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.invoke.mockReset();
  state.cachedSessions = [];
  state.pageActivity = { attention: true };
  state.pageActivityEpoch = 0;
  state.maker.clearSessionAttention.mockClear();
  state.inject.mockReset();
  state.props = {};
  state.mode = 'light';
  state.platform = 'android';
  state.deviceOnline = true;
  state.safeAreaEdges = undefined;
  state.entryStatusEdges = undefined;
  state.prepare.mockReset().mockResolvedValue(nativeDocument);
  state.invoke.mockImplementation(async (_device, _channel, [, input]) =>
    input.op === 'open' ? { ...doc } : input.op === 'poll' ? new Promise(() => {}) : {},
  );
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('binds a served resource origin and gates declared frame navigation', async () => {
  await act(async () =>
    render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />),
  );
  expect(state.props.originWhitelist).toEqual(['*']);
  const allow = state.props.onShouldStartLoadWithRequest;
  expect(allow({ isTopFrame: false, url: 'https://frame.example.org/embed' })).toBe(true);
  expect(allow({ isTopFrame: false, url: 'https://other.example.org/embed' })).toBe(false);
  expect(allow({ isTopFrame: true, url: 'https://frame.example.org/embed' })).toBe(false);
  expect(allow({ isTopFrame: true, url: 'http://127.0.0.1:5002/proxy.html' })).toBe(true);
  expect(allow({ isTopFrame: true, url: 'http://127.0.0.1:5001/resource.html' })).toBe(false);
  expect(allow({ isTopFrame: false, url: 'javascript:alert(1)' })).toBe(false);
  expect(allow({ url: 'about:srcdoc' })).toBe(true);
  expect(allow({ url: 'http://127.0.0.1:5001/resource.html' })).toBe(true);
  expect(allow({ url: 'https://frame.example.org/embed' })).toBe(true);
  expect(allow({ url: 'https://other.example.org/embed' })).toBe(false);
  expect(allow({ url: 'https://frame.example.org.evil.test/embed' })).toBe(false);
  expect(allow({ url: 'file:///private' })).toBe(false);
  expect(allow({ url: 'javascript:alert(1)' })).toBe(false);
  expect(
    allow({
      isTopFrame: true,
      url: 'https://view.cindy-app.invalid/elsewhere',
    }),
  ).toBe(false);
  state.props.onMessage({
    nativeEvent: {
      data: JSON.stringify({
        key: state.prepare.mock.calls[0][1],
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/sandbox-proxy-ready',
        },
      }),
    },
  });
  const script = state.inject.mock.calls[0][0];
  expect(script).not.toContain('<');
  const dispatchEvent = vi.fn();
  new Script(script).runInNewContext({
    window: { dispatchEvent },
    MessageEvent: class {
      data: unknown;
      constructor(_type: string, init: { data: unknown }) {
        this.data = init.data;
      }
    },
  });
  expect(dispatchEvent.mock.calls[0][0].data.params.html).toContain(doc.html);

  const shell = document.implementation.createHTMLDocument();
  const listeners = new Map<string, (event: unknown) => void>();
  const nativePost = vi.fn();
  const proxy = {
    location: { href: state.props.source.uri },
    ReactNativeWebView: { postMessage: nativePost },
    addEventListener: (name: string, listener: (event: unknown) => void) =>
      listeners.set(name, listener),
  };
  const proxyDocument = new DOMParser().parseFromString(mcpAppSandboxDocument(state.prepare.mock.calls[0][1],
    'http://127.0.0.1:5001/resource.html'), 'text/html');
  const proxyScript = proxyDocument.querySelector('script')!.textContent!;
  new Script(proxyScript).runInNewContext({ document: shell, window: proxy, URL });
  listeners.get('message')!({
    source: proxy,
    data: dispatchEvent.mock.calls[0][0].data,
  });
  const appFrame = shell.querySelector('iframe')!;
  expect(appFrame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms');
  expect(appFrame.srcdoc).toBe('');
  expect(appFrame.src).toBe('http://127.0.0.1:5001/resource.html');
  nativePost.mockClear();
  const message = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'write' } };
  listeners.get('message')!({ source: appFrame.contentWindow, origin: 'https://frame.example.org', data: message });
  expect(nativePost).not.toHaveBeenCalled();
  listeners.get('message')!({ source: {}, origin: 'http://127.0.0.1:5001', data: message });
  expect(nativePost).not.toHaveBeenCalled();
  listeners.get('message')!({ source: appFrame.contentWindow, origin: 'http://127.0.0.1:5001', data: message });
  expect(JSON.parse(nativePost.mock.calls[0][0]).message).toEqual(message);
});

it.each([
  ['cindy://session/target?message=anchor', '/sessions/[sessionId]', { sessionId: 'target', deviceId: 'execution-device', deviceIdSource: 'mcp-app', focusClientId: 'anchor' }, false],
  ['cindy://session/target?device=execution-device&message=anchor', '/sessions/[sessionId]', { sessionId: 'target', deviceId: 'execution-device', deviceIdSource: 'mcp-app', focusClientId: 'anchor' }, false],
  ['cindy://settings-link/providers?device=settings-device', '/devices/desktop/[deviceId]', { deviceId: 'settings-device' }, false],
  ['cindy://settings-link/providers?device=settings-device', '/devices/desktop/[deviceId]', { deviceId: 'settings-device' }, true],
] as const)('routes %s on the phone through a polled authorization (%s %j, closed=%s)', async (url, pathname, params, closeBeforeSend) => {
  state.push.mockClear();
  state.cachedSessions = [{ id: 'target', deviceLinkDeviceId: 'old-cache' }];
  const sentSettings = vi.fn();
  let resumeSettings!: () => void;
  let deliver!: (events: unknown[]) => void;
  let sentPoll = false;
  state.invoke.mockImplementation(async (_device, channel, args, options) => {
    if (channel === 'maker:settings:navigate') {
      if (closeBeforeSend) await new Promise<void>(resolve => { resumeSettings = resolve; });
      options?.preSend?.();
      sentSettings();
      return { ok: true, deviceId: 'settings-device' };
    }
    const input = args[1];
    if (input.op === 'open') return { ...doc };
    if (input.op === 'poll') {
      if (sentPoll) return new Promise(() => {});
      sentPoll = true;
      return new Promise(resolve => { deliver = resolve; });
    }
    if (input.op === 'authorize-link') return { authorized: true, validForMs: 30_000 };
    return {};
  });
  await act(async () => render(<McpAppCard deviceId="execution-device" sessionId="task" clientId="card" title="App" />));
  await act(async () => pageMessage('ui/open-link', { url }, 1));
  expect(state.invoke.mock.calls.some(([, , [, input]]) => input?.op === 'open' && input.context?.[MCP_APP_CINDY_LINKS] === true)).toBe(true);
  expect(state.push).not.toHaveBeenCalled();
  await act(async () => deliver([{ seq: 1, openLink: { id: 'link', url } }]));
  if (closeBeforeSend) {
    expect(resumeSettings).toBeTypeOf('function');
    await act(async () => render(null));
    await act(async () => resumeSettings());
    expect(sentSettings).not.toHaveBeenCalled();
    expect(state.push).not.toHaveBeenCalled();
    return;
  }
  expect(state.push).toHaveBeenCalledTimes(1);
  expect(state.push.mock.lastCall?.[0]).toEqual({ pathname, params: expect.objectContaining(params) });
  expect(state.invoke.mock.calls.some(([, , [, input]]) => input?.op === 'link-result' && input.success === true)).toBe(true);
});

it.each(['ios', 'android'])('keeps the %s native viewport fixed while App content resizes', async (platform) => {
  state.platform = platform;
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  const original = container.querySelector('[data-testid="mcp-webview"]');
  const assertInlineViewport = () => expect(state.props).toMatchObject({
    scrollEnabled: false,
    bounces: false,
    automaticallyAdjustContentInsets: false,
    contentInsetAdjustmentBehavior: 'never',
  });
  assertInlineViewport();
  await act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls[0][1],
    message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 480 } },
  }) } }));
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(state.props.style.height).toBe(480);
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(original);
  assertInlineViewport();
});

it('rejects a Desktop-only descriptor without starting a native document or leaving a View open', async () => {
  state.invoke.mockResolvedValueOnce({ viewId: 'view', transport: 'sandbox', prefersBorder: true });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  expect(state.prepare).not.toHaveBeenCalled();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
  expect(container.textContent).toContain('mcpApps.loadFailed');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('mcpApps.loadFailed');
  expect(state.invoke).toHaveBeenCalledWith('device', 'maker:mcp-apps:v1', [
    'task', { op: 'teardown', viewId: 'view', alreadyNotified: false },
  ]);
});

it('closes late native servers without mounting them after the card has left the screen', async () => {
  let prepared!: (value: typeof nativeDocument) => void;
  const close = vi.fn(async () => {});
  state.prepare.mockImplementation(() => new Promise((resolve) => { prepared = resolve; }));
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  expect(state.prepare).toHaveBeenCalledOnce();
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" active={false} />));
  await act(async () => prepared({ ...nativeDocument, close }));
  expect(close).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
});

it.each(['inactive', 'parent-unmount'])('keeps the same live WebView until teardown responds after %s', async (reason) => {
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  const card = (active = true) => <McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" active={active} />;
  await act(async () => render(card()));
  const original = container.querySelector('[data-testid="mcp-webview"]');
  const props = state.props;
  const key = state.prepare.mock.calls[0][1];
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key,
    message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
  state.inject.mockClear();
  await act(async () => render(reason === 'inactive' ? card(false) : null));
  expect(container.querySelector('[data-slot]')).toBeNull();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(original);
  expect(state.mounts).toBe(1);
  expect(close).not.toHaveBeenCalled();
  const dispatchEvent = vi.fn();
  new Script(state.inject.mock.calls[0][0]).runInNewContext({
    window: { dispatchEvent },
    MessageEvent: class { data: unknown; constructor(_type: string, init: any) { this.data = init.data; } },
  });
  const teardown = dispatchEvent.mock.calls[0][0].data;
  expect(teardown.method).toBe('ui/resource-teardown');
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(original);
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key,
    message: { jsonrpc: '2.0', id: teardown.id, result: {} } }) } }));
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
  expect(close).toHaveBeenCalledOnce();
  expect(state.invoke.mock.calls.map(([, , [, input]]) => input).filter((i) => i.op === 'teardown'))
    .toEqual([expect.objectContaining({ alreadyNotified: true })]);
});

it('delivers the final view-state save through device invoke during native close', async () => {
  let deliverPoll!: (events: unknown[]) => void;
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc };
    if (input.op === 'poll') return new Promise((resolve) => { deliverPoll = resolve; });
    return {};
  });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  const props = state.props;
  const key = state.prepare.mock.calls[0][1];
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key,
    message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
  state.inject.mockClear();
  await act(async () => render(null));
  const dispatchEvent = vi.fn();
  new Script(state.inject.mock.calls[0][0]).runInNewContext({
    window: { dispatchEvent },
    MessageEvent: class { data: unknown; constructor(_type: string, init: any) { this.data = init.data; } },
  });
  const teardown = dispatchEvent.mock.calls[0][0].data;
  const save = { jsonrpc: '2.0', id: 'save', method: 'cindy/view-state/set', params: { state: { version: 1, draft: 'latest' } } };
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key, message: save }) } }));
  await act(async () => { await Promise.resolve(); });
  const messageCall = state.invoke.mock.calls.find(([, , [, input]]) => input.op === 'message' && input.message?.id === save.id);
  expect(messageCall?.[2][1]).toMatchObject({ op: 'message', message: save });
  deliverPoll([{ seq: 1, message: { jsonrpc: '2.0', id: save.id, result: {} } }]);
  await act(async () => { await Promise.resolve(); });
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key,
    message: { jsonrpc: '2.0', id: teardown.id, result: {} } }) } }));
  await act(async () => { await vi.advanceTimersByTimeAsync(899); });
  expect(close).toHaveBeenCalledOnce();
  const operations = state.invoke.mock.calls.map(([, , [, input]]) => input.op);
  expect(operations.indexOf('message')).toBeLessThan(operations.indexOf('teardown'));
});

it('delivers teardown and view-state reply immediately for file-enabled plugin cards while file-read is pending', async () => {
  const pollResolvers: Array<(events: unknown[]) => void> = [];
  let resolveFileRead!: (block: unknown) => void;
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc, files: 1 };
    if (input.op === 'poll') return new Promise((resolve) => { pollResolvers.push(resolve); });
    if (input.op === 'file-read') return new Promise((resolve) => { resolveFileRead = resolve; });
    return {};
  });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="Plugin" plugin={{ name: 'Plugin' }} />));
  const props = state.props;
  const key = state.prepare.mock.calls[0][1];
  const extractInjected = () => state.inject.mock.calls.map(([code]) => {
    const dispatchEvent = vi.fn();
    new Script(code).runInNewContext({
      window: { dispatchEvent },
      MessageEvent: class { data: unknown; constructor(_type: string, init: any) { this.data = init.data; } },
    });
    return dispatchEvent.mock.calls[0][0].data;
  });
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key,
    message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
  const token = '00000000-0000-4000-8000-000000000001';
  const fileUrl = `cindy-mcp-app://${doc.viewId}-view/__cindy/files/${token}`;
  const fileResource = {
    type: 'resource_link',
    uri: 'library:note.txt',
    name: 'note.txt',
    _meta: { 'cindy/file': { url: fileUrl, mimeType: 'text/plain', size: 4 } },
  };
  pollResolvers.shift()!([{ seq: 1, message: {
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { content: [fileResource] },
  } }]);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(state.invoke.mock.calls.some(([, , [, input]]) => input.op === 'file-read' && input.token === token)).toBe(true);
  state.inject.mockClear();

  await act(async () => render(null));
  const teardownMessages = extractInjected();
  expect(teardownMessages).toHaveLength(1);
  expect(teardownMessages[0].method).toBe('ui/resource-teardown');
  const teardown = teardownMessages[0];

  const save = { jsonrpc: '2.0', id: 'save-files', method: 'cindy/view-state/set', params: { state: { version: 1, draft: 'flushed' } } };
  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key, message: save }) } }));
  await act(async () => { await Promise.resolve(); });
  state.inject.mockClear();

  pollResolvers.shift()!([
    { seq: 2, message: { jsonrpc: '2.0', id: save.id, result: {} } },
    { seq: 3, message: { jsonrpc: '2.0', id: 'late-file-resp', result: { content: [fileResource] } } },
    { seq: 4, message: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [fileResource] } } },
  ]);
  await act(async () => { await Promise.resolve(); });
  expect(extractInjected()).toEqual([{ jsonrpc: '2.0', id: save.id, result: {} }]);

  await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ key,
    message: { jsonrpc: '2.0', id: teardown.id, result: {} } }) } }));
  expect(close).toHaveBeenCalledOnce();
  expect(state.invoke.mock.calls.map(([, , [, input]]) => input).filter((i) => i.op === 'teardown'))
    .toEqual([expect.objectContaining({ alreadyNotified: true })]);

  state.inject.mockClear();
  resolveFileRead({ offset: 0, size: 4, mimeType: 'text/plain', data: 'dGVzdA==' });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(state.inject).not.toHaveBeenCalled();
});

it('disposes at one second even when App teardown and remote teardown never return', async () => {
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc };
    if (input.op === 'poll' || input.op === 'teardown') return new Promise(() => {});
    return {};
  });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  await act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls[0][1], message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' },
  }) } }));
  await act(async () => render(null));
  await act(async () => { await vi.advanceTimersByTimeAsync(999); });
  expect(container.querySelector('[data-testid="mcp-webview"]')).not.toBeNull();
  expect(close).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
  expect(close).toHaveBeenCalledOnce();
});

it('reuses a measured height on remount without mixing device, task, or card keys', async () => {
  const size = (height: number) => act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls.at(-1)![1],
    message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height } },
  }) } }));
  const renderCard = (deviceId: string, sessionId: string, clientId: string) =>
    render(<McpAppCard deviceId={deviceId} sessionId={sessionId} clientId={clientId} title="App" />);
  await act(async () => renderCard('device-a', 'task-a', 'card-a'));
  await size(640);
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(state.props.style.height).toBe(640);
  await act(async () => render(null));
  await act(async () => renderCard('device-a', 'task-a', 'card-a'));
  expect(state.props.style.height).toBe(640);
  await act(async () => renderCard('device-b', 'task-a', 'card-a'));
  expect(state.props.style.height).toBe(320);
  await act(async () => renderCard('device-a', 'task-b', 'card-a'));
  expect(state.props.style.height).toBe(320);
  await act(async () => renderCard('device-a', 'task-a', 'card-b'));
  expect(state.props.style.height).toBe(320);
});

function pageMessage(method: string, params?: Record<string, unknown>, id?: number) {
  state.props.onMessage({ nativeEvent: { data: JSON.stringify({ key: state.prepare.mock.calls.at(-1)![1],
    message: { jsonrpc: '2.0', method, params, id } }) } });
}
const heightStorageKey = () => 'cindy.mobile.mcpAppHeights.v1.' + getMobileAuthOwner().accountKey;

it('returns to the declared height when a reopened card rotates before measurement', async () => {
  const card = <McpAppCard deviceId="dev" sessionId="task" clientId="rotate" title="App" initialHeight={240} />;
  await act(async () => render(card));
  await act(async () => pageMessage('ui/notifications/size-changed', { height: 640 }));
  await act(() => vi.advanceTimersByTimeAsync(500));
  await act(async () => render(null));
  await act(async () => render(card));
  expect(state.props.style.height).toBe(640);
  await act(async () => state.cardLayout!({ nativeEvent: { layout: { width: 760 } } }));
  expect(state.props.style.height).toBe(240);
});

it('fits a tall iOS resource measured in CSS pixels into a fractional-width card', async () => {
  state.platform = 'ios';
  await act(async () => render(<McpAppCard deviceId="dev" sessionId="task" clientId="fractional" title="App" />));
  const measure = async (width: number, height: number) => {
    await act(async () => pageMessage('ui/notifications/size-changed', { width, height }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    return state.props.style.height;
  };
  await act(async () => state.cardLayout!({ nativeEvent: { layout: { width: 369 + 1 / 3 } } }));
  expect(await measure(369, 4040)).toBe(4044);
  expect(await measure(369, 6300)).toBe(5000);
  await act(async () => state.cardLayout!({ nativeEvent: { layout: { width: 700 } } }));
  expect(await measure(369, 4040)).toBe(4040);
  expect(await measure(700, 4040)).toBe(4040);
});

it('persists a live card measurement after a slow account read without writing into the next account', async () => {
  let loaded!: (value: string | null) => void;
  const read = vi.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
  try {
    setMobileAuthOwner('slow-height-read');
    const first = heightStorageKey();
    await act(async () => render(<McpAppCard deviceId="dev" sessionId="task" clientId="slow" title="App" />));
    expect(state.prepare).toHaveBeenCalledOnce();
    await act(async () => pageMessage('ui/notifications/size-changed', { height: 460 }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(state.props.style.height).toBe(460);
    const previous = [JSON.stringify(['dev', 'task', 'older']), 380, 510];
    const cardKey = JSON.stringify(['dev', 'task', 'slow']);
    await act(async () => loaded(JSON.stringify([previous, [cardKey, 380, 350]])));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(JSON.parse(await AsyncStorage.getItem(first) ?? '[]')).toEqual([previous, [cardKey, 380, 460]]);
    await act(async () => pageMessage('ui/notifications/size-changed', { height: 610 }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(JSON.parse(await AsyncStorage.getItem(first) ?? '[]')).toContainEqual([JSON.stringify(['dev', 'task', 'slow']), 380, 610]);

    await act(async () => setMobileAuthOwner('other-height-account'));
    await act(async () => pageMessage('ui/notifications/size-changed', { height: 720 }));
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(await AsyncStorage.getItem(heightStorageKey())).toBeNull();
    expect(state.prepare).toHaveBeenCalledOnce();
  } finally { read.mockRestore(); }
});

it('displays a keyboard-time measurement without storing it when the static fallback settles', async () => {
  await act(async () => render(<McpAppCard deviceId="dev" sessionId="task" clientId="keyboard" title="App" />));
  state.keyboardVisible = true;
  await act(async () => pageMessage('ui/notifications/size-changed', { height: 710 }));
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(state.props.style.height).toBe(710);
  await act(async () => pageMessage('ui/notifications/size-changed', { height: 740 }));
  state.keyboardVisible = false;
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(state.props.style.height).toBe(740);
  expect(await AsyncStorage.getItem(heightStorageKey())).toBeNull();

  state.keyboardVisible = true;
  await act(async () => {
    for (let i = 0; i < 8; i++) pageMessage('ui/notifications/size-changed', { height: i % 2 ? 700 : 500 });
  });
  state.keyboardVisible = false;
  await act(async () => pageMessage('ui/notifications/size-changed', { height: 640 }));
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(state.props.style.height).toBe(640);
  expect(JSON.parse(await AsyncStorage.getItem(heightStorageKey()) ?? '[]')).toContainEqual([JSON.stringify(['dev', 'task', 'keyboard']), 380, 640]);
});

it('adopts new heights after a second initialize without replaying the tool result', async () => {
  let deliver!: (events: unknown[]) => void;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) =>
    input.op === 'open' ? doc : input.op === 'poll' ? new Promise(resolve => { deliver = resolve; }) : {});
  await act(async () => render(<McpAppCard deviceId="dev" sessionId="task" clientId="reinit" title="App" />));
  await act(async () => {
    pageMessage('ui/notifications/sandbox-proxy-ready');
    pageMessage('ui/initialize', {}, 1);
    pageMessage('ui/notifications/initialized');
    deliver([{ seq: 1, message: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [] } } }]);
  });
  await act(async () => pageMessage('ui/notifications/size-changed', { height: 420 }));
  expect(state.props.style.height).toBe(420);
  await act(async () => {
    pageMessage('ui/initialize', {}, 2);
    pageMessage('ui/notifications/size-changed', { height: 180 });
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(state.props.style.height).toBe(420);
  await act(async () => {
    pageMessage('ui/notifications/initialized');
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(state.props.style.height).toBe(420);
  await act(async () => {
    pageMessage('ui/notifications/size-changed', { height: 550 });
  });
  expect(state.props.style.height).toBe(550);
});

it('evicts the oldest height after the bounded cache fills', async () => {
  await act(async () => render(<>{Array.from({ length: 101 }, (_, index) =>
    <McpAppCard key={index} deviceId="device" sessionId="task" clientId={`card-${index}`} title="App" />)}</>));
  await act(async () => {
    for (let index = 0; index < 101; index++) state.webviews[index].onMessage({ nativeEvent: { data: JSON.stringify({
      key: state.prepare.mock.calls[index][1],
      message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 400 + index } },
    }) } });
  });
  await act(() => vi.advanceTimersByTimeAsync(500));
  await act(async () => render(null));
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card-0" title="App" />));
  expect(state.props.style.height).toBe(320);
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card-1" title="App" />));
  expect(state.props.style.height).toBe(401);
});

it('does not reuse a previous account height', async () => {
  const size = (height: number) => act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls.at(-1)![1],
    message: { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height } },
  }) } }));
  setMobileAuthOwner('account-a');
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  await size(720);
  await act(async () => render(null));
  setMobileAuthOwner('account-b');
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  expect(state.props.style.height).toBe(320);
});

it('retains the live iOS card and its draft through a transient inactive state', async () => {
  state.platform = 'ios';
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  const webview = container.querySelector('[data-testid="mcp-webview"]')!;
  const slot = container.querySelector('[data-slot]');
  expect(slot).not.toBeNull();
  const draft = document.createElement('input');
  webview.append(draft);
  draft.value = 'unsaved draft';

  await act(async () => changeAppState('inactive'));
  expect(container.querySelector('[data-slot]')).toBe(slot);
  await act(async () => changeAppState('active'));
  expect(container.querySelector('[data-testid="mcp-webview"] input')).toBe(draft);
  expect(draft.value).toBe('unsaved draft');
  expect(close).not.toHaveBeenCalled();
  const ops = state.invoke.mock.calls.map(([, , [, input]]) => input.op);
  expect(ops.filter((op) => op === 'open' || op === 'teardown')).toEqual(['open']);
});

it('reopens a fresh View after background shutdown without replaying App tools', async () => {
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  const original = container.querySelector('[data-host]')?.getAttribute('data-host');
  await act(async () => changeAppState('background'));
  expect(container.querySelector('[data-slot]')).toBeNull();
  expect(close).toHaveBeenCalledOnce();
  await act(async () => changeAppState('inactive'));
  expect(container.querySelector('[data-slot]')).toBeNull();
  await act(async () => changeAppState('active'));
  expect(container.querySelector('[data-host]')?.getAttribute('data-host')).not.toBe(original);
  const ops = state.invoke.mock.calls.map(([, , [, input]]) => input.op);
  expect(ops.filter((op) => op === 'open')).toHaveLength(2);
  expect(ops).not.toContain('message');
});

it.each(['light', 'dark'])('keeps saved text and requests a phone update on old binaries in %s mode', async (mode) => {
  state.mode = mode;
  state.surfaceAvailable = false;
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" fallbackText="Saved text" />));
  expect(container.textContent).toContain('mcpApps.mobileUpdateRequired');
  expect(container.textContent).toContain('Saved text');
  expect(container.textContent).not.toContain('mcpApps.retry');
  expect(state.invoke).not.toHaveBeenCalled();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
});

it('only accepts the WebView update notice from the bound native proxy and closes the card', async () => {
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" fallbackText="Saved text" />));
  const notice = (key: string) => act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key, message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-webview-update-required' },
  }) } }));
  await notice('wrong-view-key');
  expect(container.textContent).not.toContain('mcpApps.webViewUpdateRequired');
  expect(close).not.toHaveBeenCalled();
  await notice(state.prepare.mock.calls[0][1]);
  expect(container.textContent).toContain('mcpApps.webViewUpdateRequired');
  expect(container.textContent).toContain('Saved text');
  expect(container.querySelector('[data-slot]')).toBeNull();
  expect(close).toHaveBeenCalledOnce();
});

it('hosts four independently bound visible cards without sharing bridge keys', async () => {
  await act(async () => render(<>{Array.from({ length: 4 }, (_, index) =>
    <McpAppCard key={index} deviceId="device" sessionId="task" clientId={String(index)} title="App" />)}</>));
  expect(container.querySelectorAll('[data-host]')).toHaveLength(4);
  expect(container.querySelectorAll('[data-slot]')).toHaveLength(4);
  expect(state.prepare).toHaveBeenCalledTimes(4);
  expect(new Set(state.prepare.mock.calls.map(([, key]) => key)).size).toBe(4);
});

it('releases offscreen Views, stops polling and reopens only the newly visible card', async () => {
  const polls = new Map<string, (events: unknown[]) => void>();
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc, viewId: input.clientId };
    if (input.op === 'poll') return new Promise((resolve) => polls.set(input.viewId, resolve));
    return {};
  });
  const renderCards = (visible: number) =>
    render(
      <>
        {Array.from({ length: 6 }, (_, index) => (
          <McpAppCard
            key={index}
            deviceId="device"
            sessionId="task"
            clientId={`card-${index}`}
            title="App"
            active={index === visible}
          />
        ))}
      </>,
    );
  const inputs = (op: string) =>
    state.invoke.mock.calls.map(([, , [, input]]) => input).filter((input) => input.op === op);
  await act(async () => renderCards(-1));
  expect(state.invoke).not.toHaveBeenCalled();
  expect(container.querySelectorAll('[data-testid="mcp-webview"]')).toHaveLength(0);

  await act(async () => renderCards(0));
  expect(inputs('open').map((input) => input.clientId)).toEqual(['card-0']);
  expect(container.querySelectorAll('[data-testid="mcp-webview"]')).toHaveLength(1);
  await act(async () => renderCards(5));
  expect(inputs('teardown')).toEqual([expect.objectContaining({ viewId: 'card-0' })]);
  expect(inputs('open').map((input) => input.clientId)).toEqual(['card-0', 'card-5']);
  expect(container.querySelectorAll('[data-testid="mcp-webview"]')).toHaveLength(1);

  state.inject.mockClear();
  await act(async () =>
    polls.get('card-0')!([{ seq: 1, message: { jsonrpc: '2.0', method: 'old' } }]),
  );
  expect(state.inject).not.toHaveBeenCalled();
  expect(inputs('poll').filter((input) => input.viewId === 'card-0')).toHaveLength(1);
  await act(async () => renderCards(0));
  expect(inputs('teardown').map((input) => input.viewId)).toEqual(['card-0', 'card-5']);
  expect(inputs('open').map((input) => input.clientId)).toEqual(['card-0', 'card-5', 'card-0']);
});

it('cancels an offscreen pending open and disposes its late View without mounting it', async () => {
  let finishOpen!: (document: typeof doc) => void;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) =>
    input.op === 'open'
      ? new Promise((resolve) => {
          finishOpen = resolve;
        })
      : {},
  );
  const renderCard = (active: boolean) =>
    render(
      <McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" active={active} />,
    );
  await act(async () => renderCard(true));
  const opening = state.invoke.mock.calls[0][2][1];
  await act(async () => renderCard(false));
  expect(state.invoke).toHaveBeenCalledWith('device', 'maker:mcp-apps:v1', [
    'task',
    { op: 'cancel-open', openId: opening.openId },
  ]);
  await act(async () => finishOpen({ ...doc }));
  expect(state.invoke).toHaveBeenCalledWith('device', 'maker:mcp-apps:v1', [
    'task',
    { op: 'teardown', viewId: 'view' },
  ]);
  expect(container.querySelectorAll('[data-testid="mcp-webview"]')).toHaveLength(0);
  expect(state.invoke.mock.calls.map(([, , [, input]]) => input.op)).toEqual([
    'open',
    'cancel-open',
    'teardown',
  ]);
});

it('opens a shared plugin task on its provider and exposes readiness only after initialization', async () => {
  const deviceId = sharedTaskHostPeer('shared-page', 'provider');
  const onPageReady = vi.fn();
  state.invoke.mockImplementation(async (_device, _channel, [, input]) =>
    input.op === 'open-session' ? doc : input.op === 'poll' ? new Promise(() => {}) : {});
  await act(async () => render(<McpAppCard pageSession deviceId={deviceId} sessionId="page-task"
    clientId="session-page" title="Page" onPageReady={onPageReady} />));
  expect(state.invoke.mock.calls[0].slice(0, 2)).toEqual([deviceId, 'maker:mcp-apps:v1']);
  expect(state.invoke.mock.calls[0][2]).toEqual(['page-task', expect.objectContaining({ op: 'open-session' })]);
  expect(onPageReady).not.toHaveBeenCalledWith(true);
  await act(async () => {
    pageMessage('ui/notifications/sandbox-proxy-ready');
    pageMessage('ui/initialize', {}, 1);
    pageMessage('ui/notifications/initialized');
  });
  expect(state.props.scrollEnabled).toBe(true);
  expect(onPageReady).toHaveBeenLastCalledWith(true);
  await act(async () => render(null));
  expect(onPageReady).toHaveBeenLastCalledWith(false);
});

it.each([undefined, 'document-load'] as const)('uses the bound native Session readiness mode %s', async (readyWhen) => {
  const onPageReady = vi.fn();
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open-session') return { ...doc, readyWhen };
    if (input.op === 'poll') return new Promise(() => {});
    if (input.op === 'message' && input.message.method === 'ui/initialize') throw new Error('MCP_APP_INITIALIZATION_FAILED');
    return {};
  });
  await act(async () => render(<McpAppCard pageSession deviceId="provider" sessionId="page-task"
    clientId="session-page" title="Page" onPageReady={onPageReady} />));
  await act(async () => {
    pageMessage('ui/notifications/sandbox-proxy-ready');
    pageMessage('ui/notifications/sandbox-resource-loaded');
  });
  if (readyWhen) {
    expect(onPageReady).toHaveBeenLastCalledWith(true);
    await act(() => vi.advanceTimersByTimeAsync(45_000));
    expect(onPageReady).toHaveBeenLastCalledWith(true);
  } else {
    await act(() => vi.advanceTimersByTimeAsync(370));
    await act(async () => pageMessage('ui/initialize', {}, 1));
    expect(container.textContent).toContain('mcpApps.loadFailed');
    expect(onPageReady).not.toHaveBeenCalledWith(true);
  }
});

it.each(['success', 'background', 'permanent', 'unresponsive'] as const)('settles the eligible receipt for a loaded static Session (%s)', async outcome => {
  state.invoke.mockImplementation(async (_device, _channel, [id, input]) => {
    if (input.op === 'open-session') return id === 'static'
      ? { ...doc, viewId: id, readyWhen: 'document-load' } : { ...doc, viewId: id };
    if (input.op === 'poll') return new Promise(() => {});
    if (input.op === 'message' && input.message.method === 'ui/initialize') throw new Error('MCP_APP_INITIALIZATION_FAILED');
    return {};
  });
  const page = (id: string) => <PluginSessionPage key={id} deviceId="provider"
    session={{ id, title: id, source: 'plugin-page',
      pluginSession: { instanceId: 'provider-plugin', name: 'Provider identity' } } as RemoteSession} />;
  const load = () => {
    pageMessage('ui/notifications/sandbox-proxy-ready');
    pageMessage('ui/notifications/sandbox-resource-loaded');
  };
  await act(async () => render(page('static')));
  await act(async () => load());
  await act(async () => changeAppState('background'));
  await act(() => vi.advanceTimersByTimeAsync(1_200));
  expect(state.maker.clearSessionAttention).not.toHaveBeenCalled();
  await act(async () => changeAppState('active'));
  await act(async () => load());
  if (outcome === 'background') state.maker.clearSessionAttention.mockRejectedValueOnce(new Error('DEVICE_LINK_TIMEOUT'));
  let reject!: (error: Error) => void;
  if (outcome === 'permanent' || outcome === 'unresponsive') state.maker.clearSessionAttention.mockImplementationOnce(
    () => new Promise((_resolve, fail) => { reject = fail; }),
  );
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(state.maker.clearSessionAttention).toHaveBeenCalledExactlyOnceWith('static', 'passive');
  expect(container.textContent).not.toContain('Provider identity');
  if (outcome === 'unresponsive') {
    expect(state.pageActivity.attention).toBe(false);
    await act(async () => reject(new Error('[DEVICE_UNRESPONSIVE] circuit open')));
    expect(state.pageActivity.attention).toBe(false);
    expect(hasMobilePendingRemoteReadsForDevice('provider')).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(state.maker.clearSessionAttention).toHaveBeenCalledTimes(1);
    return;
  }
  if (outcome === 'permanent') {
    expect(state.pageActivity.attention).toBe(false);
    await act(async () => reject(new Error('PERMISSION_DENIED')));
    expect(state.pageActivity.attention).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(state.maker.clearSessionAttention).toHaveBeenCalledTimes(1);
    await act(async () => {
      state.pageActivityEpoch++;
      state.pageActivity = { attention: true };
      for (const listener of state.pageActivityListeners) listener();
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(state.maker.clearSessionAttention).toHaveBeenCalledTimes(2);
    return;
  }
  if (outcome === 'background') {
    await act(async () => changeAppState('background'));
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(state.maker.clearSessionAttention.mock.calls).toEqual([['static', 'passive'], ['static', 'passive']]);
    return;
  }

  const oldMessage = state.props.onMessage;
  const oldKey = state.prepare.mock.calls.at(-1)![1];
  await act(async () => render(page('interactive')));
  await act(async () => {
    oldMessage({ nativeEvent: { data: JSON.stringify({ key: oldKey,
      message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded' } }) } });
    load();
  });
  await act(() => vi.advanceTimersByTimeAsync(370));
  await act(async () => pageMessage('ui/initialize', {}, 1));
  expect(container.textContent).toContain('mcpApps.loadFailed');
  expect(state.maker.clearSessionAttention).toHaveBeenCalledExactlyOnceWith('static', 'passive');
});

it('retains the live plugin page View through a transient inactive state', async () => {
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open-session') return { ...doc, viewId: 'static', readyWhen: 'document-load' };
    if (input.op === 'poll') return new Promise(() => {});
    return {};
  });
  await act(async () => render(<PluginSessionPage deviceId="provider"
    session={{ id: 'static', title: 'static', source: 'plugin-page',
      pluginSession: { instanceId: 'provider-plugin', name: 'Provider identity' } } as RemoteSession} />));
  await act(async () => {
    pageMessage('ui/notifications/sandbox-proxy-ready');
    pageMessage('ui/notifications/sandbox-resource-loaded');
  });
  const slot = container.querySelector('[data-slot]');
  const webview = container.querySelector('[data-testid="mcp-webview"]');
  expect(slot).not.toBeNull();
  expect(webview).not.toBeNull();

  await act(async () => changeAppState('inactive'));
  expect(container.querySelector('[data-slot]')).toBe(slot);
  await act(async () => changeAppState('active'));
  expect(container.querySelector('[data-slot]')).toBe(slot);
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(webview);
  expect(state.mounts).toBe(1);
  expect(close).not.toHaveBeenCalled();
  const ops = state.invoke.mock.calls.map(([, , [, input]]) => input.op);
  expect(ops.filter((op) => op === 'open-session' || op === 'teardown')).toEqual(['open-session']);
});

it('closes the plugin page View on background and opens a fresh one on return', async () => {
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open-session') return { ...doc, viewId: 'static' };
    if (input.op === 'poll') return new Promise(() => {});
    return {};
  });
  await act(async () => render(<PluginSessionPage deviceId="provider"
    session={{ id: 'static', title: 'static', source: 'plugin-page' } as RemoteSession} />));
  const slot = container.querySelector('[data-slot]');
  const webview = container.querySelector('[data-testid="mcp-webview"]');
  expect(slot).not.toBeNull();
  expect(webview).not.toBeNull();

  await act(async () => changeAppState('background'));
  expect(container.querySelector('[data-slot]')).toBeNull();
  expect(close).toHaveBeenCalledOnce();
  await act(async () => changeAppState('active'));
  expect(container.querySelector('[data-slot]')).not.toBeNull();
  expect(container.querySelector('[data-slot]')).not.toBe(slot);
  expect(container.querySelector('[data-testid="mcp-webview"]')).not.toBe(webview);
  const ops = state.invoke.mock.calls.map(([, , [, input]]) => input.op);
  expect(ops.filter((op) => op === 'open-session' || op === 'teardown')).toEqual(['open-session', 'teardown', 'open-session']);
});

it.each([
  ['ios', false], ['ios', true], ['android', false], ['android', true],
])('keeps back and the correct task actions on %s (guest=%s)', async (platform, guest) => {
  state.platform = platform;
  const deviceId = guest ? sharedTaskHostPeer('shared-task', 'provider') : 'provider';
  state.back.mockClear();
  state.push.mockClear();
  state.showSessionOptions.mockClear();
  state.taskAction.mockClear();
  await act(async () => render(<PluginSessionPage deviceId={deviceId}
    session={{ id: 'page-task', title: 'Checks', source: 'plugin-page' } as RemoteSession} />));
  const button = (text: string) => [...container.querySelectorAll('button')].find(item => item.textContent === text);
  await act(async () => button('Back')!.click());
  expect(state.back).toHaveBeenCalledOnce();
  await act(async () => button('session.menu.details')!.click());
  expect(state.showSessionOptions).toHaveBeenCalledExactlyOnceWith('page-task', deviceId);
  if (guest) expect(button('Archive')).toBeUndefined();
  else {
    await act(async () => button('Archive')!.click());
    expect(state.taskAction).toHaveBeenCalledExactlyOnceWith('archive');
    await act(async () => button('Finish dismissal')!.click());
    await act(async () => button('session.menu.details')!.click());
  }
  await act(async () => button('Sharing')!.click());
  expect(state.push).not.toHaveBeenCalled();
  await act(async () => button('Finish dismissal')!.click());
  expect(state.push).toHaveBeenCalledExactlyOnceWith({
    pathname: '/shared-session', params: { sessionId: 'page-task', deviceId },
  });
});

it.each([
  ['android', undefined],
  ['ios', ['left', 'right', 'bottom']],
] as const)('wraps PluginSessionPage in SafeAreaView with simpleScreenSafeAreaEdges on %s and avoids nested offline insets', async (platform, expectedEdges) => {
  state.platform = platform;
  await act(async () => render(<PluginSessionPage deviceId="provider"
    session={{ id: 'page-task', title: 'Demo Planner', source: 'plugin-page', pinnedAt: '2026-12-31T00:00:00.000Z' } as RemoteSession} />));
  const safeArea = container.querySelector('[data-safe-area-edges]');
  expect(safeArea).not.toBeNull();
  expect(state.safeAreaEdges).toEqual(expectedEdges);
  expect(safeArea?.querySelector('header')?.textContent).toContain('Demo Planner');

  state.deviceOnline = false;
  await act(async () => render(<PluginSessionPage deviceId="provider"
    session={{ id: 'page-task', title: 'Demo Planner', source: 'plugin-page', pinnedAt: '2026-12-31T00:00:00.000Z' } as RemoteSession} />));
  const offline = container.querySelector('[data-testid="session-entry-status"]');
  expect(offline).not.toBeNull();
  expect(state.entryStatusEdges).toEqual([]);
});

it.each(['Disabled', 'Uninstalled'])('shows the specific provider status (%s) without marking the page ready', async stateName => {
  const onPageReady = vi.fn();
  const onManagePlugin = vi.fn();
  state.invoke.mockRejectedValue(new Error(`MCP_APP_PLUGIN_${stateName.toUpperCase()}`));
  await act(async () => render(<McpAppCard pageSession deviceId="provider" sessionId="page-task"
    clientId="session-page" title="Page" onPageReady={onPageReady} onManagePlugin={onManagePlugin} />));
  expect(container.textContent).toContain(`mcpApps.session${stateName}`);
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
  expect(onPageReady).not.toHaveBeenCalledWith(true);
  const manage = [...container.querySelectorAll('button')].find(button => button.textContent === 'mcpApps.sessionPluginDetails');
  expect(manage).toBeDefined();
  await act(async () => manage!.click());
  expect(onManagePlugin).toHaveBeenCalledOnce();
});

it.each(['light', 'dark'])('renders read-only guest history without invoking the Host in %s mode', async (mode) => {
  state.mode = mode;
  const deviceId = sharedTaskHostPeer('shared-task', 'host-device');
  await act(async () => render(<McpAppCard deviceId={deviceId} sessionId="task" clientId="card"
    title="Saved form" fallbackText="Saved result <script>window.attack=true</script>" />));
  expect(container.textContent).toContain('Saved form');
  expect(container.textContent).toContain('Saved result <script>window.attack=true</script>');
  expect(container.textContent).toContain('mcpApps.sharedTaskReadOnly');
  expect(container.textContent).not.toContain('mcpApps.loadFailed');
  expect(container.querySelector('[data-testid="mcp-webview"], button, script')).toBeNull();
  expect(state.invoke).not.toHaveBeenCalled();
  expect(state.inject).not.toHaveBeenCalled();
  await act(async () => render(<McpAppCard deviceId={deviceId} sessionId="task" clientId="pending" title="Pending form" />));
  expect(container.textContent).toContain('Pending form');
  expect(container.textContent).toContain('mcpApps.sharedTaskReadOnly');
});

it.each(['light', 'dark'])('keeps saved text readable after App failures and retry in %s mode', async (mode) => {
  state.mode = mode;
  state.invoke.mockRejectedValueOnce(new Error('MCP_APP_SERVER_CHANGED'));
  const saved = 'Saved result\n<script>window.attack=true</script>';
  await act(async () => render(
    <McpAppCard deviceId="device" sessionId="task" clientId="card" title="Saved form" fallbackText={saved} />,
  ));
  expect(container.textContent).toContain(saved);
  expect(container.textContent).toContain('mcpApps.loadFailed');
  expect(container.querySelector('[data-testid="mcp-webview"], script')).toBeNull();
  await act(async () => container.querySelector('button')!.click());
  expect(container.textContent).not.toContain(saved);
  expect(container.querySelector('[data-testid="mcp-webview"]')).not.toBeNull();
  await act(async () => state.props.onError());
  expect(container.textContent).toContain(saved);
  expect(container.querySelector('[data-testid="mcp-webview"], script')).toBeNull();
});

it.each(['cindy-media://blobs/file.png', 'library:reports/one.pdf', 'handoff:00000000-0000-4000-8000-000000000000', 'https://example.org/image.png'])(
  'only downgrades execution-computer file references (%s)', async (uri) => {
    let delivered = false;
    state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
      if (input.op === 'open') return { ...doc };
      if (input.op === 'poll') {
        if (delivered) return new Promise(() => {});
        delivered = true;
        return [{ seq: 1, message: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {
          content: [{ type: 'resource_link', uri, name: 'file' }],
        } } }];
      }
      return {};
    });
    await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" fallbackText="Saved text" />));
    await act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({ key: state.prepare.mock.calls[0][1],
      message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
    const local = !uri.startsWith('https:');
    expect(container.textContent?.includes('mcpApps.filesOnExecutionComputer')).toBe(local);
    expect(container.textContent?.includes('Saved text')).toBe(local);
    expect(container.textContent).not.toContain('mcpApps.loadFailed');
    expect(container.querySelector('button')).toBeNull();
    expect(state.inject.mock.calls.some(([script]) => script.includes(uri))).toBe(!local);
    expect(container.querySelector('[data-slot]') === null).toBe(local);
  },
);
it.each([false, true])('delivers granted plugin files as data URLs (first read fails: %s)', async firstReadFails => {
  const token = '00000000-0000-4000-8000-000000000001';
  const url = `cindy-mcp-app://${doc.viewId}-view/__cindy/files/${token}`;
  const read = vi.fn(async () => ({ offset: 0, size: 3, mimeType: 'image/png', data: 'AQID' }));
  if (firstReadFails) read.mockRejectedValueOnce(new Error('MCP_APP_FILE_NOT_AUTHORIZED'));
  let delivered = false;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc, files: 1 };
    if (input.op === 'file-read') return read();
    if (input.op === 'poll') {
      if (delivered) return new Promise(() => {});
      delivered = true;
      return (firstReadFails ? [1, 2] : [1]).map(seq => ({ seq, message: {
        jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [
          { type: 'text', text: 'File summary' },
          { type: 'resource_link', uri: 'library:a.png', name: 'a', _meta: { 'cindy/file': { url, mimeType: 'image/png', size: 3 } } },
        ] },
      } }));
    }
    return {};
  });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="Plugin"
    plugin={{ name: 'Plugin' }} fallbackText="Saved text" />));
  await act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({ key: state.prepare.mock.calls[0][1],
    message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
  const summaries = () => state.inject.mock.calls.filter(([script]) => script.includes('File summary'));
  await vi.waitFor(() => expect(summaries()).toHaveLength(firstReadFails ? 2 : 1));
  if (firstReadFails) expect(summaries()[0][0]).not.toContain('cindy/file');
  expect(summaries().at(-1)![0]).toContain('data:image/png;base64,AQID');
  expect(read).toHaveBeenCalledTimes(firstReadFails ? 2 : 1);
  const calls = state.invoke.mock.calls.map(call => call[2][1] as Record<string, unknown>);
  expect(calls.find(input => input.op === 'open')).toMatchObject({ files: 1 });
  expect(calls.find(input => input.op === 'file-read')).toEqual({ op: 'file-read', viewId: doc.viewId, token, offset: 0 });
  expect(state.inject.mock.calls.some(([script]) => script.includes(url))).toBe(false);
  expect(container.textContent).not.toContain('mcpApps.filesOnExecutionComputer');
});

it.each([
  ['MCP_APP_FILES_LOCAL_ONLY', 'mcpApps.filesOnExecutionComputer'],
  ['[PRECONDITION_FAILED] MCP_APP_FILES_LOCAL_ONLY', 'mcpApps.filesOnExecutionComputer'],
  ['[PRECONDITION_FAILED] MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY', 'mcpApps.openOnPluginComputer'],
])('keeps the saved summary on an execution-computer-only refusal (%s)', async (message, key) => {
  state.invoke.mockRejectedValueOnce(new Error(message));
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" fallbackText="Report" />));
  expect(container.textContent).toContain(key);
  expect(container.textContent).toContain('Report');
  expect(container.querySelector('button, [data-testid="mcp-webview"]')).toBeNull();
});

it('bypasses result caching only for mobile App open and poll', async () => {
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
  for (const op of ['open', 'poll']) {
    const call = state.invoke.mock.calls.find(([, , [, input]]) => input.op === op)!;
    expect(call).toBeDefined();
    expect(call[3]).toEqual(op === 'open' ? { noResultCache: true, preSend: expect.any(Function) } : { noResultCache: true });
    expect(call[2][1]).not.toHaveProperty('noResultCache');
  }
  await act(async () => render(null));
  const teardown = state.invoke.mock.calls.find(([, , [, input]]) => input.op === 'teardown')!;
  expect(teardown).toBeDefined();
  expect(teardown[3]).toBeUndefined();
});

it('restores a warm SDK on the phone without forwarding its cache hash into page context', async () => {
  const sdk = { source: 'export const phoneApp = 1;' };
  const hash = createHash('sha256').update(JSON.stringify([sdk.source, null, null])).digest('hex');
  let opens = 0;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return ++opens === 1 ? { ...doc, sdk } : { ...doc, viewId: 'second', sdkRef: hash };
    return input.op === 'poll' ? new Promise(() => {}) : {};
  });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="one" title="App" />));
  await act(async () => render(null));
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="two" title="App" />));
  const input = state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'open').at(-1)![2][1];
  expect(input.sdkCacheHashes).toEqual([hash]);
  expect(input.context).not.toHaveProperty('sdkCacheHashes');
  expect(state.prepare.mock.calls.at(-1)![0].sdk).toEqual(sdk);
});

it('restores an unchanged page on the phone without downloading it again', async () => {
  const html = '<p>Mivo</p>'.padEnd(20_000, ' ');
  const hash = createHash('sha256').update(html).digest('hex');
  let opens = 0;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return ++opens === 1 ? { ...doc, html } : { ...doc, viewId: 'second', html: '', htmlRef: hash };
    return input.op === 'poll' ? new Promise(() => {}) : {};
  });
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="page-one" title="App" />));
  await act(async () => render(null));
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="page-two" title="App" />));
  const input = state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'open').at(-1)![2][1];
  expect(input.htmlCacheHashes).toEqual([hash]);
  expect(input.context).not.toHaveProperty('htmlCacheHashes');
  expect(state.prepare.mock.calls.at(-1)![0]).toMatchObject({ viewId: 'second', html });
});

it('keeps an unmeasured card compact with a loading status, then grows to the page', async () => {
  const frameHeight = () => container.querySelector('[data-slot]')!.parentElement!.getAttribute('data-height');
  const send = (message: Record<string, unknown>) => act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({
    key: state.prepare.mock.calls.at(-1)![1], message: { jsonrpc: '2.0', ...message },
  }) } }));
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="compact" title="App" />));
  expect(container.textContent).toContain('mcpApps.loading');
  expect(frameHeight()).toBe('80');
  expect(state.props.style.height).toBe(320);
  await send({ method: 'ui/notifications/initialized' });
  expect(container.textContent).not.toContain('mcpApps.loading');
  expect(frameHeight()).toBe('80');
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(frameHeight()).toBe('320');

  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="declared" title="App" initialHeight={240} />));
  expect(container.textContent).toContain('mcpApps.loading');
  expect(frameHeight()).toBe('240');
});

it('adopts a remembered height that finishes loading after the card opened', async () => {
  const frameHeight = () => container.querySelector('[data-slot]')!.parentElement!.getAttribute('data-height');
  let loaded!: (value: string | null) => void;
  const read = vi.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
  try {
    setMobileAuthOwner('late-height-read');
    await act(async () => render(<McpAppCard deviceId="dev" sessionId="task" clientId="late" title="App" />));
    await act(async () => state.cardLayout!({ nativeEvent: { layout: { width: 380 } } }));
    expect(frameHeight()).toBe('80');
    await act(async () => loaded(JSON.stringify([[JSON.stringify(['dev', 'task', 'late']), 380, 500]])));
    expect(frameHeight()).toBe('500');
    expect(state.props.style.height).toBe(500);
  } finally { read.mockRestore(); }
});

it('restores an offscreen placeholder before the card scrolls into view when heights load late', async () => {
  let loaded!: (value: string | null) => void;
  const read = vi.spyOn(AsyncStorage, 'getItem').mockImplementationOnce(() => new Promise(resolve => { loaded = resolve; }));
  const card = (active: boolean) => <McpAppCard deviceId="dev" sessionId="task" clientId="offscreen" title="App" active={active} />;
  const height = () => container.querySelector('[data-height]')?.getAttribute('data-height');
  try {
    setMobileAuthOwner('offscreen-height-read');
    await act(async () => render(card(false)));
    expect(height()).toBe('80');
    await act(async () => loaded(JSON.stringify([[JSON.stringify(['dev', 'task', 'offscreen']), 380, 620]])));
    expect(height()).toBe('620');
    expect(state.invoke).not.toHaveBeenCalled();
    await act(async () => render(card(true)));
    expect(height()).toBe('620');
    expect(state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'open')).toHaveLength(1);
  } finally { read.mockRestore(); }
});

it('shows the custom service snapshot and namespace-free organization history', async () => {
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="custom" title="Tool title" customMcp={{ name: 'Team reports' }} />));
  expect(container.textContent).toContain('Team reports');
  expect(container.textContent).toContain('mcpApps.customMcp');
  expect(container.textContent).not.toContain('Tool title');
  for (const customMcp of [true, {}, { name: 42 }]) {
    await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="custom" title="Tool title" customMcp={customMcp} />));
    expect(container.textContent).toContain('Tool title');
    expect(container.textContent).toContain('mcpApps.customMcp');
  }
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="org" title="Planner" plugin={{ name: 'Planner', source: { kind: 'organization' } }} />));
  expect(container.textContent).toContain('Planner');
  expect(container.textContent).not.toContain('mcpApps.source.');
});

it.each(['MCP_PLUGIN_UNAVAILABLE', 'MCP_APP_SERVER_CHANGED', 'MCP_APP_VIEW_UNAVAILABLE'])(
  'shows the plugin-specific failure for %s and keeps the fallback for a custom server',
  async code => {
    state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
      if (input.op === 'open') throw new Error(code);
      return {};
    });
    await act(async () => render(<>
      <McpAppCard deviceId="device" sessionId="task" clientId="plugin" title="Plugin" plugin={{ name: 'Plugin' }} />
      <McpAppCard deviceId="device" sessionId="task" clientId="custom" title="Custom" />
    </>));
    expect(container.textContent).toContain('PluginmcpApps.retrymcpApps.pluginRevoked');
    expect(container.textContent).toContain('CustommcpApps.retrymcpApps.loadFailed');
  },
);

it('reopens only the first waiting card when scrolling another page offscreen frees a remote View', async () => {
  const active = new Set<string>();
  const opens: string[] = [];
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') {
      opens.push(input.clientId);
      if (active.size >= 4) throw new Error('MCP_APP_VIEW_LIMIT');
      active.add(input.clientId);
      return { ...doc, viewId: input.clientId };
    }
    if (input.op === 'poll') return new Promise(() => {});
    if (input.op === 'teardown' && !active.delete(input.viewId)) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    return {};
  });
  const cards = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const list = new MessageListVisibility(() => ({ top: 50, bottom: 300 }));
  let cardTop = 100;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.closest('[data-card="f"]') ? cardTop : 80;
    return DOMRect.fromRect({ y: top, height: 60, width: 300 });
  });
  async function show(hidden: string[]) {
    await act(async () => render(<MessageListVisibilityContext.Provider value={list}>
      {cards.map(key => <div key={key} data-card={key}><McpAppCard deviceId="device"
        sessionId="task" clientId={key} title={key} active={!hidden.includes(key)} /></div>)}
    </MessageListVisibilityContext.Provider>));
  }
  await show([]);
  expect(opens).toEqual(cards);
  expect(container.textContent?.match(/mcpApps.viewLimit/g)).toHaveLength(3);
  await show(['a']);
  expect(opens.slice(7)).toEqual(['e']);
  expect([...active]).toEqual(['b', 'c', 'd', 'e']);
  active.delete('b');
  cardTop = 350;
  await act(async () => list.viewportChanged());
  await show(['a', 'b']);
  expect(opens.slice(7)).toEqual(['e', 'g']);
  expect(state.invoke.mock.calls.some(([, , [, input]]) => input.op === 'wait-for-view-slot')).toBe(false);
});

it('keeps the open-on-computer fallback for a plugin card on a phone without the native surface', async () => {
  state.surfaceAvailable = false;
  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card"
    title="Plugin" plugin={{ name: 'Plugin' }} fallbackText="Saved text" />));
  expect(container.textContent).toContain('mcpApps.openOnPluginComputer');
  expect(container.textContent).toContain('Saved text');
  expect(state.invoke).not.toHaveBeenCalled();
});

it.each([[false, false], [false, true], [true, false]])(
  'falls back without requesting bundles when native=%s and executor=%s',
  async (native, host) => {
    state.packageNative = native;
    const prepare = vi.fn(async () => host ? { assertCurrent: () => {}, invoke: vi.fn(), dispose: vi.fn() } : undefined);
    const invoke = vi.fn(async (_device: string, _channel: string, [_, input]: unknown[]) => {
      if ((input as { op?: string }).op === 'open') throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
      return {};
    });
    const view = new McpAppView(invoke, 'device', 'task', 'card', () => {}, () => {}, async () => {}, 0,
      MCP_APP_DEFAULT_HEIGHT, true, undefined, undefined, false, prepare);
    await view.open({});
    expect(view.state.error).toBe('mcpApps.openOnPluginComputer');
    expect(invoke.mock.calls[0]?.[2][1]).not.toHaveProperty('viewPackage');
    expect(prepare).toHaveBeenCalledTimes(native ? 1 : 0);
    await view.close();
  },
);

it('binds a fresh phone proxy after reconnect and drops tool calls from the old binding', async () => {
  state.getUserCloseEpoch.mockReturnValue(1);
  try {
    await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="App" />));
    const originalKey = state.prepare.mock.calls[0][1];
    const originalHandler = state.props.onMessage;
    const emit = (handler: typeof originalHandler, key: string, message: Record<string, unknown>) => act(async () => {
      handler({ nativeEvent: { data: JSON.stringify({ key, message: { jsonrpc: '2.0', ...message } }) } });
    });
    const ready = { method: 'ui/notifications/sandbox-proxy-ready' };
    await emit(originalHandler, originalKey, ready);
    await act(async () => changeAppState('background'));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    state.getUserCloseEpoch.mockReturnValue(2);
    await act(async () => changeAppState('active'));
    const nextKey = state.prepare.mock.calls[1][1];
    const nextHandler = state.props.onMessage;
    expect(nextKey).not.toBe(originalKey);
    await emit(nextHandler, nextKey, ready);
    const message = (id: number) => ({ id, method: 'tools/call', params: { name: 'save' } });
    await emit(originalHandler, originalKey, message(1));
    await emit(nextHandler, originalKey, message(2));
    await emit(nextHandler, nextKey, message(3));
    const requests = state.invoke.mock.calls.map(([, , [, input]]) => input);
    expect(requests.filter(i => i.op === 'open')).toHaveLength(2);
    expect(requests.filter(i => i.op === 'message').map(i => i.message)).toEqual([{ jsonrpc: '2.0', ...message(3) }]);
  } finally {
    state.getUserCloseEpoch.mockReturnValue(0);
  }
});

function GraceSessionHost({
  list,
  active = true,
  children,
}: {
  list: MessageListVisibility;
  active?: boolean;
  children: React.ReactNode;
}) {
  useMcpAppGraceScope(list, active);
  return <MessageListVisibilityContext.Provider value={list}>{children}</MessageListVisibilityContext.Provider>;
}

function installMemoryMcpAppDiskCache() {
  const perAccount = new Map<string, { files: Map<string, Buffer>; indexText: string | null }>();
  diskCacheTesting.setBackendOpener(async accountKey => {
    let bucket = perAccount.get(accountKey);
    if (!bucket) {
      bucket = { files: new Map(), indexText: null };
      perAccount.set(accountKey, bucket);
    }
    const target = bucket;
    const prefix = `mem://${accountKey}/`;
    const io: RemoteMediaDiskCacheIO = {
      ensureDir() {},
      async readIndexText() { return target.indexText; },
      writeIndexText(text) { target.indexText = text; },
      fileExists(name) { return target.files.has(name); },
      fileSize(name) { return target.files.get(name)?.byteLength ?? -1; },
      fileUri(name) { return prefix + name; },
      deleteFile(name) { target.files.delete(name); },
      async download() { return null; },
      writeFileBase64(name, base64) {
        const buf = Buffer.from(base64, 'base64');
        target.files.set(name, buf);
        return buf.byteLength;
      },
      listFiles() { return [...target.files.keys()]; },
    };
    const disk = createRemoteMediaDiskCache(io, { maxBytes: 32 * 1024 * 1024, persistAccess: true });
    return {
      disk,
      async readBase64(uri) {
        const name = uri.startsWith(prefix) ? uri.slice(prefix.length) : uri;
        const buf = target.files.get(name);
        return buf ? buf.toString('base64') : null;
      },
    };
  });
}

it('reuses cached plugin file across card reopen with zero body bytes and isolates accounts', async () => {
  installMemoryMcpAppDiskCache();
  const payload = Buffer.from('cached-3d-mesh-bytes');
  const version = createHash('sha256').update(payload).digest('hex');
  const fileScope = createHash('sha256').update('plugin-3d').digest('hex');
  let openSeq = 0;
  let bodyBytesSent = 0;
  const deliveredViews = new Set<string>();

  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') {
      const viewId = `view-${++openSeq}`;
      return { ...doc, viewId, files: 1, fileCache: 1, fileScope };
    }
    if (input.op === 'poll') {
      if (deliveredViews.has(input.viewId)) return new Promise(() => {});
      deliveredViews.add(input.viewId);
      const token = `00000000-0000-4000-8000-00000000000${openSeq}`;
      return [{
        seq: 1,
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: {
            content: [{
              type: 'resource_link',
              uri: 'library:mesh.glb',
              name: 'mesh.glb',
              _meta: { 'cindy/file': { url: `cindy-mcp-app://${input.viewId}-view/__cindy/files/${token}`, mimeType: 'model/gltf-binary', size: payload.length } },
            }],
          },
        },
      }];
    }
    if (input.op === 'file-read') {
      if (input.ifNoneMatch === version) {
        return { offset: 0, size: payload.length, mimeType: 'model/gltf-binary', data: '', version, notModified: true };
      }
      bodyBytesSent += payload.length;
      return { offset: 0, size: payload.length, mimeType: 'model/gltf-binary', data: payload.toString('base64'), version };
    }
    return {};
  });

  const openCardAndWaitData = async () => {
    state.inject.mockClear();
    await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="Plugin" plugin={{ name: 'Plugin' }} />));
    const key = state.prepare.mock.calls.at(-1)![1];
    await act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({ key, message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    return state.inject.mock.calls.map(([script]) => String(script)).join('\n');
  };

  const firstInjected = await openCardAndWaitData();
  expect(firstInjected).toContain(`data:model/gltf-binary;base64,${payload.toString('base64')}`);
  expect(bodyBytesSent).toBe(payload.length);
  expect(state.invoke.mock.calls.find(([, , [, input]]) => input.op === 'open')?.[2][1]).toMatchObject({ files: 1, fileCache: 1 });

  await act(async () => render(null));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  bodyBytesSent = 0;

  const secondInjected = await openCardAndWaitData();
  expect(secondInjected).toContain(`data:model/gltf-binary;base64,${payload.toString('base64')}`);
  expect(bodyBytesSent).toBe(0);
  const secondRead = state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'file-read').at(-1)![2][1];
  expect(secondRead).toMatchObject({ op: 'file-read', viewId: 'view-2', offset: 0, ifNoneMatch: version });

  await act(async () => render(null));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  setMobileAuthOwner('another-mobile-account');
  bodyBytesSent = 0;

  const otherAccountInjected = await openCardAndWaitData();
  expect(otherAccountInjected).toContain(`data:model/gltf-binary;base64,${payload.toString('base64')}`);
  expect(bodyBytesSent).toBe(payload.length);
  const thirdRead = state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'file-read').at(-1)![2][1];
  expect(thirdRead).not.toHaveProperty('ifNoneMatch');
});

it('shows non-blocking file limit notice and delivers structured error when a file exceeds 16 MiB', async () => {
  const token = '00000000-0000-4000-8000-000000000009';
  let polled = false;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc, files: 1 };
    if (input.op === 'poll') {
      if (polled) return new Promise(() => {});
      polled = true;
      return [{
        seq: 1,
        message: {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: {
            content: [{
              type: 'resource_link',
              uri: 'library:huge.glb',
              name: 'huge.glb',
              _meta: { 'cindy/file': { url: `cindy-mcp-app://${doc.viewId}-view/__cindy/files/${token}`, mimeType: 'model/gltf-binary', size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1 } },
            }],
          },
        },
      }];
    }
    if (input.op === 'file-read') {
      return { offset: 0, size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1, mimeType: 'model/gltf-binary', data: '' };
    }
    return {};
  });

  await act(async () => render(<McpAppCard deviceId="device" sessionId="task" clientId="card" title="Plugin" plugin={{ name: 'Plugin' }} />));
  const key = state.prepare.mock.calls[0][1];
  await act(async () => state.props.onMessage({ nativeEvent: { data: JSON.stringify({ key, message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready' } }) } }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

  expect(container.textContent).toContain('mcpApps.fileTooLarge');
  expect(container.querySelector('[data-slot]')).not.toBeNull();
  const injected = state.inject.mock.calls.map(([script]) => String(script)).join('\n');
  expect(injected).toContain('MCP_APP_FILE_TOO_LARGE');
  expect(injected).not.toContain('cindy-mcp-app://');
});

it('retains at most one offscreen card for a short grace period and reuses its live WebView on quick return', async () => {
  const list = new MessageListVisibility(() => ({ top: 0, bottom: 600 }));
  const close = vi.fn(async () => {});
  state.prepare.mockResolvedValue({ ...nativeDocument, close });
  let openSeq = 0;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc, viewId: `${input.clientId}-${++openSeq}` };
    if (input.op === 'poll') return new Promise(() => {});
    return {};
  });

  const renderCard = (active: boolean, mounted = true) => render(
    <GraceSessionHost list={list}>
      {mounted ? <McpAppCard deviceId="device" sessionId="task" clientId="card-a" title="A" active={active} /> : null}
    </GraceSessionHost>,
  );

  await act(async () => renderCard(true));
  const originalWebView = container.querySelector('[data-testid="mcp-webview"]');
  expect(state.mounts).toBe(1);
  expect(state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'open')).toHaveLength(1);

  await act(async () => renderCard(false));
  expect(container.querySelector('[data-slot]')).toBeNull();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(originalWebView);
  expect(state.invoke.mock.calls.some(([, , [, input]]) => input.op === 'teardown')).toBe(false);

  await act(async () => { await vi.advanceTimersByTimeAsync(MCP_APP_OFFSCREEN_GRACE_MS - 1_000); });
  expect(close).not.toHaveBeenCalled();

  await act(async () => renderCard(true));
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(originalWebView);
  expect(container.querySelector('[data-slot]')).not.toBeNull();
  expect(state.mounts).toBe(1);
  expect(state.invoke.mock.calls.filter(([, , [, input]]) => input.op === 'open')).toHaveLength(1);

  await act(async () => renderCard(true, false));
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(originalWebView);
  await act(async () => renderCard(true, true));
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBe(originalWebView);
  expect(state.mounts).toBe(1);

  await act(async () => renderCard(false));
  await act(async () => { await vi.advanceTimersByTimeAsync(MCP_APP_OFFSCREEN_GRACE_MS + 1_000); });
  expect(close).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
});

it('immediately evicts a parked card on second offscreen card, memory warning, background, session switch, account switch, link close, or quota pressure', async () => {
  let closeListeners: Array<() => void> = [];
  state.onUserClose.mockImplementation((_device: string, listener: () => void) => {
    closeListeners.push(listener);
    return () => { closeListeners = closeListeners.filter(fn => fn !== listener); };
  });
  let openSeq = 0;
  state.invoke.mockImplementation(async (_device, _channel, [, input]) => {
    if (input.op === 'open') return { ...doc, viewId: `${input.clientId}-${++openSeq}` };
    if (input.op === 'poll') return new Promise(() => {});
    return {};
  });
  const teardowns = () => state.invoke.mock.calls
    .map(([, , [, input]]) => input)
    .filter(input => input.op === 'teardown')
    .map(input => input.viewId);

  const listA = new MessageListVisibility(() => ({ top: 0, bottom: 600 }));
  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="one" title="One" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="two" title="Two" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="one" title="One" active={false} />
      <McpAppCard deviceId="device" sessionId="task" clientId="two" title="Two" active />
    </GraceSessionHost>,
  ));
  expect(teardowns()).toEqual([]);

  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="one" title="One" active={false} />
      <McpAppCard deviceId="device" sessionId="task" clientId="two" title="Two" active={false} />
    </GraceSessionHost>,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toEqual(['one-1']);

  await act(async () => triggerMemoryWarning());
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toEqual(['one-1', 'two-2']);

  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="three" title="Three" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="three" title="Three" active={false} />
    </GraceSessionHost>,
  ));
  await act(async () => runMemoryPressureReleasers());
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toEqual(['one-1', 'two-2', 'three-3']);

  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="four" title="Four" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listA}>
      <McpAppCard deviceId="device" sessionId="task" clientId="four" title="Four" active={false} />
    </GraceSessionHost>,
  ));
  await act(async () => render(null));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toEqual(['one-1', 'two-2', 'three-3', 'four-4']);

  const closeFive = vi.fn(async () => {});
  state.prepare.mockResolvedValueOnce({ ...nativeDocument, close: closeFive });
  const listB = new MessageListVisibility(() => ({ top: 0, bottom: 600 }));
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="five" title="Five" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="five" title="Five" active={false} />
    </GraceSessionHost>,
  ));
  expect(container.querySelector('[data-testid="mcp-webview"]')).not.toBeNull();
  await act(async () => setMobileAuthOwner('switched-account'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(closeFive).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-testid="mcp-webview"]')).toBeNull();
  expect(teardowns()).toEqual(['one-1', 'two-2', 'three-3', 'four-4']);

  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="six" title="Six" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="six" title="Six" active={false} />
    </GraceSessionHost>,
  ));
  await act(async () => { for (const fn of [...closeListeners]) fn(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toEqual(['one-1', 'two-2', 'three-3', 'four-4', 'six-6']);

  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="seven" title="Seven" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="seven" title="Seven" active={false} />
    </GraceSessionHost>,
  ));
  await act(async () => changeAppState('background'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toEqual(['one-1', 'two-2', 'three-3', 'four-4', 'six-6', 'seven-7']);

  await act(async () => changeAppState('active'));
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="q1" title="Q1" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q2" title="Q2" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q3" title="Q3" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q4" title="Q4" active />
    </GraceSessionHost>,
  ));
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="q1" title="Q1" active={false} />
      <McpAppCard deviceId="device" sessionId="task" clientId="q2" title="Q2" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q3" title="Q3" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q4" title="Q4" active />
    </GraceSessionHost>,
  ));
  expect(teardowns()).toHaveLength(6);
  await act(async () => render(
    <GraceSessionHost list={listB}>
      <McpAppCard deviceId="device" sessionId="task" clientId="q1" title="Q1" active={false} />
      <McpAppCard deviceId="device" sessionId="task" clientId="q2" title="Q2" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q3" title="Q3" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q4" title="Q4" active />
      <McpAppCard deviceId="device" sessionId="task" clientId="q5" title="Q5" active />
    </GraceSessionHost>,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(teardowns()).toContain('q1-8');
});
