import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, Linking, Platform, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { CUSTOM_URL_MAX_LENGTH, parseCustomExternalUrl } from '@cindy/maker-shared/custom-url-scheme';
import { mcpAppFrameUrlAllowed } from '@cindy/maker-shared/mcp-apps';
import { navigateRemoteSettings, parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { isSharedTaskPeer } from '@cindy/device-link';
import { router } from 'expo-router';
import { openCustomExternalUrlMobile } from './openCustomExternalUrl';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useTheme } from '@/theme';
import { NativeMcpAppHost, NativeMcpAppSlot, mcpAppSurfaceAvailable } from './NativeMcpAppSurface';
import { getMobileHeights } from './mcpAppMeasuredHeights';
import { McpAppView } from './mcpAppView';
import { parseSessionDeepLinkUrl } from './sessionLinks';
import { pushSessionDrillDown } from './sessionDrawerNavigation';
import { remoteSessionStore } from './remoteSessionStore';

const Context = createContext<{
  foreground: boolean;
  open(deviceId: string, sessionId: string, clientId: string, context: Record<string, unknown>, isPlugin: boolean, quotaVisible: () => boolean, placeholder: number, isPageSession?: boolean): McpAppView;
} | null>(null);
export const useMcpAppViews = () => useContext(Context);
export { NativeMcpAppSlot, mcpAppSurfaceAvailable };

/** Hosts stay at the app root; native slots place their content inline inside
 * the real navigation screen. No root overlay, coordinates or touch interception. */
export function McpAppViewsProvider({ children }: { children: ReactNode }) {
  const { invoke, readDeviceList, getUserCloseEpoch, onUserClose } = useDeviceLink();
  const views = useRef(new Set<McpAppView>());
  const mounted = useRef(true);
  const [, refresh] = useState(0);
  const [foreground, setForeground] = useState(AppState.currentState !== 'background');
  const changed = useCallback(() => { if (mounted.current) refresh((n) => n + 1); }, []);
  const open = useCallback((deviceId: string, sessionId: string, clientId: string, context: Record<string, unknown>, isPlugin: boolean, quotaVisible: () => boolean, placeholder: number, isPageSession = false) => {
    const view = new McpAppView(invoke, deviceId, sessionId, clientId, changed,
      () => { views.current.delete(view); changed(); }, async (url, options) => {
        if (typeof url !== 'string' || url.length > CUSTOM_URL_MAX_LENGTH) {
          throw new Error('MCP_APP_INVALID_LINK');
        }
        if (url.startsWith('cindy://')) {
          const assertCurrent = () => {
            if (!options?.isCurrent?.() || !mounted.current || AppState.currentState === 'background')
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
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error('MCP_APP_INVALID_LINK');
        }
        if (parsed.username || parsed.password) {
          throw new Error('MCP_APP_INVALID_LINK');
        }
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          await Linking.openURL(parsed.href);
          return;
        }
        const custom = parseCustomExternalUrl(url);
        if (!custom) throw new Error('MCP_APP_INVALID_LINK');
        const result = await openCustomExternalUrlMobile(custom.href, {
          timeoutMs: options?.timeoutMs,
        });
        if (!result.ok) {
          throw new Error(
            result.status === 'expired'
              ? 'MCP_APP_LINK_NOT_AUTHORIZED'
              : result.status === 'cancelled'
                ? 'MCP_APP_LINK_CANCELLED'
                : result.status === 'blocked'
                  ? 'MCP_APP_INVALID_LINK'
                  : 'MCP_APP_OPEN_LINK_FAILED',
          );
        }
      }, getMobileAuthOwner().generation, placeholder, isPlugin, getUserCloseEpoch, onUserClose, isPageSession);
    views.current.add(view);
    changed();
    void view.open(context, () => mounted.current && AppState.currentState !== 'background' && quotaVisible());
    return view;
  }, [invoke, readDeviceList, changed, getUserCloseEpoch, onUserClose]);
  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener('change', (state) => {
      const active = state === 'active';
      if (!active) void getMobileHeights()?.flush();
      // iOS can briefly become inactive both before and after backgrounding.
      if (state === 'inactive') return;
      if (!active) for (const view of views.current) void view.close();
      setForeground(active);
    });
    return () => {
      mounted.current = false;
      subscription.remove();
      for (const view of views.current) void view.close();
    };
  }, []);
  const value = useMemo(() => ({ foreground, open }), [foreground, open]);
  const Host = NativeMcpAppHost;
  const hosted = Host ? [...views.current].map((view) => <Host key={view.id} surfaceId={view.id}
    pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ position: 'absolute', left: -100_000, top: 0, width: view.width, height: view.state.height }}>
    <McpAppWebView view={view} />
  </Host>) : null;
  return <Context.Provider value={value}>
    <View style={styles.root}>
      {children}
      {hosted}
    </View>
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
    // size-changed owns the viewport height; the message list owns scrolling.
    // In particular, keyboard insets must not turn an inline card into a scroller.
    scrollEnabled={view.isPageSession} bounces={false}
    automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never"
    showsVerticalScrollIndicator={false} showsHorizontalScrollIndicator={false}
    originWhitelist={['*']} allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
    sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false}
    incognito={Platform.OS === 'ios'} cacheEnabled={false} domStorageEnabled
    // A different loopback origin per View isolates web storage. Android's
    // incognito prop clears the process-wide cookie jar, breaking other Apps.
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
