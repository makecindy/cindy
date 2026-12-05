import type { ViewInstance } from 'react-native';
import { createContext, useCallback, useContext, useId, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { useGlobalSearchParams, useSegments } from 'expo-router';
import { NavigationContext, NavigationRouteContext, useIsFocused } from 'expo-router/react-navigation';
import { PaneViewportProvider, usePaneViewport } from '@/platform/AdaptiveWindowContext';
import { useTheme } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getRecentTasks, recentTaskKey, subscribeRecentTasks } from './recentTasks';
import { HomePresentationFocus } from './HomePresentationFocus';
import { NativeHistoryHost, NativeHistorySlot, needsResidentHistoryUpgrade } from './NativeResidentHistory';
import { useResidentHomeListContextBridge } from './ResidentHomeList';
import { RemoteSessionStoreSubscriptionGate } from './remoteSessionStore';

import { MessageHistoryActive, MessageHistoryPositioning } from './messageHistoryActivity';
export { useMessageHistoryActive, useMessageHistoryPositioning } from './messageHistoryActivity';
type Frame = { left: number; top: number; width: number; height: number };
type Entry = { key: string; owner: string; children: ReactNode; frame: Frame;
  focused: boolean; ready: boolean; topInset: number; bottomInset: number; interactive: boolean;
  navigation: React.ContextType<typeof NavigationContext>;
  route: React.ContextType<typeof NavigationRouteContext> };
const Context = createContext<{
  host: React.RefObject<ViewInstance | null>;
  namespace: string;
  foreground: boolean;
  publish(entry: Entry): void;
  release(owner: string): void;
  setOverlay(owner: string, children: ReactNode): void;
} | null>(null);

/** The only owner of mounted histories. Route slots may disappear; these keyed
 * React children remain mounted until LRU eviction or sign-out. On iOS, a plain
 * native content container docks into the route without moving React ownership. */
export function RecentMessageHistoriesProvider({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const { selected, appearance } = useWallpaper();
  const showWallpaper = selected !== 'none' && appearance?.visibility !== 0;
  const host = useRef<ViewInstance>(null);
  const namespace = useId();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => subscription.remove();
  }, []);
  const [overlays, setOverlays] = useState<Map<string, ReactNode>>(() => new Map());
  const setOverlay = useCallback((owner: string, content: ReactNode) => {
    setOverlays(previous => {
      const next = new Map(previous);
      if (content === null) next.delete(owner); else next.set(owner, content);
      return next;
    });
  }, []);
  const tasks = useSyncExternalStore(subscribeRecentTasks, getRecentTasks, getRecentTasks);
  const [entries, setEntries] = useState<Map<string, Entry>>(() => new Map());
  const segments = useSegments() as string[];
  const sheetParams = useGlobalSearchParams<{ sideChat?: string; sideChatParentId?: string; deviceId?: string }>();
  const coveredTaskKey = sheetParams.sideChat === '1' && sheetParams.sideChatParentId
    ? recentTaskKey({ deviceId: sheetParams.deviceId, sessionId: sheetParams.sideChatParentId }) : null;
  const onTaskRoute = segments[0] === 'sessions' && segments[1] === '[sessionId]';
  const allowed = useMemo(() => new Set(tasks.map(task => recentTaskKey(task.params))), [tasks]);
  const publish = useCallback((entry: Entry) => {
    setEntries(previous => {
      if (previous.get(entry.key) === entry) return previous;
      const cached = previous.get(entry.key);
      if (!cached && !entry.ready) return previous;
      // A blurred old route cannot overwrite a newer route for the same task.
      if (cached?.focused && !entry.focused && cached.owner !== entry.owner) return previous;
      const next = new Map(previous);
      if (entry.focused) for (const [key, other] of next) {
        if (key !== entry.key && other.focused) next.set(key, { ...other, focused: false });
      }
      // Do not resize a retained list with a route's initial zero-height chrome
      // or replace its data with the loading shell while that route hydrates.
      next.set(entry.key, cached && !entry.ready
        ? { ...cached, owner: entry.owner, focused: entry.focused, navigation: entry.navigation, route: entry.route, ready: false, interactive: false }
        : entry);
      return next;
    });
  }, []);
  const release = useCallback((owner: string) => {
    setEntries(previous => {
      const next = new Map(previous);
      let changed = false;
      for (const [key, entry] of next) if (entry.owner === owner && entry.focused) {
        next.set(key, { ...entry, focused: false }); changed = true;
      }
      return changed ? next : previous;
    });
  }, []);
  useLayoutEffect(() => {
    setEntries(previous => {
      const next = new Map([...previous].filter(([key]) => allowed.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [allowed]);
  const context = useMemo(() => ({ host, namespace, foreground, publish, release, setOverlay }), [namespace, foreground, publish, release, setOverlay]);
  return <Context.Provider value={context}>
    <View ref={host} collapsable={false} style={styles.container}>
      {children}
      {[...entries].filter(([key]) => allowed.has(key)).map(([key, entry]) => {
        const active = onTaskRoute && entry.focused;
        // Retained histories outlive their route, so no route-level gate covers
        // them. Pause their store subscriptions while hidden; otherwise every
        // task-list change re-renders all retained message trees.
        // App inactivity suspends positioning, not route identity or presentation:
        // native pickers/menus may make the app inactive without dismissing the task.
        const content = <NavigationContext.Provider value={entry.navigation}>
          <NavigationRouteContext.Provider value={entry.route}>
            <HomePresentationFocus active={active}>
              <RemoteSessionStoreSubscriptionGate enabled={active && foreground}>
                <MessageHistoryPositioning.Provider value={active && entry.ready && foreground}>
                  <MessageHistoryActive.Provider value={active && entry.ready}>{entry.children}</MessageHistoryActive.Provider>
                </MessageHistoryPositioning.Provider>
              </RemoteSessionStoreSubscriptionGate>
            </HomePresentationFocus>
          </NavigationRouteContext.Provider>
        </NavigationContext.Provider>;
        if (NativeHistoryHost) return <NativeHistoryHost key={key} surfaceId={namespace + key}
          pointerEvents="none" style={{ position: 'absolute', width: entry.frame.width, height: entry.frame.height }}>
          {content}
        </NativeHistoryHost>;
        // Keep the original list viewport/offset, but restrict this root layer's
        // drawing and hit area to the message body. Native chrome/composer stay in
        // their route and must remain above/outside the resident scroll surface.
        const top = Math.min(entry.frame.height, Math.max(0, entry.topInset));
        const bottom = Math.min(entry.frame.height - top, Math.max(0, entry.bottomInset));
        return <View key={key} collapsable={false} pointerEvents={active && entry.interactive ? 'auto' : 'none'}
          accessibilityElementsHidden={!active} importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
          style={[styles.clip, { left: entry.frame.left, top: entry.frame.top + top,
            width: entry.frame.width, height: entry.frame.height - top - bottom,
            backgroundColor: showWallpaper && active ? 'transparent' : colors.surface, opacity: active || key === coveredTaskKey ? 1 : 0 }]}>
          <View collapsable={false} style={{ position: 'absolute', top: -top, width: entry.frame.width, height: entry.frame.height }}>
            {content}
          </View>
        </View>;
      })}
      {onTaskRoute ? [...overlays].map(([owner, content]) => <View key={owner}
        pointerEvents="box-none" style={styles.overlay}>{content}</View>) : null}
    </View>
  </Context.Provider>;
}

/** A route publishes current props and a measuring slot; it never owns a list. */
export function RecentMessageHistories({ activeKey, children, topInset = 0, bottomInset = 0, interactive = true, ready = true }: {
  activeKey: string; children: ReactNode; topInset?: number; bottomInset?: number; interactive?: boolean; ready?: boolean;
}) {
  const context = useContext(Context);
  if (!context) throw new Error('RecentMessageHistoriesProvider is missing');
  const { host, publish, release } = context;
  const owner = useId();
  const focused = useIsFocused();
  const navigation = useContext(NavigationContext);
  const route = useContext(NavigationRouteContext);
  const viewport = usePaneViewport();
  const anchor = useRef<ViewInstance>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const revision = useRef(0);
  const measure = useCallback(() => {
    const version = ++revision.current;
    anchor.current?.measureInWindow((x, y, width, height) => {
      host.current?.measureInWindow((hostX, hostY) => {
        if (version !== revision.current || width <= 0 || height <= 0) return;
        const next = { left: x - hostX, top: y - hostY, width, height };
        setFrame(previous => previous && Object.keys(next).every(k => previous[k as keyof Frame] === next[k as keyof Frame]) ? previous : next);
      });
    });
  }, [host]);
  useLayoutEffect(() => { measure(); return () => { ++revision.current; }; }, [measure, focused, viewport.width, viewport.height]);
  useLayoutEffect(() => {
    // This is the requested native surface state, not proof of UIKit attachment.
    // Keep children/message bodies and full task/device identities out of logs.
    const task = getRecentTasks().find(task => recentTaskKey(task.params) === activeKey);
    mobileDebugLog('debug', 'recovery', 'message history surface', {
      hostRef: task?.params.deviceId.slice(0, 8), sessionRef: task?.params.sessionId.slice(0, 8),
      owner, focused, ready, interactive,
      nativeSlot: !!NativeHistorySlot, inlineFallback: needsResidentHistoryUpgrade,
      measured: frame !== null, width: frame?.width, height: frame?.height,
      left: frame?.left, top: frame?.top, topInset, bottomInset,
    });
  }, [activeKey, owner, focused, ready, interactive, frame, topInset, bottomInset]);
  useLayoutEffect(() => () => release(owner), [release, owner]);
  useLayoutEffect(() => {
    if (!frame || needsResidentHistoryUpgrade) return;
    publish({ key: activeKey, owner, frame, focused, ready, topInset, bottomInset, interactive, navigation, route,
      children: <PaneViewportProvider value={{ width: viewport.width, height: viewport.height }}>{children}</PaneViewportProvider> });
  }, [publish, activeKey, owner, frame, focused, ready, topInset, bottomInset, interactive, navigation, route, viewport.width, viewport.height, children]);
  if (needsResidentHistoryUpgrade) return <View style={styles.container}>
    <MessageHistoryPositioning.Provider value={focused && context.foreground}>
      <MessageHistoryActive.Provider value={focused}>{children}</MessageHistoryActive.Provider>
    </MessageHistoryPositioning.Provider>
  </View>;
  return <View ref={anchor} collapsable={false} pointerEvents={NativeHistorySlot ? 'auto' : 'none'} onLayout={measure} style={styles.container}>
    {/* Dock retained content immediately. `ready` gates new props and positioning,
        not visibility: a new route starts with unmeasured chrome even on a cache hit. */}
    {/* A mounted route keeps its docking slot eligible even while covered.
        UIKit restores it during interactive back, before JS focus changes.
        The stack's getId keeps one route per task; focus still gates activity. */}
    {NativeHistorySlot ? <NativeHistorySlot surfaceId={context.namespace + activeKey} selected
      pointerEvents={interactive && ready ? 'auto' : 'none'} style={StyleSheet.absoluteFill} /> : null}
  </View>;
}
const styles = StyleSheet.create({
  container: { flex: 1 },
  // Keep the detail surface above the resident task ScrollView while Android
  // promotes that native view during a drag. The explicit native boundary is
  // also required for overflow clipping on flattened view trees.
  clip: { position: 'absolute', overflow: 'hidden', zIndex: 1 },
  // Android confines a child's zIndex to its parent stacking context. Route
  // drawers therefore need their root host above resident histories/chrome too.
  overlay: { ...StyleSheet.absoluteFill, zIndex: 40 },
});

/** Route-owned drawers must be above the root-owned histories, not beneath them. */
export function MessageHistoryOverlay({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) {
  const context = useContext(Context);
  const residentChildren = useResidentHomeListContextBridge(children);
  if (!context) throw new Error('RecentMessageHistoriesProvider is missing');
  const { setOverlay } = context;
  const owner = useId();
  const focused = useIsFocused();
  const navigation = useContext(NavigationContext);
  const route = useContext(NavigationRouteContext);
  const sheetParams = useGlobalSearchParams<{ sideChat?: string; sideChatParentId?: string; deviceId?: string }>();
  const covered = sheetParams.sideChat === '1' && !!sheetParams.sideChatParentId
    && recentTaskKey(route?.params ?? {}) === recentTaskKey({
      deviceId: sheetParams.deviceId, sessionId: sheetParams.sideChatParentId,
    });
  useLayoutEffect(() => {
    if (NativeHistorySlot || needsResidentHistoryUpgrade) return;
    setOverlay(owner, enabled && (focused || covered) ? <NavigationContext.Provider value={navigation}>
      <NavigationRouteContext.Provider value={route}>
        <HomePresentationFocus active={focused}>
          <View style={StyleSheet.absoluteFill} pointerEvents={focused ? 'box-none' : 'none'}
            accessibilityElementsHidden={!focused} importantForAccessibility={focused ? 'auto' : 'no-hide-descendants'}>
            {residentChildren}
          </View>
        </HomePresentationFocus>
      </NavigationRouteContext.Provider>
    </NavigationContext.Provider> : null);
  }, [setOverlay, owner, enabled, focused, covered, navigation, route, residentChildren]);
  useLayoutEffect(() => () => setOverlay(owner, null), [setOverlay, owner]);
  return !enabled || NativeHistorySlot || needsResidentHistoryUpgrade ? children : null;
}
