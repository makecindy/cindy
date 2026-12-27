import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PanResponder, StyleSheet, View } from 'react-native';
import { runOnJS } from 'react-native-reanimated';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { subscribeAppForegroundState } from '@/platform/appForegroundState';
import { Gesture } from '@/platform/gestureHandler';
import { useTranslation } from 'react-i18next';
import { spacing } from '@/theme/tokens';

export const PANE_DIVIDER_BAND = 48;
const ACTIVE_OFFSET = 8;

const PaneEdgeInsetContext = createContext(0);
export const PaneEdgeInsetProvider = PaneEdgeInsetContext.Provider;
export function usePaneEdgeInset() {
  return useContext(PaneEdgeInsetContext);
}

type PaneResize = {
  enabled: boolean;
  width: number;
  left: number;
  getLeft?: () => number;
  top: number;
  bottom: number;
  bounds: { min: number; max: number } | null;
  onResize(width: number): void;
  onResizeStart?: () => void;
  onResizeEnd?: (width: number) => void;
  onResizeCancel?: () => void;
  onCollapse?: (restoreWidth: number) => void;
  collapseThreshold?: number;
  elastic?: { onStretch(overflow: number): void; onSettle(): void };
};

export function useSessionPaneDivider({
  enabled,
  width,
  left,
  getLeft,
  top,
  bottom,
  bounds,
  onResize,
  onResizeStart,
  onResizeEnd,
  onResizeCancel,
  onCollapse,
  collapseThreshold,
  elastic,
}: PaneResize) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const latest = useRef({ width, bounds, onResize, onResizeStart, onResizeEnd, onResizeCancel, onCollapse, collapseThreshold, elastic });
  latest.current = { width, bounds, onResize, onResizeStart, onResizeEnd, onResizeCancel, onCollapse, collapseThreshold, elastic };
  const active = enabled && !!bounds;
  const anchor = useRef({ left, top, bottom });
  if (!dragging) anchor.current = { left, top, bottom };
  const band = anchor.current;
  const drag = useMemo(() => {
    let initial = 0;
    let running = false;
    const resize = (next: number) => {
      const { bounds: range, onResize: report, elastic: spring } = latest.current;
      if (!range) return null;
      const clamped = Math.max(range.min, Math.min(range.max, next));
      const rounded = Math.round(clamped);
      report(rounded);
      spring?.onStretch(next - clamped);
      return rounded;
    };
    const finish = () => {
      latest.current.elastic?.onSettle();
      setDragging(false);
    };
    return {
      start() {
        if (!latest.current.bounds) return;
        initial = latest.current.width;
        running = true;
        setDragging(true);
        latest.current.onResizeStart?.();
      },
      move(dx: number) { if (running) resize(initial + dx); },
      end(dx: number) {
        if (!running) return;
        const {
          bounds: range,
          onCollapse: collapse,
          collapseThreshold: threshold,
          onResizeEnd: commit,
          onResizeCancel: cancelResize,
        } = latest.current;
        if (!range) {
          running = false;
          cancelResize?.();
          finish();
          return;
        }
        const raw = initial + dx;
        if (collapse && typeof threshold === 'number' && raw < threshold) {
          running = false;
          collapse(initial);
          finish();
          return;
        }
        const settled = resize(raw);
        running = false;
        if (settled !== null) commit?.(settled);
        finish();
      },
      cancel() {
        if (!running) return;
        running = false;
        if (latest.current.bounds) resize(initial);
        latest.current.onResizeCancel?.();
        finish();
      },
    };
  }, []);
  useEffect(() => {
    if (!active) drag.cancel();
  }, [active, drag]);
  useEffect(() => {
    if (!dragging) return;
    const subscription = subscribeAppForegroundState(state => {
      if (state === 'inactive' || state === 'background') drag.cancel();
    });
    return () => subscription.remove();
  }, [drag, dragging]);
  const gesture = useMemo(() => Gesture.Pan().enabled(active)
    .hitSlop(getLeft ? { top: -band.top, bottom: -band.bottom }
      : { left: -Math.max(0, band.left - PANE_DIVIDER_BAND / 2), width: PANE_DIVIDER_BAND, top: -band.top, bottom: -band.bottom })
    .onTouchesDown((event, manager) => {
      'worklet';
      const touch = event.allTouches[0];
      if (getLeft && touch && Math.abs(touch.x - getLeft()) > PANE_DIVIDER_BAND / 2) manager.fail();
    })
    .activeOffsetX([-ACTIVE_OFFSET, ACTIVE_OFFSET]).failOffsetY([-ACTIVE_OFFSET, ACTIVE_OFFSET])
    .onStart(() => { 'worklet'; runOnJS(drag.start)(); })
    .onUpdate(event => { 'worklet'; runOnJS(drag.move)(event.translationX); })
    .onEnd((event, successful) => { 'worklet'; if (successful) runOnJS(drag.end)(event.translationX); })
    .onFinalize((_event, successful) => { 'worklet'; if (!successful) runOnJS(drag.cancel)(); }),
  [active, band.bottom, band.left, band.top, drag, getLeft]);
  const fallback = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
  const responder = useMemo(() => fallback ? PanResponder.create({
    onMoveShouldSetPanResponder: (_event, move) => Math.abs(move.dx) > ACTIVE_OFFSET / 2 && Math.abs(move.dx) > Math.abs(move.dy),
    onPanResponderGrant: drag.start,
    onPanResponderMove: (_event, move) => drag.move(move.dx),
    onPanResponderRelease: (_event, move) => drag.end(move.dx),
    onPanResponderTerminate: drag.cancel,
  }) : null, [drag, fallback]);
  const edge: ReactNode = active && bounds ? <View {...responder?.panHandlers}
    pointerEvents={responder ? 'auto' : 'none'} testID="session.paneDivider"
    accessible accessibilityRole="adjustable"
    accessibilityLabel={t('session.paneResize.label')}
    accessibilityHint={t('session.paneResize.hint')}
    accessibilityValue={{ min: bounds.min, max: bounds.max, now: width, text: String(width) }}
    accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
    onAccessibilityAction={({ nativeEvent }) => {
      const direction = nativeEvent.actionName === 'increment' ? 1 : nativeEvent.actionName === 'decrement' ? -1 : 0;
      if (direction) {
        const next = Math.max(bounds.min, Math.min(bounds.max, width + direction * spacing.xl));
        onResize(next);
        onResizeEnd?.(next);
      }
    }}
    style={[styles.edge, { left: left - PANE_DIVIDER_BAND / 2, top, bottom }]} /> : null;
  return { gesture, edge, rowInset: active ? PANE_DIVIDER_BAND / 2 : 0 };
}

const styles = StyleSheet.create({
  edge: { position: 'absolute', width: PANE_DIVIDER_BAND, zIndex: 40 },
});
