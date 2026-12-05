import type { ViewInstance } from 'react-native';
import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSegments } from 'expo-router';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';
import { motionDuration } from '@/theme/tokens';
import { GestureDetector } from '@/platform/gestureHandler';
import { RemoteSessionStoreSubscriptionGate } from './remoteSessionStore';
import { sessionPaneLayout } from './sessionPaneLayout';
import { PaneEdgeInsetProvider, useSessionPaneDivider } from './SessionPaneDivider';

const PaneLayoutContext = createContext<ReturnType<typeof sessionPaneLayout> | null>(null);
type SidebarWidthPreference = { width: number | null; setWidth(width: number): void };
const SidebarWidthContext = createContext<SidebarWidthPreference | null>(null);

export function useSessionPaneLayout() {
  const geometry = useAdaptiveWindow();
  return useContext(PaneLayoutContext) ?? sessionPaneLayout(geometry);
}

type Frame = { left: number; top: number; width: number; height: number };
type Entry = { owner: string; kind: 'home' | 'detail'; frame: Frame; children: ReactNode };
const Context = createContext<{
  persistent: boolean;
  mounted: { current: boolean };
  publish(entry: Entry): void;
  unpublish(owner: string): void;
  host: React.RefObject<ViewInstance | null>;
} | null>(null);

export function useResidentHomeList(embedded = false) {
  const context = useContext(Context);
  // UIKit must find Home's list inside its covered screen during interactive
  // back, before JS focus changes. Keep that ownership at every window width.
  // Android retains the root host; modal drawers always stay in their surface.
  return { enabled: !!context && (embedded ? context.persistent : Platform.OS !== 'ios'), mounted: context?.mounted };
}

/** A native-docked Home already owns its whole list. Keep the list within that
 * surface in both orientations instead of moving it to the legacy root host. */
export function LocalHomeList({ children }: { children: ReactNode }) {
  return <Context.Provider value={null}>{children}</Context.Provider>;
}

/** Preserve the resident-list owner when route content is re-hosted above this
 * provider. React context follows the render destination, so an explicit bridge
 * is required for Android root overlays that otherwise fall back to an inline
 * Home list. */
export function useResidentHomeListContextBridge(children: ReactNode) {
  const context = useContext(Context);
  return useMemo(
    () => <Context.Provider value={context}>{children}</Context.Provider>,
    [children, context],
  );
}

/** One task-list width for the side column and the floating quick-switch
 * drawer: resizing either one is the same choice, with the same default and
 * drag range. Only a constrained window or an actual hinge can override it. */
export function useSessionSidebarWidthPreference(): SidebarWidthPreference {
  const context = useContext(SidebarWidthContext);
  const [width, setWidth] = useState<number | null>(null);
  return context ?? { width, setWidth };
}

/** The list lives above route lifetimes. Owners only supply its frame and props;
 * never key the host by route, session, or presentation width. */
export function ResidentHomeListProvider({ children }: { children: ReactNode }) {
  const geometry = useAdaptiveWindow();
  // Window preference, shared by retained routes and the floating drawer;
  // rotation clamps only the displayed width, so returning to a wide window
  // restores the user's choice.
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(null);
  const paneLayout = useMemo(() => sessionPaneLayout(geometry, sidebarWidth), [geometry, sidebarWidth]);
  const { persistent } = paneLayout;
  const segments = useSegments() as string[];
  const homeRoute = isHomeRoute(segments);
  // Android draws Home's list here. iOS keeps it in its own route, except in a
  // persistent (wide/split) layout, where Home is hosted as the side column and
  // publishes its list to this host.
  const rootHome = Platform.OS !== 'ios';
  const host = useRef<ViewInstance>(null);
  const mounted = useRef(false);
  const [entry, setEntry] = useState<Entry | null>(null);
  // Decide by the owner that published the entry, not by the current route alone:
  // when the user returns Home while a detail screen is still mounted, that
  // detail entry must stay hidden instead of covering the home list with stale
  // content at the sidebar frame.
  // A home entry is only live while the route is actually Home; a detail entry
  // only while a detail pane is on screen. Testing the entry's origin alone
  // would keep a retained list visible on settings and other plain routes.
  const visible = entry
    ? entry.kind === 'home'
      ? homeRoute && (rootHome || persistent)
      : persistent && isPaneDetailRoute(segments)
    : false;
  const reduceMotion = useReduceMotionEnabled();
  const publish = useCallback((next: Entry) => { setEntry(next); }, []);
  const unpublish = useCallback((owner: string) => {
    setEntry(current => current?.owner === owner ? null : current);
  }, []);
  const context = useMemo(() => ({ persistent, mounted, publish, unpublish, host }), [persistent, publish, unpublish]);
  const widthPreference = useMemo(() => ({ width: sidebarWidth, setWidth: setSidebarWidth }), [sidebarWidth]);
  useLayoutEffect(() => {
    mounted.current = !!entry;
  }, [entry]);
  // The root holds both panes, so the edge's drag band can let taps through to
  // either side. Keep the detector mounted: toggling it would remount the app.
  const divider = useSessionPaneDivider({
    enabled: visible && !homeRoute, width: paneLayout.sidebarWidth, bounds: paneLayout.resizeBounds ?? null,
    left: paneLayout.detail.x, top: geometry.insets.top, bottom: geometry.insets.bottom, onResize: setSidebarWidth,
  });
  return <SidebarWidthContext.Provider value={widthPreference}>
    <PaneLayoutContext.Provider value={paneLayout}><Context.Provider value={context}>
    <PaneEdgeInsetProvider value={divider.rowInset}>
    <GestureDetector gesture={divider.gesture}>
    <View ref={host} collapsable={false} style={styles.root}>
      {children}
      {entry ? <Animated.View collapsable={false} pointerEvents={visible ? 'box-none' : 'none'}
        accessibilityElementsHidden={!visible}
        importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
        style={[styles.host, entry.frame, {
          transitionProperty: ['left', 'top', 'width', 'height'],
          // The measured slot already follows the divider. Do not start a
          // second size animation when the final asynchronous measure arrives
          // after release; keep the sidebar's native host above the route.
          transitionDuration: !persistent && reduceMotion === false ? motionDuration.fast : 0,
        }, { opacity: visible ? 1 : 0 }]}>
        <AnimationVisibilityProvider visible={visible}>
          <RemoteSessionStoreSubscriptionGate enabled={visible}>{entry.children}</RemoteSessionStoreSubscriptionGate>
        </AnimationVisibilityProvider>
      </Animated.View> : null}
      {divider.edge}
    </View>
    </GestureDetector>
    </PaneEdgeInsetProvider>
  </Context.Provider></PaneLayoutContext.Provider>
  </SidebarWidthContext.Provider>;
}

/** A route supplies a measuring slot, not another native list. Its header stays
 * in the native navigation hierarchy, outside the list's touch bounds. */
export function ResidentHomeList({ children, focused, top, left, right }: {
  children: ReactNode; focused: boolean; top: number; left: number; right: number;
}) {
  const context = useContext(Context);
  const unpublish = context?.unpublish;
  const owner = useId();
  const segments = useSegments() as string[];
  // The entry carries the origin it was mounted under, not the current route:
  // a retained detail list must stay a detail entry after the route returns to
  // Home, otherwise it would publish itself as a home list and cover Home's own.
  const kindRef = useRef<Entry['kind']>(isHomeRoute(segments) ? 'home' : 'detail');
  const anchor = useRef<ViewInstance>(null);
  const latest = useRef({ children, focused });
  latest.current = { children, focused };
  const measureRevision = useRef(0);
  const measure = useCallback(() => {
    const revision = ++measureRevision.current;
    if (!context || !latest.current.focused || !context.host.current) return;
    anchor.current?.measureInWindow((x, y, width, height) => {
      context.host.current?.measureInWindow((hostX, hostY) => {
        if (revision !== measureRevision.current || !latest.current.focused || width <= 0 || height <= 0) return;
        context.publish({ owner, kind: kindRef.current, frame: { left: x - hostX, top: y - hostY, width, height }, children: latest.current.children });
      });
    });
  }, [context, owner]);
  useLayoutEffect(() => {
    measure();
    return () => { ++measureRevision.current; };
  }, [measure, children, focused, top, left, right]);
  // iOS Home lives in its native route, so an unmounted drawer has no successor
  // in this host. Android retains the root list through route-owner handoffs.
  // Layout/prop updates keep the live list; an old owner cannot clear a new one.
  useLayoutEffect(() => {
    if (Platform.OS === 'ios') return () => { unpublish?.(owner); };
  }, [unpublish, owner]);
  return <View ref={anchor} collapsable={false} pointerEvents="none" onLayout={measure}
    style={{ flex: 1, marginTop: top, marginLeft: -left, marginRight: -right }} />;
}
/** The home route: the task list plus a teammate's own chat live here. */
function isHomeRoute(segments: string[]) {
  return segments.length === 0 || segments[0] === 'index'
    || (segments[0] === 'devices' && (segments.length === 1 || segments[1] === 'index'));
}
/** Routes shown beside the resident list: tasks (including a teammate's own
 * chat) and group chats, which share one teammate list with them. */
function isPaneDetailRoute(segments: string[]) {
  if (segments[0] === 'sessions') return segments[1] === '[sessionId]' || segments[1] === 'new';
  return segments[0] === 'companions' && segments[1] === 'groups' && segments[2] === '[groupId]';
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  host: { position: 'absolute', zIndex: 1 },
});
