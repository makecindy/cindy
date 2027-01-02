import type { ViewInstance } from 'react-native';
import { createContext, startTransition, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSegments } from 'expo-router';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useStableCallback } from '@/hooks/useStableCallback';
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';
import { motionDuration } from '@/theme/tokens';
import { GestureDetector } from '@/platform/gestureHandler';
import { RemoteSessionStoreSubscriptionGate } from './remoteSessionStore';
import { HomeDrawerPreviewHost } from './HomeDrawerPreview';
import { sessionPaneLayout } from './sessionPaneLayout';
import { isPaneDetailRoute } from './taskListNavigationPolicy';
import { SIDEBAR_COLLAPSE_THRESHOLD } from './taskListWidth';
import { readSessionSidebarPreferences, writeSessionSidebarPreferences } from './sessionSidebarPreferences';
import { PANE_DIVIDER_BAND, PaneEdgeInsetProvider, useSessionPaneDivider, type PaneTrack } from './SessionPaneDivider';
import { PaneColumnClip, useSessionPaneMotion } from './sessionPaneMotion';
import { SidebarCollapsedIntentContext, useSessionSidebarCollapsedIntent, type SessionSidebarToggleState } from './sessionSidebarIntent';

const PaneLayoutContext = createContext<ReturnType<typeof sessionPaneLayout> | null>(null);
type SidebarWidthPreference = { width: number | null; setWidth(width: number): void };
const SidebarWidthContext = createContext<SidebarWidthPreference | null>(null);
const SidebarToggleContext = createContext<SessionSidebarToggleState | undefined>(undefined);
type SidebarColumn = { width: number; open: boolean; live: boolean; dismissed: boolean };
const SidebarColumnContext = createContext<SidebarColumn | null>(null);

export function useSessionPaneLayout() {
  const geometry = useAdaptiveWindow();
  return useContext(PaneLayoutContext) ?? sessionPaneLayout(geometry);
}

export function useSessionSidebarToggleControl() {
  return useContext(SidebarToggleContext);
}

export function useSlidingSidebarColumn() {
  return useContext(SidebarColumnContext);
}

type Frame = { left: number; top: number; width: number; height: number };
type Entry = { owner: string; frame: Frame; children: ReactNode; yielding: boolean };
const Context = createContext<{
  persistent: boolean;
  columnLeft: number;
  mounted: { current: boolean };
  publish(entry: Entry): void;
  unpublish(owner: string): void;
  endYield(owner: string): void;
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
  const collapsed = useSessionSidebarCollapsedIntent();
  return useMemo(
    () => <Context.Provider value={context}>
      <SidebarCollapsedIntentContext.Provider value={collapsed}>{children}</SidebarCollapsedIntentContext.Provider>
    </Context.Provider>,
    [children, context, collapsed],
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
  const [settledCollapsed, setSettledCollapsed] = useState(false);
  const [columnLive, setColumnLive] = useState(true);
  const motion = useSessionPaneMotion();
  const reduceMotion = useReduceMotionEnabled();
  const sidebarWidthRef = useRef<number | null>(null);
  const applySidebarWidth = useCallback((width: number | null) => {
    sidebarWidthRef.current = width;
    setSidebarWidthState(width);
  }, []);
  const sidebarCollapsedRef = useRef(false);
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
          if (!motion?.isSliding()) setSidebarWidthState(stored.width);
        }
      }
      if (!touchedCollapsedRef.current && stored.collapsed) {
        sidebarCollapsedRef.current = true;
        setSidebarCollapsedState(true);
        setSettledCollapsed(true);
      }
    });
    return () => { active = false; };
  }, [motion]);
  const segments = useSegments() as string[];
  const detailRoute = isPaneDetailRoute(segments);
  const paneLayout = useMemo(
    () => sessionPaneLayout(geometry, sidebarWidth, detailRoute && settledCollapsed),
    [geometry, sidebarWidth, detailRoute, settledCollapsed],
  );
  const expandedLayout = useMemo(() => sessionPaneLayout(geometry, sidebarWidth), [geometry, sidebarWidth]);
  const expandedEdge = expandedLayout.detail.x;
  const collapsedEdge = expandedEdge - expandedLayout.sidebarWidth - expandedLayout.sidebarGap;
  const { persistent, canCollapseSidebar, sidebarCollapsed: collapsed } = paneLayout;
  const settledShut = canCollapseSidebar && settledCollapsed;
  const sidebarShut = canCollapseSidebar && sidebarCollapsed;
  const restingEdge = settledShut ? collapsedEdge : expandedEdge;
  const openEdge = () => sessionPaneLayout(geometry, sidebarWidthRef.current).detail.x;
  const targetEdge = () => canCollapseSidebar && sidebarCollapsedRef.current ? collapsedEdge : openEdge();
  const commitSidebarWidth = useCallback((width: number) => {
    touchedWidthRef.current = true;
    applySidebarWidth(width);
    void writeSessionSidebarPreferences({ width });
  }, [applySidebarWidth]);
  const handleDividerStart = useCallback(() => {
    preDragWidthRef.current = sidebarWidthRef.current;
    hasPreDragWidthRef.current = true;
  }, []);
  const handleDividerResize = useCallback((width: number) => {
    applySidebarWidth(width);
  }, [applySidebarWidth]);
  const handleDividerEnd = useCallback((width: number) => {
    hasPreDragWidthRef.current = false;
    commitSidebarWidth(width);
  }, [commitSidebarWidth]);
  const handleDividerCancel = useCallback(() => {
    if (!hasPreDragWidthRef.current) return;
    hasPreDragWidthRef.current = false;
    applySidebarWidth(preDragWidthRef.current);
  }, [applySidebarWidth]);
  const handleDividerCollapse = useCallback((restoreWidth: number) => {
    const wasDragging = hasPreDragWidthRef.current;
    const restored = wasDragging ? preDragWidthRef.current : restoreWidth;
    hasPreDragWidthRef.current = false;
    if (!wasDragging) touchedWidthRef.current = true;
    touchedCollapsedRef.current = true;
    sidebarCollapsedRef.current = true;
    applySidebarWidth(restored);
    setSidebarCollapsedState(true);
    setSettledCollapsed(true);
    void writeSessionSidebarPreferences(wasDragging ? { collapsed: true } : { width: restored, collapsed: true });
  }, [applySidebarWidth]);
  const settle = useStableCallback(() => {
    setSidebarWidthState(sidebarWidthRef.current);
    setSettledCollapsed(sidebarCollapsedRef.current);
    setSidebarCollapsedState(sidebarCollapsedRef.current);
  });
  const resettle = useStableCallback(() => {
    if (!motion?.isSliding()) return motion?.snapTo(restingEdge);
    settle();
    motion.settleAt(targetEdge());
  });
  useLayoutEffect(() => resettle(), [motion, geometry, resettle]);
  useLayoutEffect(() => {
    if (motion && !motion.isSliding()) motion.snapTo(restingEdge);
  }, [motion, restingEdge]);
  useLayoutEffect(() => motion?.onSettle(() => startTransition(settle)), [motion, settle]);
  useEffect(() => { startTransition(() => setColumnLive(!settledShut)); }, [settledShut]);
  const tracked = !!motion && detailRoute;
  const slides = tracked && reduceMotion === false;
  const toggleSidebar = useStableCallback((origin?: ViewInstance | null) => {
    if (!canCollapseSidebar) return;
    const nextCollapsed = !sidebarCollapsedRef.current;
    sidebarCollapsedRef.current = nextCollapsed;
    touchedCollapsedRef.current = true;
    if (slides) {
      const underway = motion.isSliding();
      motion.slideTo(targetEdge(), underway ? undefined : openEdge());
      if (!underway) motion.echo(origin, nextCollapsed ? openEdge() : collapsedEdge, toggleSidebar);
      queueMicrotask(() => setSidebarCollapsedState(nextCollapsed));
    } else {
      setSettledCollapsed(nextCollapsed);
      setSidebarCollapsedState(nextCollapsed);
    }
    void writeSessionSidebarPreferences({ collapsed: nextCollapsed });
  });
  useLayoutEffect(
    () => motion?.setStops(slides && canCollapseSidebar ? { open: expandedEdge, shut: collapsedEdge } : null),
    [motion, slides, canCollapseSidebar, expandedEdge, collapsedEdge],
  );
  const sidebarToggle = useMemo(() => ({ onToggle: toggleSidebar }), [toggleSidebar]);
  const homeRoute = segments.length === 0 || segments[0] === 'index'
    || (segments[0] === 'devices' && (segments.length === 1 || segments[1] === 'index'));
  const rootHome = Platform.OS !== 'ios';
  const homeShown = rootHome && homeRoute;
  const columnShown = persistent && detailRoute;
  const visible = homeShown || (columnShown && !(collapsed && sidebarShut));
  const live = homeShown || (columnShown && (motion ? columnLive : !collapsed));
  const host = useRef<ViewInstance>(null);
  const mounted = useRef(false);
  const [entry, setEntry] = useState<Entry | null>(null);
  const publish = useCallback((next: Entry) => { setEntry(next); }, []);
  const unpublish = useCallback((owner: string) => {
    setEntry(current => current?.owner === owner ? null : current);
  }, []);
  const endYield = useCallback((owner: string) => {
    setEntry(current => current?.owner === owner && current.yielding ? { ...current, yielding: false } : current);
  }, []);
  const context = useMemo(() => ({ persistent, columnLeft: collapsedEdge, mounted, publish, unpublish, endYield, host }), [persistent, collapsedEdge, publish, unpublish, endYield]);
  const widthPreference = useMemo(() => ({ width: sidebarWidth, setWidth: commitSidebarWidth }), [sidebarWidth, commitSidebarWidth]);
  useLayoutEffect(() => {
    mounted.current = !!entry;
  }, [entry]);
  const slideOrSettle = (edge: number) => {
    if (slides) motion.slideTo(edge);
    else motion?.settleAt(edge);
  };
  const releaseDivider = useStableCallback((released: number) => {
    if (!motion?.release()) return;
    const bounds = paneLayout.resizeBounds;
    if (!bounds) return motion.snapTo(restingEdge);
    touchedCollapsedRef.current = true;
    if (canCollapseSidebar && released < SIDEBAR_COLLAPSE_THRESHOLD) {
      sidebarCollapsedRef.current = true;
      void writeSessionSidebarPreferences({ collapsed: true });
      slideOrSettle(collapsedEdge);
      return;
    }
    const width = Math.round(Math.max(bounds.min, Math.min(bounds.max, released)));
    touchedWidthRef.current = true;
    sidebarWidthRef.current = width;
    sidebarCollapsedRef.current = false;
    void writeSessionSidebarPreferences({ width, collapsed: false });
    slideOrSettle(collapsedEdge + width);
  });
  const abortDivider = useStableCallback(() => {
    if (motion?.release()) slideOrSettle(targetEdge());
  });
  const { min, max } = paneLayout.resizeBounds ?? { min: 0, max: 0 };
  const track = useMemo<PaneTrack | undefined>(() => motion && tracked
    ? { motion, origin: collapsedEdge, min, max, onRelease: releaseDivider, onAbort: abortDivider } : undefined,
  [motion, tracked, collapsedEdge, min, max, releaseDivider, abortDivider]);
  const divider = useSessionPaneDivider({
    enabled: visible && !homeRoute,
    paused: collapsed !== sidebarShut,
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
    track,
  });
  const rowInset = motion && detailRoute && expandedLayout.resizeBounds ? PANE_DIVIDER_BAND / 2 : divider.rowInset;
  const column = useMemo(() => persistent && tracked ? {
    width: expandedLayout.sidebarWidth,
    open: !(settledShut && sidebarShut),
    live: columnLive,
    dismissed: sidebarShut,
  } : null, [persistent, tracked, expandedLayout.sidebarWidth, settledShut, sidebarShut, columnLive]);
  const homeListHost = entry ? <AnimationVisibilityProvider visible={live}>
    <RemoteSessionStoreSubscriptionGate enabled={live && !entry.yielding}>{entry.children}</RemoteSessionStoreSubscriptionGate>
  </AnimationVisibilityProvider> : null;
  return <SidebarToggleContext.Provider value={detailRoute && canCollapseSidebar ? sidebarToggle : undefined}>
    <SidebarCollapsedIntentContext.Provider value={sidebarShut}><SidebarColumnContext.Provider value={column}>
    <SidebarWidthContext.Provider value={widthPreference}>
    <PaneLayoutContext.Provider value={paneLayout}><Context.Provider value={context}>
    <PaneEdgeInsetProvider value={rowInset}>
    <GestureDetector gesture={divider.gesture}>
    <View ref={host} collapsable={false} style={styles.root}>
      <HomeDrawerPreviewHost visible={homeShown}>
      {children}
      {entry ? <Animated.View collapsable={false} pointerEvents={visible ? 'box-none' : 'none'}
        accessibilityElementsHidden={!visible}
        importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
        style={[styles.host, entry.frame, {
          transitionProperty: ['left', 'top', 'width', 'height'],
          transitionDuration: !persistent && reduceMotion === false ? motionDuration.fast : 0,
        }, { opacity: visible || (motion && columnShown) ? 1 : 0 }]}>
        {motion ? <PaneColumnClip motion={motion} left={entry.frame.left} width={entry.frame.width} still={homeRoute}>
          {homeListHost}
        </PaneColumnClip> : homeListHost}
      </Animated.View> : null}
      {divider.edge}
      </HomeDrawerPreviewHost>
    </View>
    </GestureDetector>
    </PaneEdgeInsetProvider>
  </Context.Provider></PaneLayoutContext.Provider>
  </SidebarWidthContext.Provider></SidebarColumnContext.Provider></SidebarCollapsedIntentContext.Provider></SidebarToggleContext.Provider>;
}

export function ResidentHomeList({ children, focused, top, left, right, column = false, yielding = false }: {
  children: ReactNode; focused: boolean; top: number; left: number; right: number; column?: boolean; yielding?: boolean;
}) {
  const context = useContext(Context);
  const unpublish = context?.unpublish;
  const endYield = context?.endYield;
  const owner = useId();
  const anchor = useRef<ViewInstance>(null);
  const latest = useRef({ children, focused, yielding });
  latest.current = { children, focused, yielding };
  const measureRevision = useRef(0);
  const measure = useCallback(() => {
    const revision = ++measureRevision.current;
    if (!context || !latest.current.focused || !context.host.current) return;
    anchor.current?.measureInWindow((x, y, width, height) => {
      context.host.current?.measureInWindow((hostX, hostY) => {
        if (revision !== measureRevision.current || !latest.current.focused || width <= 0 || height <= 0) return;
        context.publish({ owner, frame: { left: column ? context.columnLeft : x - hostX, top: y - hostY, width, height }, children: latest.current.children, yielding: latest.current.yielding });
      });
    });
  }, [context, owner, column]);
  useLayoutEffect(() => {
    measure();
    return () => { ++measureRevision.current; };
  }, [measure, children, focused, top, left, right, yielding]);
  useLayoutEffect(() => {
    if (yielding) return () => { endYield?.(owner); };
  }, [yielding, endYield, owner]);
  useLayoutEffect(() => {
    if (Platform.OS === 'ios') return () => { unpublish?.(owner); };
  }, [unpublish, owner]);
  return <View ref={anchor} collapsable={false} pointerEvents="none" onLayout={measure}
    style={{ flex: 1, marginTop: top, marginLeft: -left, marginRight: -right }} />;
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  host: { position: 'absolute', zIndex: 1 },
});
