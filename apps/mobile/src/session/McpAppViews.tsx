import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, Linking, Platform, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { mcpAppFrameUrlAllowed } from '@cindy/maker-shared/mcp-apps';
import { navigateRemoteSettings, parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { isSharedTaskPeer } from '@cindy/device-link';
import { router } from 'expo-router';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useTheme } from '@/theme';
import { NativeMcpAppHost, NativeMcpAppSlot, mcpAppSurfaceAvailable } from './NativeMcpAppSurface';
import { McpAppGraceScopeContext, useMcpAppGraceScope } from './mcpAppGraceScope';
import { getMobileHeights } from './mcpAppMeasuredHeights';
import { registerMemoryPressureReleaser } from './memoryPressureRegistry';
import { hasMcpAppSlotWaiters, McpAppView } from './mcpAppView';
import { parseSessionDeepLinkUrl } from './sessionLinks';
import { pushSessionDrillDown } from './sessionDrawerNavigation';
import { remoteSessionStore } from './remoteSessionStore';

export const MCP_APP_OFFSCREEN_GRACE_MS = 12_000;
const DEVICE_VIEW_LIMIT = 4;

interface ParkedMcpAppView {
  key: string;
  scope: object;
  view: McpAppView;
  timer: ReturnType<typeof setTimeout>;
  unwatchClose?: () => void;
}

const Context = createContext<{
  foreground: boolean;
  open(
    deviceId: string,
    sessionId: string,
    clientId: string,
    context: Record<string, unknown>,
    isPlugin: boolean,
    quotaVisible: () => boolean,
    placeholder: number,
    isPageSession?: boolean,
    graceScope?: object,
  ): McpAppView;
  release(view: McpAppView, options?: { grace?: boolean; scope?: object | null }): void;
  activateGraceScope(scope: object): () => void;
} | null>(null);
export const useMcpAppViews = () => useContext(Context);
export { NativeMcpAppSlot, mcpAppSurfaceAvailable, useMcpAppGraceScope };

function parkKeyOf(deviceId: string, sessionId: string, clientId: string, isPlugin: boolean): string {
  return JSON.stringify([deviceId, sessionId, clientId, isPlugin]);
}

export function McpAppViewsProvider({ children }: { children: ReactNode }) {
  const { invoke, readDeviceList, getUserCloseEpoch, onUserClose, prepareViewPackageLink } = useDeviceLinkActions();
  const views = useRef(new Set<McpAppView>());
  const activeGraceScopes = useRef(new Set<object>());
  const parked = useRef<ParkedMcpAppView | null>(null);
  const mounted = useRef(true);
  const [, refresh] = useState(0);
  const [foreground, setForeground] = useState(AppState.currentState !== 'background');
  const changed = useCallback(() => { if (mounted.current) refresh((n) => n + 1); }, []);
  const evictParked = useCallback((closeView = true) => {
    const current = parked.current;
    if (!current) return;
    parked.current = null;
    clearTimeout(current.timer);
    current.unwatchClose?.();
    if (closeView) void current.view.close();
  }, []);
  const activeDeviceViewCount = useCallback((deviceId: string) => {
    let count = 0;
    for (const view of views.current) {
      if (view.deviceId === deviceId && !view.closing && !view.disposed) count += 1;
    }
    return count;
  }, []);
  const activateGraceScope = useCallback((scope: object) => {
    activeGraceScopes.current.add(scope);
    return () => {
      activeGraceScopes.current.delete(scope);
      if (parked.current?.scope === scope) evictParked();
    };
  }, [evictParked]);
  const release = useCallback((view: McpAppView, options?: { grace?: boolean; scope?: object | null }) => {
    const scope = options?.scope ?? undefined;
    const eligible = options?.grace === true
      && !!scope
      && activeGraceScopes.current.has(scope)
      && mounted.current
      && AppState.currentState !== 'background'
      && view.canParkOffscreen()
      && !hasMcpAppSlotWaiters(view.owner, view.deviceId)
      && activeDeviceViewCount(view.deviceId) <= DEVICE_VIEW_LIMIT;
    if (!eligible) {
      if (parked.current?.view === view) evictParked(false);
      void view.close();
      return;
    }
    if (parked.current && parked.current.view !== view) evictParked();
    if (parked.current?.view === view) return;
    const timer = setTimeout(() => {
      if (parked.current?.view === view) evictParked();
    }, MCP_APP_OFFSCREEN_GRACE_MS);
    const unwatchClose = onUserClose?.(view.deviceId, () => {
      if (parked.current?.view === view) evictParked();
    });
    parked.current = {
      key: parkKeyOf(view.deviceId, view.sessionId, view.clientId, view.isPlugin),
      scope,
      view,
      timer,
      unwatchClose,
    };
  }, [activeDeviceViewCount, evictParked, onUserClose]);
  const open = useCallback((
    deviceId: string,
    sessionId: string,
    clientId: string,
    context: Record<string, unknown>,
    isPlugin: boolean,
    quotaVisible: () => boolean,
    placeholder: number,
    isPageSession = false,
    graceScope?: object,
  ) => {
    const key = parkKeyOf(deviceId, sessionId, clientId, isPlugin);
    const currentParked = parked.current;
    if (currentParked) {
      if (
        !isPageSession
        && graceScope
        && currentParked.scope === graceScope
        && currentParked.key === key
        && currentParked.view.canParkOffscreen()
      ) {
        parked.current = null;
        clearTimeout(currentParked.timer);
        currentParked.unwatchClose?.();
        return currentParked.view;
      }
      if (
        currentParked.view.deviceId !== deviceId
        || currentParked.view.sessionId !== sessionId
        || currentParked.scope !== graceScope
        || activeDeviceViewCount(deviceId) >= DEVICE_VIEW_LIMIT
        || hasMcpAppSlotWaiters(getMobileAuthOwner(), deviceId)
      ) {
        evictParked();
      }
    }
    const view = new McpAppView(invoke, deviceId, sessionId, clientId, changed,
      () => {
        if (parked.current?.view === view) evictParked(false);
        views.current.delete(view);
        changed();
      }, async (url, isCurrent) => {
        if (url.startsWith('cindy://')) {
          const assertCurrent = () => {
            if (!isCurrent?.() || !mounted.current || AppState.currentState === 'background')
              throw new Error('MCP_APP_VIEW_UNAVAILABLE');
          };
          assertCurrent();
          const settings = parseSettingsNavigationUrl(url);
          if (settings) {
            const { devices } = await readDeviceList();
            assertCurrent();
            const device = devices.find(item => item.deviceId === settings.deviceId);
            if (!device || isSharedTaskPeer(device.deviceId)) throw new Error('SETTINGS_DEVICE_UNAVAILABLE');
            await navigateRemoteSettings(settings, (target, channel, args) =>
              invoke(target, channel, args, { preSend: assertCurrent }), () => {
              assertCurrent();
              router.push({ pathname: '/devices/desktop/[deviceId]', params: { deviceId: device.deviceId, name: device.name } });
            });
            return;
          }
          const task = url.startsWith('cindy://session/') ? parseSessionDeepLinkUrl(url) : null;
          if (!task) throw new Error('MCP_APP_INVALID_LINK');
          const targetDeviceId = task.deviceId ?? deviceId;
          if (!targetDeviceId) throw new Error('MCP_APP_INVALID_LINK');
          const listed = remoteSessionStore.getSessions().find(item => item.id === task.sessionId &&
            (item.deviceLinkDeviceId === targetDeviceId || item.canonicalDeviceId === targetDeviceId));
          const anchor = task.messageClientId ? {
            focusClientId: task.messageClientId, focusRequestKey: String(Date.now()),
          } : undefined;
          if (task.sessionId === sessionId && targetDeviceId === deviceId) {
            if (anchor) router.setParams(anchor);
          } else {
            pushSessionDrillDown(router, {
              sessionId: task.sessionId, deviceId: targetDeviceId, deviceName: listed?.deviceLinkDeviceName ?? targetDeviceId,
              deviceIdSource: 'mcp-app',
              ...anchor,
            });
          }
          return;
        }
        const parsed = new URL(url);
        if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password)
          throw new Error('MCP_APP_INVALID_LINK');
        await Linking.openURL(parsed.href);
      }, getMobileAuthOwner().generation, placeholder, isPlugin, getUserCloseEpoch, onUserClose, isPageSession, prepareViewPackageLink);
    views.current.add(view);
    changed();
    void view.open(
      context,
      () => mounted.current && AppState.currentState !== 'background' && quotaVisible(),
      () => {
        if (parked.current?.view.deviceId === deviceId) evictParked();
      },
    );
    return view;
  }, [activeDeviceViewCount, changed, evictParked, getUserCloseEpoch, invoke, onUserClose, prepareViewPackageLink, readDeviceList]);
  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener('change', (state) => {
      const active = state === 'active';
      if (!active) void getMobileHeights()?.flush();
      if (state === 'inactive') return;
      if (!active) {
        evictParked(false);
        for (const view of views.current) void view.close();
      }
      setForeground(active);
    });
    const memoryWarning = AppState.addEventListener('memoryWarning', () => evictParked());
    const releaseOnPressure = registerMemoryPressureReleaser('mcp-app-offscreen-grace', () => evictParked());
    const unwatchOwner = subscribeMobileAuthOwner(() => evictParked());
    return () => {
      mounted.current = false;
      subscription.remove();
      memoryWarning.remove();
      releaseOnPressure();
      unwatchOwner();
      activeGraceScopes.current.clear();
      evictParked(false);
      for (const view of views.current) void view.close();
    };
  }, [evictParked]);
  const value = useMemo(() => ({ foreground, open, release, activateGraceScope }), [activateGraceScope, foreground, open, release]);
  const Host = NativeMcpAppHost;
  const hosted = Host ? [...views.current].map((view) => <Host key={view.id} surfaceId={view.id}
    pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ position: 'absolute', left: -100_000, top: 0, width: view.width, height: view.state.height }}>
    <McpAppWebView view={view} />
  </Host>) : null;
  return <Context.Provider value={value}>
    <McpAppGraceScopeContext.Provider value={activateGraceScope}>
      <View style={styles.root}>
        {children}
        {hosted}
      </View>
    </McpAppGraceScopeContext.Provider>
  </Context.Provider>;
}

function McpAppWebView({ view }: { view: McpAppView }) {
  const { colors } = useTheme();
  const { document, nativeDocument } = view;
  const bind = useCallback((webview: WebView | null) => {
    view.inject = webview ? (script) => webview.injectJavaScript(script) : undefined;
  }, [view]);
  if (!document || !nativeDocument) return null;
  return <WebView ref={bind} source={nativeDocument.source}
    style={{ height: view.state.height, backgroundColor: colors.surface }}
    scrollEnabled={view.isPageSession} bounces={false}
    automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never"
    showsVerticalScrollIndicator={false} showsHorizontalScrollIndicator={false}
    originWhitelist={['*']} allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false}
    incognito={Platform.OS === 'ios'} cacheEnabled={false} domStorageEnabled
    javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows
    allowsInlineMediaPlayback={false} mediaPlaybackRequiresUserAction
    onShouldStartLoadWithRequest={(request) => {
      if (nativeDocument.documentUrls.slice(0, 2).includes(request.url)) return true;
      return request.isTopFrame !== true && (nativeDocument.documentUrls.includes(request.url) ||
        mcpAppFrameUrlAllowed(request.url, document.policy?.frameDomains));
    }}
    onMessage={(event) => view.receive(event.nativeEvent.data)}
    onError={() => view.fail(new Error('MCP_APP_LOAD_FAILED'))}
    onContentProcessDidTerminate={() => view.fail(new Error('MCP_APP_PROCESS_TERMINATED'))}
    onRenderProcessGone={() => view.fail(new Error('MCP_APP_PROCESS_TERMINATED'))}
  />;
}
const styles = StyleSheet.create({ root: { flex: 1 } });
