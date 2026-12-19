import type { ViewInstance } from 'react-native';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Platform, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { GeometryContext } from '@/platform/geometryContext';
import { windowDivision, type LayoutRect } from '@/platform/windowGeometry';
import { spacing } from '@/theme/tokens';
import { updateConnectionNoticeVisibility } from './connectionNoticeDelay';

export function useDelayedConnectionNotice(active: boolean, immediate = false): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    return updateConnectionNoticeVisibility(active, ready, setReady, immediate);
  }, [active, ready, immediate]);
  return active && (immediate || ready);
}

type NoticeFrame = { top: number; left: number; width: number };
type Notice = NoticeFrame & { children: ReactNode };
const NoticeContext = createContext<{ publish: (id: string, notice: Notice | null) => void; host: RefObject<ViewInstance | null> } | null>(null);

export function ConnectionNoticeProvider({ children }: { children: ReactNode }) {
  const host = useRef<ViewInstance>(null);
  const [notices, setNotices] = useState(new Map<string, Notice>());
  const publish = useCallback((id: string, notice: Notice | null) => {
    setNotices((current) => {
      if (!notice && !current.has(id)) return current;
      const next = new Map(current);
      if (notice) next.set(id, notice); else next.delete(id);
      return next;
    });
  }, []);
  const value = useMemo(() => ({ publish, host }), [publish]);
  return <NoticeContext.Provider value={value}>
    <View ref={host} collapsable={false} style={styles.host}>
      {children}
      <View pointerEvents="box-none" style={styles.layer}>
        {[...notices].map(([id, notice]) => <PositionedNotice key={id} notice={notice} />)}
      </View>
    </View>
  </NoticeContext.Provider>;
}

function PositionedNotice({ notice }: { notice: Notice }) {
  const geometry = useContext(GeometryContext);
  const split = geometry && Platform.OS === 'android' ? windowDivision(geometry) : null;
  const { top, left, width } = notice;
  let frame = { top, left, width };
  if (split?.axis === 'vertical') {
    const within = (pane: LayoutRect) => {
      const start = Math.max(left, pane.x + spacing.md);
      const end = Math.min(left + width, pane.x + pane.width - spacing.md);
      return { top, left: start, width: end - start };
    };
    const first = within(split.first);
    const second = within(split.second);
    frame = first.width > second.width ? first : second;
    if (frame.width <= 0) return null;
  }
  return <View pointerEvents="box-none" style={[styles.overlay, frame]}>{notice.children}</View>;
}

export function ConnectionNoticeOverlay({ children }: { children: ReactNode }) {
  const context = useContext(NoticeContext);
  const id = useId();
  const anchor = useRef<ViewInstance>(null);
  const [frame, setFrame] = useState<NoticeFrame | null>(null);
  const [focused, setFocused] = useState(false);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));
  const { width, height } = useWindowDimensions();
  const measure = useCallback(() => {
    if (context?.host.current) anchor.current?.measureLayout(context.host.current, (x, y, width) => {
      const next = { top: y + spacing.sm, left: x + spacing.md, width: Math.max(0, width - spacing.md * 2) };
      setFrame(previous => previous?.top === next.top && previous.left === next.left && previous.width === next.width ? previous : next);
    });
  }, [context]);
  useEffect(() => { measure(); }, [measure, width, height, focused]);
  useEffect(() => {
    if (focused && frame !== null) context?.publish(id, { ...frame, children });
    else context?.publish(id, null);
    return () => context?.publish(id, null);
  }, [children, focused, id, context, frame]);
  return <View ref={anchor} collapsable={false} pointerEvents="none" onLayout={measure} style={styles.anchor} />;
}

const styles = StyleSheet.create({
  host: { flex: 1 },
  layer: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, zIndex: 20 },
  anchor: { height: 0 },
  overlay: { position: 'absolute' },
});
