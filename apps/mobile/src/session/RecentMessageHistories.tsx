import type { ViewInstance } from 'react-native';
import { createContext, memo, useCallback, useContext, useId, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { useGlobalSearchParams, useSegments } from 'expo-router';
import { NavigationContext, NavigationRouteContext, useIsFocused } from 'expo-router/react-navigation';
import { PaneViewportProvider, usePaneViewport } from '@/platform/AdaptiveWindowContext';
import { useTheme } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getRecentTasks, recentTaskKey, subscribeRecentTasks } from './recentTasks';
import { releaseDetachedRemoteHistoryViews, subscribeHistoryEvictions } from './remoteHistoryViews';
import { HomePresentationFocus } from './HomePresentationFocus';
import { NativeHistoryHost, NativeHistorySlot, needsResidentHistoryUpgrade } from './NativeResidentHistory';
import { useResidentHomeListContextBridge, useSessionPaneLayout } from './ResidentHomeList';
import {
  HistoryPaneProvider, PaneHistoryClip, PaneHistoryContent, SettledPaneEdgeProvider, useSessionPaneMotion, useSettledPaneWidth,
} from './sessionPaneMotion';
import { ChatKeyboardList, KeyboardClip, type KeyboardHeight, type ScreenKeyboard } from './chatKeyboardFollow';
import { SidebarToggleEcho, SidebarToggleTouches } from './SidebarToggleEcho';
import { isPaneDetailRoute } from './taskListNavigationPolicy';
import { createHistoryPressureMonitor } from './historyMemoryPressure';
import { observeAndroidHistoryPressure } from './androidHistoryPressure';
import { runMemoryPressureReleasers } from './memoryPressureRegistry';
import { remoteSessionStore, RemoteSessionStoreSubscriptionGate } from './remoteSessionStore';
import { clearWebViewRuntimeCache } from './webviewRuntimeAssets';

import { MessageHistoryActive, MessageHistoryPositioning, MessageHistoryVisible } from './messageHistoryActivity';
export { useMessageHistoryActive, useMessageHistoryPositioning } from './messageHistoryActivity';
type Frame = { left: number; top: number; width: number; height: number };
type Entry = { key: string; owner: string; children: ReactNode; frame: Frame; paneRight?: number; collapsible: boolean; viewportHeight: number;
  focused: boolean; ready: boolean; topInset: number; bottomInset: number; interactive: boolean;
  keyboardHeight?: KeyboardHeight;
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

function sameHistoryEntry(previous: Entry | undefined, next: Entry): boolean {
  if (!previous) return false;
  if (previous === next) return true;
  return previous.owner === next.owner
    && previous.children === next.children
    && previous.frame === next.frame
    && previous.paneRight === next.paneRight
    && previous.collapsible === next.collapsible
    && previous.viewportHeight === next.viewportHeight
    && previous.focused === next.focused
    && previous.ready === next.ready
    && previous.topInset === next.topInset
    && previous.bottomInset === next.bottomInset
    && previous.interactive === next.interactive
    && previous.keyboardHeight === next.keyboardHeight
    && previous.navigation === next.navigation
    && previous.route === next.route;
}

export const ANDROID_MAX_RESIDENT_HISTORIES = 2;
export const IOS_MAX_RESIDENT_HISTORIES = 3;

const ResidentHistoryItem = memo(function ResidentHistoryItem({
  entryKey,
  entry,
  active,
  covered,
  foreground,
  namespace,
  showWallpaper,
  surfaceColor,
}: {
  entryKey: string;
  entry: Entry;
  active: boolean;
  covered: boolean;
  foreground: boolean;
  namespace: string;
  showWallpaper: boolean;
  surfaceColor: string;
}) {
  const motion = useSessionPaneMotion();
  const { paneRight, collapsible, viewportHeight } = entry;
  const width = useSettledPaneWidth(paneRight ?? 0, entry.frame.width, active && paneRight !== undefined);
  const historyPane = useMemo(
    () => motion && paneRight !== undefined ? { motion, right: paneRight, width } : null, [motion, paneRight, width]);
  const viewport = useMemo(() => ({ width, height: viewportHeight }), [width, viewportHeight]);
  const children = historyPane ? <PaneViewportProvider value={viewport}>
    <SettledPaneEdgeProvider value={collapsible ? historyPane.right - width : undefined}>
      <HistoryPaneProvider value={historyPane}>{entry.children}</HistoryPaneProvider>
    </SettledPaneEdgeProvider>
  </PaneViewportProvider> : entry.children;
  const content = <NavigationContext.Provider value={entry.navigation}>
    <NavigationRouteContext.Provider value={entry.route}>
      <HomePresentationFocus active={active}>
        <RemoteSessionStoreSubscriptionGate enabled={active && foreground}>
          <MessageHistoryPositioning.Provider value={active && entry.ready && foreground}>
            <MessageHistoryActive.Provider value={active && entry.ready}>
              <MessageHistoryVisible.Provider value={active || covered}>{children}</MessageHistoryVisible.Provider>
            </MessageHistoryActive.Provider>
          </MessageHistoryPositioning.Provider>
        </RemoteSessionStoreSubscriptionGate>
      </HomePresentationFocus>
    </NavigationRouteContext.Provider>
  </NavigationContext.Provider>;
  if (NativeHistoryHost) return <NativeHistoryHost surfaceId={namespace + entryKey}
    pointerEvents="none" style={{ position: 'absolute', width: historyPane ? width : entry.frame.width, height: entry.frame.height }}>
    {historyPane ? <PaneHistoryContent {...historyPane} height={entry.frame.height}>{content}</PaneHistoryContent> : content}
  </NativeHistoryHost>;
  const top = Math.min(entry.frame.height, Math.max(0, entry.topInset));
  const bottom = Math.min(entry.frame.height - top, Math.max(0, entry.bottomInset));
  const clipProps = {
    pointerEvents: active && entry.interactive ? 'auto' : 'none',
    accessibilityElementsHidden: !active,
    importantForAccessibility: active ? 'auto' : 'no-hide-descendants',
  } as const;
  const backgroundColor = showWallpaper && active ? 'transparent' : surfaceColor;
  const opacity = active || covered ? 1 : 0;
  if (historyPane) return <PaneHistoryClip {...clipProps} {...historyPane}
    height={entry.frame.height - top - bottom} keyboardHeight={entry.keyboardHeight}
    contentTop={-top} contentHeight={entry.frame.height} style={[styles.clip, { top: entry.frame.top + top, backgroundColor, opacity }]}>
    {content}
  </PaneHistoryClip>;
  if (entry.keyboardHeight) return <KeyboardClip {...clipProps} height={entry.keyboardHeight}
    style={[styles.clip, { left: entry.frame.left, top: entry.frame.top + top,
      width: entry.frame.width, height: entry.frame.height - top - bottom, backgroundColor, opacity }]}
    contentStyle={{ position: 'absolute', top: -top, width: entry.frame.width, height: entry.frame.height }}>
    {content}
  </KeyboardClip>;
  return <View collapsable={false} {...clipProps}
    style={[styles.clip, { left: entry.frame.left, top: entry.frame.top + top,
      width: entry.frame.width, height: entry.frame.height - top - bottom, backgroundColor, opacity }]}>
    <View collapsable={false} style={{ position: 'absolute', top: -top, width: entry.frame.width, height: entry.frame.height }}>
      {content}
    </View>
  </View>;
});

function clearExpoImageMemoryCache(): void {
  try {
    const clear = ExpoImage?.clearMemoryCache;
    if (typeof clear !== 'function') return;
    void Promise.resolve(clear.call(ExpoImage)).catch((error: unknown) => {
      mobileDebugLog('warn', 'recovery', 'image memory cache clear failed', {
        code: 'EXPO_IMAGE_CLEAR_MEMORY_CACHE_FAILED',
        reason: error instanceof Error ? error.name : 'unknown',
      });
    });
  } catch (error) {
    mobileDebugLog('warn', 'recovery', 'image memory cache clear failed', {
      code: 'EXPO_IMAGE_CLEAR_MEMORY_CACHE_FAILED',
      reason: error instanceof Error ? error.name : 'unknown',
    });
  }
}

export function releaseAndroidIdleMemoryCaches(): void {
  if (Platform.OS !== 'android') return;
  clearExpoImageMemoryCache();
  clearWebViewRuntimeCache();
  runMemoryPressureReleasers();
}

export function RecentMessageHistoriesProvider({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  const { selected, appearance } = useWallpaper();
  const showWallpaper = selected !== 'none' && appearance?.visibility !== 0;
  const host = useRef<ViewInstance>(null);
  const namespace = useId();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const release = () => {
      releaseDetachedRemoteHistoryViews();
      releaseAndroidIdleMemoryCaches();
      return remoteSessionStore.releaseIdleMessageCaches();
    };
    const monitor = createHistoryPressureMonitor(release);
    const unsubscribeTasks = subscribeRecentTasks(() => {
      const task = getRecentTasks().at(-1);
      if (task) monitor.taskOpened(recentTaskKey(task.params));
    });
    const pressure = observeAndroidHistoryPressure(monitor.trim);
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = (state: string | null | undefined) => {
      pressure?.sync(state);
      setForeground(state === 'active');
      if (state !== 'active') {
        clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) {
        monitor.resume();
        timer = setInterval(monitor.sample, 30_000);
      }
    };
    const subscription = AppState.addEventListener('change', sync);
    const warning = AppState.addEventListener('memoryWarning', release);
    sync(AppState.currentState);
    return () => { clearInterval(timer); unsubscribeTasks(); subscription.remove(); warning.remove(); pressure?.remove(); };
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
  const hasNativeHistoryHost = Boolean(NativeHistoryHost);
  const allowed = useMemo(() => {
    const allKeys = tasks.map(task => recentTaskKey(task.params));
    const maxResident = hasNativeHistoryHost || Platform.OS !== 'android'
      ? IOS_MAX_RESIDENT_HISTORIES
      : ANDROID_MAX_RESIDENT_HISTORIES;
    const retained = new Set(allKeys.slice(-maxResident));
    if (coveredTaskKey && allKeys.includes(coveredTaskKey)) retained.add(coveredTaskKey);
    return retained;
  }, [tasks, hasNativeHistoryHost, coveredTaskKey]);
  useLayoutEffect(() => subscribeHistoryEvictions(key => {
    if (key === coveredTaskKey) return;
    setEntries(previous => {
      const cached = previous.get(key);
      if (!cached || cached.focused) return previous;
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
  }), [coveredTaskKey]);
  const publish = useCallback((entry: Entry) => {
    if (!allowed.has(entry.key)) return;
    setEntries(previous => {
      const cached = previous.get(entry.key);
      if (sameHistoryEntry(cached, entry)) return previous;
      if (!cached && !entry.ready) return previous;
      if (cached?.focused && !entry.focused && cached.owner !== entry.owner) return previous;
      const next = new Map(previous);
      if (entry.focused) for (const [key, other] of next) {
        if (key !== entry.key && other.focused) next.set(key, { ...other, focused: false });
      }
      next.set(entry.key, cached && !entry.ready
        ? { ...cached, owner: entry.owner, focused: entry.focused, navigation: entry.navigation, route: entry.route, ready: false, interactive: false }
        : entry);
      return next;
    });
  }, [allowed]);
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
    <SidebarToggleTouches active={isPaneDetailRoute(segments)}>
    <View ref={host} collapsable={false} style={styles.container}>
      {children}
      {[...entries].filter(([key]) => allowed.has(key)).map(([key, entry]) => (
        <ResidentHistoryItem
          key={key}
          entryKey={key}
          entry={entry}
          active={onTaskRoute && entry.focused}
          covered={key === coveredTaskKey}
          foreground={foreground}
          namespace={namespace}
          showWallpaper={showWallpaper}
          surfaceColor={colors.surface}
        />
      ))}
      {onTaskRoute ? [...overlays].map(([owner, content]) => <View key={owner}
        pointerEvents="box-none" style={styles.overlay}>{content}</View>) : null}
      {isPaneDetailRoute(segments) ? <SidebarToggleEcho /> : null}
    </View>
    </SidebarToggleTouches>
  </Context.Provider>;
}

export function RecentMessageHistories({ activeKey, children, topInset = 0, bottomInset = 0, interactive = true, ready = true, syncPaneWidth = false, keyboard = null, keyboardHeight }: {
  activeKey: string; children: ReactNode; topInset?: number; bottomInset?: number; interactive?: boolean; ready?: boolean;
  syncPaneWidth?: boolean;
  keyboard?: ScreenKeyboard | null;
  keyboardHeight?: KeyboardHeight;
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
  const [frame, setFrame] = useState<(Frame & { paneWidth: number; paneHeight: number }) | null>(null);
  const revision = useRef(0);
  const motion = useSessionPaneMotion();
  const measure = useCallback(() => {
    if (motion?.isSliding()) return;
    const version = ++revision.current;
    anchor.current?.measureInWindow((x, y, width, height) => {
      host.current?.measureInWindow((hostX, hostY) => {
        if (version !== revision.current || width <= 0 || height <= 0) return;
        const next = { left: x - hostX, top: y - hostY, width, height, paneWidth: viewport.width, paneHeight: viewport.height };
        setFrame(previous => previous && Object.keys(next).every(k => previous[k as keyof typeof next] === next[k as keyof typeof next]) ? previous : next);
      });
    });
  }, [host, motion, viewport.width, viewport.height]);
  useLayoutEffect(() => motion?.onSettle(measure), [motion, measure]);
  useLayoutEffect(() => { measure(); return () => { ++revision.current; }; }, [measure, focused, viewport.width, viewport.height]);
  useLayoutEffect(() => {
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
  const { detail } = useSessionPaneLayout();
  const paneRight = motion ? detail.x + detail.width : undefined;
  const measuredTop = frame?.top;
  const measuredHeight = frame && frame.paneHeight === viewport.height ? frame.height : undefined;
  const paneFrame = useMemo(
    () => paneRight !== undefined && measuredTop !== undefined && measuredHeight !== undefined
      ? { left: 0, top: measuredTop, width: viewport.width, height: measuredHeight } : null,
    [paneRight, viewport.width, measuredTop, measuredHeight],
  );
  const viewportValue = useMemo(
    () => ({ width: viewport.width, height: viewport.height }),
    [viewport.width, viewport.height],
  );
  const wrappedChildren = useMemo(() => {
    const list = keyboard ? <ChatKeyboardList keyboard={keyboard}>{children}</ChatKeyboardList> : children;
    return paneRight === undefined ? <PaneViewportProvider value={viewportValue}>{list}</PaneViewportProvider> : list;
  }, [viewportValue, paneRight, keyboard, children]);
  useLayoutEffect(() => {
    if (!frame || needsResidentHistoryUpgrade || (paneRight !== undefined && !paneFrame)) return;
    if (paneRight === undefined && Platform.OS === 'android' && syncPaneWidth && focused && ready && interactive && frame.paneWidth !== viewport.width) return;
    publish({ key: activeKey, owner, frame: paneFrame ?? frame, paneRight, collapsible: syncPaneWidth, viewportHeight: viewport.height, focused, ready, topInset, bottomInset, interactive, keyboardHeight, navigation, route,
      children: wrappedChildren });
  }, [publish, activeKey, owner, frame, paneFrame, paneRight, focused, ready, topInset, bottomInset, interactive, keyboardHeight, navigation, route, wrappedChildren, syncPaneWidth, viewport.width, viewport.height]);
  if (needsResidentHistoryUpgrade) return <View style={styles.container}>
    <MessageHistoryPositioning.Provider value={focused && context.foreground}>
      <MessageHistoryActive.Provider value={focused}>
        <MessageHistoryVisible.Provider value={focused}>{children}</MessageHistoryVisible.Provider>
      </MessageHistoryActive.Provider>
    </MessageHistoryPositioning.Provider>
  </View>;
  return <View ref={anchor} collapsable={false} pointerEvents={NativeHistorySlot ? 'auto' : 'none'} onLayout={measure} style={styles.container}>
    {NativeHistorySlot ? <NativeHistorySlot surfaceId={context.namespace + activeKey} selected
      pointerEvents={interactive && ready ? 'auto' : 'none'} style={StyleSheet.absoluteFill} /> : null}
  </View>;
}
const styles = StyleSheet.create({
  container: { flex: 1 },
  clip: { position: 'absolute', overflow: 'hidden', zIndex: 1 },
  overlay: { ...StyleSheet.absoluteFill, zIndex: 40 },
});

export const messageHistoryOverlayStaysMounted = !!NativeHistorySlot || needsResidentHistoryUpgrade;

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
    if (messageHistoryOverlayStaysMounted) return;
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
  return !enabled || messageHistoryOverlayStaysMounted ? children : null;
}
