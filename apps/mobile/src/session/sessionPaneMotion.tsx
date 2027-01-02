import { createContext, useCallback, useContext, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AppState, Platform, StyleSheet, View, type StyleProp, type ViewInstance, type ViewProps, type ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation, executeOnUIRuntimeSync, runOnJS, runOnUI, useAnimatedReaction, useAnimatedStyle, useSharedValue, withTiming, type SharedValue,
} from 'react-native-reanimated';
import { useStableCallback } from '@/hooks/useStableCallback';
import { motionDuration, navigationChrome } from '@/theme/tokens';
import type { KeyboardHeight } from './chatKeyboardFollow';
import { readableContentWidth } from './responsiveViewportLayout';

const SETTLE_DISTANCE = 1;
const FRAMES_BEHIND = 2;
const SLIDE = {
  duration: motionDuration.fast,
  easing: (progress: number) => {
    'worklet';
    return progress * (2 - progress);
  },
};

const IOS_REWRAP_DELAY = SLIDE.duration * 0.6;

type EchoFrame = { fromEdge: number; y: number };
type PaneStops = { open: number; shut: number };
export type SidebarToggleEchoState = {
  frame: SharedValue<EchoFrame | null>;
  startEdge: SharedValue<number>;
  edge: SharedValue<number>;
  target: SharedValue<number | null>;
  onPress: RefObject<(() => void) | null>;
  covers(x: number, y: number): boolean;
};

export interface SessionPaneMotion {
  edge: SharedValue<number>;
  carry: SharedValue<number>;
  isSliding(): boolean;
  grab(carryBelow: number): void;
  dragTo(edge: number): void;
  onGrab(): void;
  release(): boolean;
  slideTo(edge: number, carryBelow?: number): void;
  snapTo(edge: number): void;
  settleAt(edge: number): void;
  holdDuringReflow(): void;
  setStops(stops: PaneStops | null): void;
  launch(x: number, y: number): void;
  onAim(listener: (edge: number) => void): () => void;
  onSettle(listener: (edge: number) => void): () => void;
  echo(origin: ViewInstance | null | undefined, from: number, onPress: () => void): void;
}

const MotionContext = createContext<SessionPaneMotion | null>(null);
const EchoContext = createContext<SidebarToggleEchoState | null>(null);

export function useSessionPaneMotion() {
  return useContext(MotionContext);
}

export function useSidebarToggleEcho() {
  return useContext(EchoContext);
}

export function SessionPaneMotionProvider({ enabled = true, children }: { enabled?: boolean; children: ReactNode }) {
  return enabled ? <SlidingPanes>{children}</SlidingPanes> : <>{children}</>;
}

function SlidingPanes({ children }: { children: ReactNode }) {
  const edge = useSharedValue(0);
  const startEdge = useSharedValue(0);
  const recentEdges = useSharedValue<number[]>([]);
  const target = useSharedValue<number | null>(null);
  const slide = useSharedValue(0);
  const carry = useSharedValue(0);
  const held = useSharedValue(false);
  const endsAt = useSharedValue(0);
  const reflowing = useSharedValue(false);
  const stops = useSharedValue<PaneStops | null>(null);
  const holding = useRef(false);
  const currentSlide = useRef(0);
  const destination = useRef<number | null>(null);
  const unaimed = useRef<number | null>(null);
  const aimListeners = useRef(new Set<(edge: number) => void>());
  const settleListeners = useRef(new Set<(edge: number) => void>());
  const notifyAimed = useCallback((to: number) => aimListeners.current.forEach(listener => listener(to)), []);
  const notifySettled = useCallback((to: number) => settleListeners.current.forEach(listener => listener(to)), []);
  const echoFrame = useSharedValue<EchoFrame | null>(null);
  const echoPress = useRef<(() => void) | null>(null);
  const echo = useMemo<SidebarToggleEchoState>(() => ({
    frame: echoFrame, startEdge, edge, target, onPress: echoPress,
    covers: (x, y) => {
      'worklet';
      const spot = echoFrame.value;
      const size = navigationChrome.target;
      if (target.value === null || !spot || y < spot.y || y > spot.y + size) return false;
      const at = x - spot.fromEdge;
      return [startEdge.value, edge.value, ...recentEdges.value].some(shown => at >= shown && at <= shown + size);
    },
  }), [echoFrame, startEdge, edge, recentEdges, target]);
  const aim = useCallback((id: number) => {
    const to = unaimed.current;
    if (id !== currentSlide.current || to === null) return;
    unaimed.current = null;
    notifyAimed(to);
  }, [notifyAimed]);
  const finish = useStableCallback((id: number) => {
    const to = destination.current;
    if (id !== currentSlide.current || to === null) return;
    aim(id);
    destination.current = null;
    notifySettled(to);
  });
  useAnimatedReaction(
    () => target.value !== null && Math.abs(edge.value - target.value) < SETTLE_DISTANCE,
    (arrived, previous) => {
      if (!arrived || previous || target.value === null) return;
      cancelAnimation(edge);
      edge.value = target.value;
      target.value = null;
      const landed = slide.value;
      requestAnimationFrame(() => runOnJS(finish)(landed));
    },
  );
  useAnimatedReaction(() => edge.value, (now, previous) => {
    if (previous !== null && previous !== now) recentEdges.value = [previous, ...recentEdges.value].slice(0, FRAMES_BEHIND);
  });
  const slideTo = useCallback((to: number, carryBelow?: number) => {
    const id = ++currentSlide.current;
    destination.current = to;
    unaimed.current = to;
    holding.current = false;
    runOnUI(() => {
      'worklet';
      held.value = false;
      if (carryBelow !== undefined) carry.value = carryBelow;
      slide.value = id;
      if (target.value === to) return;
      if (target.value === null) {
        startEdge.value = edge.value;
        recentEdges.value = [];
      }
      target.value = to;
      endsAt.value = Date.now() + SLIDE.duration;
      if (!reflowing.value) edge.value = withTiming(to, SLIDE);
    })();
    if (Platform.OS === 'ios') setTimeout(aim, IOS_REWRAP_DELAY, id);
    else queueMicrotask(() => aim(id));
  }, [aim, carry, edge, endsAt, held, recentEdges, reflowing, slide, startEdge, target]);
  const holdDuringReflow = useCallback(() => {
    if (destination.current === null) return;
    executeOnUIRuntimeSync(() => {
      'worklet';
      if (held.value) return;
      cancelAnimation(edge);
      reflowing.value = true;
    })();
    queueMicrotask(() => runOnUI(() => {
      'worklet';
      if (!reflowing.value) return;
      reflowing.value = false;
      if (target.value === null) return;
      edge.value = withTiming(target.value, { ...SLIDE, duration: Math.max(0, endsAt.value - Date.now()) });
    })());
  }, [edge, endsAt, held, reflowing, target]);
  const snapTo = useCallback((to: number) => {
    currentSlide.current += 1;
    destination.current = null;
    holding.current = false;
    runOnUI(() => {
      'worklet';
      cancelAnimation(edge);
      held.value = false;
      reflowing.value = false;
      target.value = null;
      carry.value = to;
      edge.value = to;
    })();
  }, [carry, edge, held, reflowing, target]);
  const settleAt = useCallback((to: number) => {
    snapTo(to);
    notifyAimed(to);
    notifySettled(to);
  }, [snapTo, notifyAimed, notifySettled]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active' && destination.current !== null) settleAt(destination.current);
    });
    return () => subscription.remove();
  }, [settleAt]);
  const motion = useMemo<SessionPaneMotion>(() => ({
    edge,
    carry,
    slideTo,
    snapTo,
    settleAt,
    holdDuringReflow,
    isSliding: () => destination.current !== null || holding.current,
    grab: carryBelow => {
      'worklet';
      cancelAnimation(edge);
      target.value = null;
      reflowing.value = false;
      held.value = true;
      carry.value = carryBelow;
    },
    dragTo: next => {
      'worklet';
      if (held.value) edge.value = next;
    },
    onGrab: () => {
      currentSlide.current += 1;
      destination.current = null;
      holding.current = true;
      echoFrame.value = null;
    },
    release: () => {
      const released = holding.current;
      holding.current = false;
      return released;
    },
    setStops: next => { stops.value = next; },
    launch: (x, y) => {
      'worklet';
      if (!stops.value || target.value !== null || held.value) return;
      const { open, shut } = stops.value;
      const from = edge.value;
      const to = from === shut ? open : shut;
      carry.value = open;
      startEdge.value = from;
      recentEdges.value = [];
      target.value = to;
      echoFrame.value = { fromEdge: x - from, y };
      endsAt.value = Date.now() + SLIDE.duration;
      edge.value = withTiming(to, SLIDE);
    },
    onAim: listener => {
      aimListeners.current.add(listener);
      return () => { aimListeners.current.delete(listener); };
    },
    onSettle: listener => {
      settleListeners.current.add(listener);
      return () => { settleListeners.current.delete(listener); };
    },
    echo: (origin, from, onPress) => {
      echoPress.current = onPress;
      origin?.measureInWindow((x, y, width, height) => {
        if (destination.current === null || width <= 0 || height <= 0) return;
        echoFrame.value = { fromEdge: x - from, y };
      });
    },
  }), [carry, echoFrame, edge, endsAt, held, holdDuringReflow, recentEdges, reflowing, slideTo, snapTo, settleAt, startEdge, stops, target]);
  return <MotionContext.Provider value={motion}>
    <EchoContext.Provider value={echo}>{children}</EchoContext.Provider>
  </MotionContext.Provider>;
}

const SettledPaneEdgeContext = createContext<number | undefined>(undefined);
export const SettledPaneEdgeProvider = SettledPaneEdgeContext.Provider;

export function useSettledPaneEdge() {
  return useContext(SettledPaneEdgeContext);
}

export function useSettledPaneWidth(right: number, width: number, active: boolean) {
  const motion = useSessionPaneMotion();
  const [settled, setSettled] = useState<{ right: number; from: number; width: number } | null>(null);
  useLayoutEffect(
    () => motion && active ? motion.onAim(edge => setSettled({ right, from: width, width: right - edge })) : undefined,
    [motion, active, right, width],
  );
  const current = active && settled?.right === right && settled.from === width ? settled : null;
  if (settled !== current) setSettled(current);
  const paneWidth = current?.width ?? width;
  useInsertionEffect(() => { if (active) motion?.holdDuringReflow(); }, [motion, active, paneWidth]);
  return paneWidth;
}

export function PaneColumnClip({ motion: { edge, carry }, left = 0, width, still = false, backgroundColor, dividerColor, children }: {
  motion: SessionPaneMotion; left?: number; width: number; still?: boolean;
  backgroundColor?: string; dividerColor?: string; children: ReactNode;
}) {
  const clip = useAnimatedStyle(() => ({
    opacity: still || edge.value > left ? 1 : 0,
    transform: [{ translateX: still ? 0 : Math.min(0, edge.value - left - width) }],
  }));
  const content = useAnimatedStyle(() => ({
    transform: [{ translateX: still ? 0 : Math.min(0, edge.value - carry.value) - Math.min(0, edge.value - left - width) }],
  }));
  return <Animated.View collapsable={false} pointerEvents="box-none"
    style={[styles.column, { width: still ? '100%' : width, backgroundColor, overflow: still ? 'visible' : 'hidden' }, clip]}>
    <Animated.View collapsable={false} pointerEvents="box-none" style={[StyleSheet.absoluteFill, content]}>{children}</Animated.View>
    {dividerColor ? <View pointerEvents="none" style={[styles.columnEdge, { backgroundColor: dividerColor }]} /> : null}
  </Animated.View>;
}

type PaneContentProps = { detail: { x: number; width: number }; live: boolean; children: ReactNode };

export function PaneContentSlide(props: PaneContentProps) {
  const motion = useSessionPaneMotion();
  return motion ? <SlidingContent {...props} motion={motion} /> : <>{props.children}</>;
}

function SlidingContent({ motion: { edge }, detail: { x, width }, live, children }: PaneContentProps & { motion: SessionPaneMotion }) {
  const right = x + width;
  const slide = useAnimatedStyle(() => ({
    ...(live ? { width: right - edge.value } : null),
    transform: [{ translateX: edge.value }],
  }));
  return <Animated.View style={[styles.fill, { width }, slide]}>{children}</Animated.View>;
}

type PaneBodyProps = ViewProps & { active: boolean; detail: { x: number; width: number }; windowWidth: number; live?: boolean };

export function PaneBody({ active, detail, windowWidth, live, style, children, ...props }: PaneBodyProps) {
  const motion = useSessionPaneMotion();
  if (motion) return <SlidingBody {...props} {...{ motion, active, detail, live, style }}>{children}</SlidingBody>;
  return <View {...props} style={[style, active && {
    marginLeft: detail.x, marginRight: Math.max(0, windowWidth - detail.x - detail.width),
  }]}>{children}</View>;
}

function SlidingBody({ motion, active, detail, live = false, style, children, ...props }: Omit<PaneBodyProps, 'windowWidth'> & {
  motion: SessionPaneMotion;
}) {
  const { edge } = motion;
  const right = detail.x + detail.width;
  const width = useSettledPaneWidth(right, detail.width, active && !live);
  const slide = useAnimatedStyle(() => ({
    ...(active && live ? { width: right - edge.value } : null),
    transform: [{ translateX: active ? edge.value : 0 }],
  }));
  const anchored = active && !live;
  const pane = useMemo(() => anchored ? { motion, right, width, fullWidth: true } : null, [anchored, motion, right, width]);
  return <SettledPaneEdgeProvider value={anchored ? right - width : undefined}>
    <HistoryPaneContext.Provider value={pane}>
      <Animated.View {...props} style={[style, { width: active ? width : '100%' }, slide]}>{children}</Animated.View>
    </HistoryPaneContext.Provider>
  </SettledPaneEdgeProvider>;
}

export function PaneLiveWidth({ active, right, style, children, ...props }: ViewProps & { active: boolean; right: number }) {
  const motion = useSessionPaneMotion();
  if (!motion) return <View {...props} style={style}>{children}</View>;
  return <SlidingLiveWidth {...props} motion={motion} active={active} right={right} style={style}>{children}</SlidingLiveWidth>;
}

function SlidingLiveWidth({ motion: { edge }, active, right, style, children, ...props }: ViewProps & {
  motion: SessionPaneMotion; active: boolean; right: number;
}) {
  const live = useAnimatedStyle(() => ({ width: active ? right - edge.value : '100%' }));
  return <Animated.View {...props} style={[style, live]}>{children}</Animated.View>;
}

export function PaneChromeFrame({ motion, left, width, style, children, ...props }: ViewProps & {
  motion: SessionPaneMotion | null; left: number; width: number;
}) {
  if (!motion) return <View {...props} style={[style, styles.absolute, { left, width }]}>{children}</View>;
  return <SlidingChromeFrame {...props} motion={motion} right={left + width} style={style}>{children}</SlidingChromeFrame>;
}

function SlidingChromeFrame({ motion: { edge }, right, style, children, ...props }: ViewProps & {
  motion: SessionPaneMotion; right: number;
}) {
  const frame = useAnimatedStyle(() => ({ width: right - edge.value, transform: [{ translateX: edge.value }] }));
  return <Animated.View {...props} style={[style, styles.absolute, { left: 0 }, frame]}>{children}</Animated.View>;
}

type HistoryPane = { motion: SessionPaneMotion; right: number; width: number; fullWidth?: boolean };
const HistoryPaneContext = createContext<HistoryPane | null>(null);
export const HistoryPaneProvider = HistoryPaneContext.Provider;

function readableInset(width: number) {
  'worklet';
  return (width - readableContentWidth(width)) / 2;
}

export function PaneHistoryClip({ motion, right, width, height, contentTop, contentHeight, keyboardHeight, style, children, ...props }: ViewProps & {
  motion: SessionPaneMotion; right: number; width: number; height: number; contentTop: number; contentHeight: number;
  keyboardHeight?: KeyboardHeight;
}) {
  const { edge } = motion;
  const clip = useAnimatedStyle(() => ({
    transform: keyboardHeight ? [{ translateX: edge.value }, { translateY: -keyboardHeight.value }] : [{ translateX: edge.value }],
  }));
  return <Animated.View collapsable={false} {...props} style={[style, { left: 0, width: right, height }, clip]}>
    <PaneHistoryContent motion={motion} right={right} width={width} top={contentTop} height={contentHeight}
      keyboardHeight={keyboardHeight}>{children}</PaneHistoryContent>
  </Animated.View>;
}

export function PaneHistoryContent({ motion: { edge }, right, width, top = 0, height, keyboardHeight, children }: HistoryPane & {
  top?: number; height: number; keyboardHeight?: KeyboardHeight; children: ReactNode;
}) {
  const content = useAnimatedStyle(() => ({
    transform: keyboardHeight
      ? [{ translateX: readableInset(right - edge.value) }, { translateY: keyboardHeight.value }]
      : [{ translateX: readableInset(right - edge.value) }],
  }));
  return <Animated.View collapsable={false}
    style={[styles.absolute, { left: -readableInset(width), top, width, height }, content]}>{children}</Animated.View>;
}

export function PaneReadableWidth({ right, style, children, ...props }: ViewProps & { right: number }) {
  const motion = useSessionPaneMotion();
  if (!motion) return <View {...props} style={style}>{children}</View>;
  return <SlidingReadableWidth {...props} motion={motion} right={right} style={style}>{children}</SlidingReadableWidth>;
}

function SlidingReadableWidth({ motion: { edge }, right, style, children, ...props }: ViewProps & {
  motion: SessionPaneMotion; right: number;
}) {
  const readable = useAnimatedStyle(() => ({ maxWidth: readableContentWidth(right - edge.value) }));
  return <Animated.View {...props} style={[style, readable]}>{children}</Animated.View>;
}

type RightAnchorProps = { testID?: string; pointerEvents?: ViewProps['pointerEvents']; style?: StyleProp<ViewStyle>; children: ReactNode };

export function PaneRightAnchor(props: RightAnchorProps) {
  const pane = useContext(HistoryPaneContext);
  return pane ? <RightAnchored {...props} pane={pane} /> : <>{props.children}</>;
}

function RightAnchored({ pane, testID, pointerEvents, style, children }: RightAnchorProps & { pane: HistoryPane }) {
  const { motion: { edge }, right, width, fullWidth = false } = pane;
  const anchor = useAnimatedStyle(() => ({
    transform: [{ translateX: -(edge.value + (fullWidth ? 0 : 2 * readableInset(right - edge.value))) }],
  }));
  return <Animated.View testID={testID} pointerEvents={pointerEvents}
    style={[style, { left: right - width + (fullWidth ? 0 : 2 * readableInset(width)) }, anchor]}>{children}</Animated.View>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  absolute: { position: 'absolute' },
  column: { position: 'absolute', left: 0, top: 0, bottom: 0 },
  columnEdge: { position: 'absolute', right: 0, top: 0, bottom: 0, width: StyleSheet.hairlineWidth },
});
