import type { ViewInstance } from 'react-native';
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { isPaneDetailRoute } from './taskListNavigationPolicy';
import { SIDEBAR_COLLAPSE_THRESHOLD } from './taskListWidth';
import { readSessionSidebarPreferences, writeSessionSidebarPreferences } from './sessionSidebarPreferences';
import { PaneEdgeInsetProvider, useSessionPaneDivider } from './SessionPaneDivider';

const PaneLayoutContext = createContext<ReturnType<typeof sessionPaneLayout> | null>(null);
type SidebarWidthPreference = { width: number | null; setWidth(width: number): void };
const SidebarWidthContext = createContext<SidebarWidthPreference | null>(null);
type SidebarToggleSetter = (collapsed: boolean) => void;
const SidebarToggleContext = createContext<SidebarToggleSetter | undefined>(undefined);

export function useSessionPaneLayout() {
  const geometry = useAdaptiveWindow();
  return useContext(PaneLayoutContext) ?? sessionPaneLayout(geometry);
}

export function useSessionSidebarToggle() {
  return useContext(SidebarToggleContext);
}

export function useSessionSidebarToggleControl() {
  const paneLayout = useSessionPaneLayout();
  const setCollapsed = useSessionSidebarToggle();
  return useMemo(() => {
    if (!paneLayout.canCollapseSidebar || !setCollapsed) return undefined;
    return {
      collapsed: paneLayout.sidebarCollapsed,
      onToggle: () => setCollapsed(!paneLayout.sidebarCollapsed),
    };
  }, [paneLayout.canCollapseSidebar, paneLayout.sidebarCollapsed, setCollapsed]);
}

type Frame = { left: number; top: number; width: number; height: number };
type Entry = { owner: string | null; frame: Frame; children: ReactNode };
const Context = createContext<{
  persistent: boolean;
  mounted: { current: boolean };
  publish(entry: Entry): void;
  unpublish(owner: string): void;
  host: React.RefObject<ViewInstance | null>;
} | null>(null);

export function useResidentHomeList(embedded = false) {
  const context = useContext(Context);
  return { enabled: !!context && (embedded ? context.persistent : Platform.OS !== 'ios'), mounted: context?.mounted };
}

export function LocalHomeList({ children }: { children: ReactNode }) {
  return <Context.Provider value={null}>{children}</Context.Provider>;
}

export function useResidentHomeListContextBridge(children: ReactNode) {
  const context = useContext(Context);
  return useMemo(
    () => <Context.Provider value={context}>{children}</Context.Provider>,
    [children, context],
  );
}

export function useSessionSidebarWidthPreference(): SidebarWidthPreference {
  const context = useContext(SidebarWidthContext);
  const [width, setWidth] = useState<number | null>(null);
  return context ?? { width, setWidth };
}

export function ResidentHomeListProvider({ children }: { children: ReactNode }) {
  const geometry = useAdaptiveWindow();
  const [sidebarWidth, setSidebarWidthState] = useState<number | null>(null);
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(false);
  const sidebarWidthRef = useRef<number | null>(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const touchedWidthRef = useRef(false);
  const touchedCollapsedRef = useRef(false);
  const preDragWidthRef = useRef<number | null>(null);
  const hasPreDragWidthRef = useRef(false);
  useEffect(() => {
    let active = true;
    void readSessionSidebarPreferences().then(stored => {
      if (!active || !stored) return;
      if (!touchedWidthRef.current && stored.width !== null) {
        if (hasPreDragWidthRef.current) {
          preDragWidthRef.current = stored.width;
        } else {
          sidebarWidthRef.current = stored.width;
          setSidebarWidthState(stored.width);
        }
      }
      if (!touchedCollapsedRef.current && stored.collapsed) setSidebarCollapsedState(true);
    });
    return () => { active = false; };
  }, []);
  const segments = useSegments() as string[];
  const detailRoute = isPaneDetailRoute(segments);
  const paneLayout = useMemo(
    () => sessionPaneLayout(geometry, sidebarWidth, detailRoute && sidebarCollapsed),
    [geometry, sidebarWidth, detailRoute, sidebarCollapsed],
  );
  const { persistent, canCollapseSidebar, sidebarCollapsed: collapsed } = paneLayout;
  const commitSidebarWidth = useCallback((width: number) => {
    touchedWidthRef.current = true;
    sidebarWidthRef.current = width;
    setSidebarWidthState(width);
    void writeSessionSidebarPreferences({ width });
  }, []);
  const handleDividerStart = useCallback(() => {
    preDragWidthRef.current = sidebarWidthRef.current;
    hasPreDragWidthRef.current = true;
  }, []);
  const handleDividerResize = useCallback((width: number) => {
    setSidebarWidthState(width);
  }, []);
  const handleDividerEnd = useCallback((width: number) => {
    hasPreDragWidthRef.current = false;
    commitSidebarWidth(width);
  }, [commitSidebarWidth]);
  const handleDividerCancel = useCallback(() => {
    if (!hasPreDragWidthRef.current) return;
    hasPreDragWidthRef.current = false;
    sidebarWidthRef.current = preDragWidthRef.current;
    setSidebarWidthState(preDragWidthRef.current);
  }, []);
  const handleDividerCollapse = useCallback((restoreWidth: number) => {
    const wasDragging = hasPreDragWidthRef.current;
    const restored = wasDragging ? preDragWidthRef.current : restoreWidth;
    hasPreDragWidthRef.current = false;
    if (!wasDragging) touchedWidthRef.current = true;
    touchedCollapsedRef.current = true;
    sidebarWidthRef.current = restored;
    setSidebarWidthState(restored);
    setSidebarCollapsedState(true);
    void writeSessionSidebarPreferences(wasDragging ? { collapsed: true } : { width: restored, collapsed: true });
  }, []);
  const setSidebarCollapsed = useCallback((nextCollapsed: boolean) => {
    if (!canCollapseSidebar) return;
    touchedCollapsedRef.current = true;
    setSidebarCollapsedState(nextCollapsed);
    void writeSessionSidebarPreferences({ collapsed: nextCollapsed });
  }, [canCollapseSidebar]);
  const homeRoute = segments.length === 0 || segments[0] === 'index'
    || (segments[0] === 'devices' && (segments.length === 1 || segments[1] === 'index'));
  const rootHome = Platform.OS !== 'ios';
  const visible = (rootHome && homeRoute)
    || (persistent && !collapsed && detailRoute);
  const host = useRef<ViewInstance>(null);
  const mounted = useRef(false);
  const [entry, setEntry] = useState<Entry | null>(null);
  const listVisible = visible && entry?.owner != null;
  const reduceMotion = useReduceMotionEnabled();
  const publish = useCallback((next: Entry) => { setEntry(next); }, []);
  const unpublish = useCallback((owner: string) => {
    setEntry(current => {
      if (current?.owner !== owner) return current;
      return Platform.OS === 'android' ? { ...current, owner: null } : null;
    });
  }, []);
  const context = useMemo(() => ({ persistent, mounted, publish, unpublish, host }), [persistent, publish, unpublish]);
  const widthPreference = useMemo(() => ({ width: sidebarWidth, setWidth: commitSidebarWidth }), [sidebarWidth, commitSidebarWidth]);
  useLayoutEffect(() => {
    mounted.current = !!entry;
  }, [entry]);
  const divider = useSessionPaneDivider({
    enabled: visible && !homeRoute,
    width: paneLayout.sidebarWidth,
    bounds: paneLayout.resizeBounds ?? null,
    left: paneLayout.detail.x,
    top: geometry.insets.top,
    bottom: geometry.insets.bottom,
    onResize: handleDividerResize,
    onResizeStart: handleDividerStart,
    onResizeEnd: handleDividerEnd,
    onResizeCancel: handleDividerCancel,
    onCollapse: canCollapseSidebar ? handleDividerCollapse : undefined,
    collapseThreshold: SIDEBAR_COLLAPSE_THRESHOLD,
  });
  return <SidebarToggleContext.Provider value={detailRoute && canCollapseSidebar ? setSidebarCollapsed : undefined}>
    <SidebarWidthContext.Provider value={widthPreference}>
    <PaneLayoutContext.Provider value={paneLayout}><Context.Provider value={context}>
    <PaneEdgeInsetProvider value={divider.rowInset}>
    <GestureDetector gesture={divider.gesture}>
    <View ref={host} collapsable={false} style={styles.root}>
      {children}
      {entry ? <Animated.View collapsable={false} pointerEvents={listVisible ? 'box-none' : 'none'}
        accessibilityElementsHidden={!listVisible}
        importantForAccessibility={listVisible ? 'auto' : 'no-hide-descendants'}
        style={[styles.host, entry.frame, {
          transitionProperty: ['left', 'top', 'width', 'height'],
          transitionDuration: !persistent && reduceMotion === false ? motionDuration.fast : 0,
        }, { opacity: listVisible ? 1 : 0 }]}>
        <AnimationVisibilityProvider visible={listVisible}>
          <RemoteSessionStoreSubscriptionGate enabled={listVisible}>{entry.children}</RemoteSessionStoreSubscriptionGate>
        </AnimationVisibilityProvider>
      </Animated.View> : null}
      {divider.edge}
    </View>
    </GestureDetector>
    </PaneEdgeInsetProvider>
  </Context.Provider></PaneLayoutContext.Provider>
  </SidebarWidthContext.Provider></SidebarToggleContext.Provider>;
}

export function ResidentHomeList({ children, focused, top, left, right }: {
  children: ReactNode; focused: boolean; top: number; left: number; right: number;
}) {
  const context = useContext(Context);
  const unpublish = context?.unpublish;
  const owner = useId();
  const anchor = useRef<ViewInstance>(null);
  const latest = useRef({ children, focused });
  latest.current = { children, focused };
  const measureRevision = useRef(0);
  const measureAfterCommit = useRef(false);
  const measure = useCallback(() => {
    const revision = ++measureRevision.current;
    measureAfterCommit.current = false;
    if (!context || !latest.current.focused) return;
    if (!context.host.current || !anchor.current) {
      measureAfterCommit.current = true;
      return;
    }
    anchor.current.measureInWindow((x, y, width, height) => {
      context.host.current?.measureInWindow((hostX, hostY) => {
        if (revision !== measureRevision.current || !latest.current.focused || width <= 0 || height <= 0) return;
        context.publish({ owner, frame: { left: x - hostX, top: y - hostY, width, height }, children: latest.current.children });
      });
    });
  }, [context, owner]);
  useLayoutEffect(() => {
    measure();
    return () => { ++measureRevision.current; };
  }, [measure, children, focused, top, left, right]);
  useEffect(() => {
    if (measureAfterCommit.current) measure();
  }, [focused, measure]);
  const releaseOnExit = Platform.OS === 'ios' || (Platform.OS === 'android' && focused);
  useLayoutEffect(() => {
    if (releaseOnExit) return () => { unpublish?.(owner); };
  }, [unpublish, owner, releaseOnExit]);
  return <View ref={anchor} collapsable={false} pointerEvents="none" onLayout={measure}
    style={{ flex: 1, marginTop: top, marginLeft: -left, marginRight: -right }} />;
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  host: { position: 'absolute', zIndex: 1 },
});
