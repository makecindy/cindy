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
import { PaneEdgeInsetProvider, useSessionPaneDivider } from './SessionPaneDivider';

const PaneLayoutContext = createContext<ReturnType<typeof sessionPaneLayout> | null>(null);
type SidebarWidthPreference = { width: number | null; setWidth(width: number): void };
const SidebarWidthContext = createContext<SidebarWidthPreference | null>(null);

export function useSessionPaneLayout() {
  const geometry = useAdaptiveWindow();
  return useContext(PaneLayoutContext) ?? sessionPaneLayout(geometry);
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
  const [sidebarWidth, setSidebarWidth] = useState<number | null>(null);
  const paneLayout = useMemo(() => sessionPaneLayout(geometry, sidebarWidth), [geometry, sidebarWidth]);
  const { persistent } = paneLayout;
  const segments = useSegments() as string[];
  const homeRoute = segments.length === 0 || segments[0] === 'index'
    || (segments[0] === 'devices' && (segments.length === 1 || segments[1] === 'index'));
  const rootHome = Platform.OS !== 'ios';
  const visible = (rootHome && homeRoute)
    || (persistent && isPaneDetailRoute(segments));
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
  const widthPreference = useMemo(() => ({ width: sidebarWidth, setWidth: setSidebarWidth }), [sidebarWidth]);
  useLayoutEffect(() => {
    mounted.current = !!entry;
  }, [entry]);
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
  </SidebarWidthContext.Provider>;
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
function isPaneDetailRoute(segments: string[]) {
  if (segments[0] === 'sessions') return segments[1] === '[sessionId]' || segments[1] === 'new';
  return segments[0] === 'companions' && segments[1] === 'groups' && segments[2] === '[groupId]';
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  host: { position: 'absolute', zIndex: 1 },
});
