import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  Alert,
  AppState,
  BackHandler,
  Dimensions,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from 'react-native';
import Reanimated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import Svg, { Circle, G } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { Check, ChevronUp, CircleX, Clock, X } from 'lucide-react-native';
import {
  PR_STATUS_REFRESH_INTERVAL_MS,
  prChecksInFlight,
  prNumberLabel,
  prStatusKey,
} from '@cindy/maker-shared';
import { SessionPrDetailsSheet } from './SessionPrDetailsSheet';
import { NATIVE_SHEET_DISMISS_FALLBACK_MS } from './nativeModalPresentation';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { Text } from '@/components/AppText';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';
import { playHaptic } from '@/platform/haptics';
import { useOutsideTouchStart } from '@/platform/OutsideTap';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  fontWeight,
  lineHeight,
  mobileDrawerSpring,
  motionDuration,
  motionEasing,
  radius,
  spacing,
  typeScale,
} from '@/theme/tokens';
import {
  expireHomeSessionPr,
  guardPrReads,
  prReadLinkGeneration,
  readHomeSessionPr,
  refreshHomeSessionPr,
  subscribeHomeSessionPr,
  type HomeSessionPrInfo,
} from './homeSessionPrStore';
import { prStatusVisual } from './prStatusVisual';
import {
  MAX_PR_STRIP_CARDS,
  detectPrCapsulePeek,
  loadSessionPrStrip,
  okStatus,
  prCapsuleKind,
  prCapsuleRingModel,
  prCapsuleSummary,
  prChecksSegments,
  prStripRows,
  sessionPrStripCacheKey,
  subscribeSessionPrStripEdits,
  type PrCapsuleHeadline,
  type PrCapsulePeek,
  type PrCapsuleSummary,
  type PrChecksSegmentKind,
} from './sessionPrStripModel';

const CARD_HEIGHT = 52;
const CARD_MIN_WIDTH = 160;
const CARD_MAX_WIDTH = 240;
const CI_TRACK_HEIGHT = 3;

const CAPSULE_HEIGHT = 30;
const CAPSULE_TOP_SLOP = 6;
const CAPSULE_HIT_HEIGHT = CAPSULE_TOP_SLOP + CAPSULE_HEIGHT + spacing.sm;
const CAPSULE_PADDING_RIGHT = 9;
const CAPSULE_FALLBACK_WIDTH = 160;
const CAPSULE_MORPH_RADIUS = CAPSULE_HEIGHT / 2;
const CARD_MORPH_RADIUS = radius.container;

const BEAD_SIZE = 22;
const BEAD_GAP = 3;
const RING_VIEWBOX = 24;
const RING_CENTER = 12;
const RING_RADIUS = 10.6;

const CARD_TUCK_STEP = 22;
const SWIPE_DISMISS_DISTANCE = 44;
const SWIPE_DISMISS_PROGRESS = 0.55;
const SWIPE_DISMISS_VELOCITY = 400;
const PEEK_HOLD_MS = 3800;
const SWIPE_SUPPRESS_CLEAR_MS = 120;

const EASE_OUT =
  typeof Easing?.bezier === 'function'
    ? Easing.bezier(motionEasing.out[0], motionEasing.out[1], motionEasing.out[2], motionEasing.out[3])
    : undefined;

const BREATH_HALF_CYCLE_MS = motionDuration.planStepBreath / 2;

export function useSessionPrStrip(
  deviceId: string | undefined,
  sessionId: string,
  enabled: boolean,
  refreshKey?: string,
): HomeSessionPrInfo[] {
  const link = useDeviceLinkActions();
  const { connectionEpoch, online } = useDeviceLinkPeerConnection(deviceId);
  const { accountGeneration } = useAuth();
  const scope = String(accountGeneration);
  const key = enabled && deviceId && sessionId ? sessionPrStripCacheKey(scope, deviceId, sessionId) : null;
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeHomeSessionPr(key, listener) : () => undefined),
    [key],
  );
  const value = useSyncExternalStore(subscribe, () => (key ? readHomeSessionPr(key) : null));
  const getRefreshKey = useEffectEvent(() => refreshKey);
  const linkGeneration = useEffectEvent((target: string) =>
    prReadLinkGeneration(
      {
        connectionEpoch,
        getConnectionEpoch: link.getConnectionEpoch,
        getDevicePresenceEpoch: link.getDevicePresenceEpoch,
        getPeerLinkIdentity: link.getPeerLinkIdentity,
      },
      scope,
      target,
    ),
  );
  const refreshCurrent = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!key || !deviceId || !online) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryDeadline = Number.POSITIVE_INFINITY;
    let pending: ReturnType<typeof loadSessionPrStrip> | undefined;
    let editPending = false;
    let retryEventful = false;
    let retryForce = false;
    const invoke = guardPrReads(link.invoke, linkGeneration);
    const refresh = (eventful = false, force = false) => {
      if (AppState.currentState !== 'active') return;
      const isForce = force || editPending;
      const isEventful = eventful || isForce;
      const now = Date.now();
      let started = false;
      const retryIn = refreshHomeSessionPr(
        key,
        (previous, load) => {
          started = true;
          editPending = false;
          const next = loadSessionPrStrip(invoke, deviceId, sessionId, previous, load?.reuseStatuses);
          pending = next;
          const clearPending = () => { if (pending === next) pending = undefined; };
          void next.then(clearPending, clearPending);
          return next;
        },
        {
          eventful: isEventful,
          now,
          refreshKey: getRefreshKey(),
          reuseTaskStatuses: false,
          ...(isForce ? { bypassMinRefetch: true } : {}),
        },
      );
      if (retryIn > 0) {
        retryEventful = retryEventful || isEventful;
        retryForce = retryForce || isForce;
        const deadline = now + retryIn;
        if (retry === undefined || deadline < retryDeadline) {
          if (retry !== undefined) clearTimeout(retry);
          retryDeadline = deadline;
          retry = setTimeout(() => {
            const nextEventful = retryEventful;
            const nextForce = retryForce;
            retryEventful = false;
            retryForce = false;
            retryDeadline = Number.POSITIVE_INFINITY;
            retry = undefined;
            refresh(nextEventful, nextForce);
          }, retryIn);
        }
      } else if (started) {
        if (retry !== undefined) {
          clearTimeout(retry);
          retry = undefined;
        }
        retryDeadline = Number.POSITIVE_INFINITY;
        retryEventful = false;
        retryForce = false;
      }
    };
    const stopInFlight = () => {
      if (retry !== undefined) clearTimeout(retry);
      retry = undefined;
      retryDeadline = Number.POSITIVE_INFINITY;
      retryEventful = false;
      retryForce = false;
      if (pending || editPending) expireHomeSessionPr(key);
      pending = undefined;
    };
    refreshCurrent.current = refresh;
    const unsubscribe = subscribeSessionPrStripEdits(key, () => {
      editPending = true;
      if (AppState.currentState === 'active') refresh(true, true);
      else expireHomeSessionPr(key);
    });
    refresh();
    const timer = setInterval(() => refresh(), PR_STATUS_REFRESH_INTERVAL_MS);
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh(true);
      else stopInFlight();
    });
    return () => {
      clearInterval(timer);
      stopInFlight();
      refreshCurrent.current = null;
      unsubscribe();
      appState.remove();
    };
  }, [connectionEpoch, deviceId, key, link.invoke, online, sessionId]);
  useEffect(() => { refreshCurrent.current?.(); }, [refreshKey]);
  return useMemo(() => prStripRows(value), [value]);
}

export function SessionPrStrip({
  deviceId,
  sessionId,
  enabled,
  hidden = false,
  refreshKey,
  horizontalInset,
}: {
  deviceId: string | undefined;
  sessionId: string;
  enabled: boolean;
  hidden?: boolean;
  refreshKey?: string;
  horizontalInset: number;
}) {
  const rows = useSessionPrStrip(deviceId, sessionId, enabled, refreshKey);
  return (
    <SessionPrStripView
      key={JSON.stringify([sessionId, deviceId])}
      deviceId={deviceId}
      hidden={hidden}
      horizontalInset={horizontalInset}
      rows={rows}
    />
  );
}

export function SessionPrStripView({
  rows,
  hidden = false,
  horizontalInset,
  deviceId,
  onOpen = openPrLink,
}: {
  rows: HomeSessionPrInfo[];
  hidden?: boolean;
  deviceId?: string;
  horizontalInset: number;
  onOpen?: (url: string, failedMessage: string) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();

  const [selected, setSelected] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [settledCollapsed, setSettledCollapsed] = useState(true);
  const [dockWidth, setDockWidth] = useState(0);
  const [peek, setPeek] = useState<PrCapsulePeek | null>(null);
  const [pulse, setPulse] = useState<{ key: string; tick: number } | null>(null);
  const [tickerHeight, setTickerHeight] = useState<number>(lineHeight.caption);

  const visibleRows = useMemo(() => rows.slice(0, MAX_PR_STRIP_CARDS), [rows]);
  const summary = useMemo(() => prCapsuleSummary(rows), [rows]);
  const lastSelectedRowRef = useRef<HomeSessionPrInfo | null>(null);
  const matchedSelectedRow = rows.find((item) => prStatusKey(item.ref) === selected);
  if (matchedSelectedRow) lastSelectedRowRef.current = matchedSelectedRow;
  else if (selected === null) lastSelectedRowRef.current = null;
  const selectedRow = matchedSelectedRow ?? (selected !== null ? lastSelectedRowRef.current : undefined);
  const detailsOpen = visible && selectedRow !== undefined;

  const scrollRef = useRef<ScrollViewInstance>(null);
  const innerTouchActiveRef = useRef(false);
  const suppressCardPressRef = useRef(false);
  const suppressClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const layoutSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collapseEpochRef = useRef(0);
  const expandedRef = useRef(false);
  const previousRowsRef = useRef<HomeSessionPrInfo[] | null>(null);
  const peekKeyRef = useRef<string | null>(null);
  const peekHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peekClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pulseClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const progress = useSharedValue(0);
  const dragging = useSharedValue(false);
  const dragStartProgress = useSharedValue(1);
  const targetExpanded = useSharedValue(false);
  const gestureClosing = useSharedValue(false);
  const collapseEpochSV = useSharedValue(0);
  const animateMotionSV = useSharedValue(false);
  const capsuleWidthSV = useSharedValue(CAPSULE_FALLBACK_WIDTH);
  const firstCardWidthSV = useSharedValue(CARD_MIN_WIDTH);
  const peekRollSV = useSharedValue(0);
  const tickerHeightSV = useSharedValue<number>(lineHeight.caption);

  useEffect(() => {
    animateMotionSV.value = reduceMotion === false;
  }, [animateMotionSV, reduceMotion]);

  useEffect(() => {
    expandedRef.current = expanded;
    targetExpanded.value = expanded;
  }, [expanded, targetExpanded]);

  useEffect(() => {
    tickerHeightSV.value = tickerHeight;
  }, [tickerHeight, tickerHeightSV]);

  useEffect(() => {
    peekKeyRef.current = peek?.key ?? null;
  }, [peek]);

  useEffect(() => {
    if (selected !== null && !matchedSelectedRow) {
      setVisible(false);
    }
  }, [selected, matchedSelectedRow]);

  useEffect(() => {
    if (visible || selected === null) return;
    const timer = setTimeout(() => {
      setSelected(null);
      lastSelectedRowRef.current = null;
    }, NATIVE_SHEET_DISMISS_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [visible, selected]);

  const clearPeekTimers = useCallback(() => {
    if (peekHoldTimerRef.current !== null) {
      clearTimeout(peekHoldTimerRef.current);
      peekHoldTimerRef.current = null;
    }
    if (peekClearTimerRef.current !== null) {
      clearTimeout(peekClearTimerRef.current);
      peekClearTimerRef.current = null;
    }
    if (pulseClearTimerRef.current !== null) {
      clearTimeout(pulseClearTimerRef.current);
      pulseClearTimerRef.current = null;
    }
  }, []);

  const clearDeferredTimers = useCallback(() => {
    if (suppressClearTimerRef.current !== null) {
      clearTimeout(suppressClearTimerRef.current);
      suppressClearTimerRef.current = null;
    }
    if (layoutSettleTimerRef.current !== null) {
      clearTimeout(layoutSettleTimerRef.current);
      layoutSettleTimerRef.current = null;
    }
  }, []);

  const dismissPeekNow = useCallback(() => {
    clearPeekTimers();
    cancelAnimation(peekRollSV);
    peekRollSV.value = 0;
    peekKeyRef.current = null;
    setPeek(null);
    setPulse(null);
  }, [clearPeekTimers, peekRollSV]);

  useEffect(() => () => {
    clearPeekTimers();
    clearDeferredTimers();
    cancelAnimation(progress);
    cancelAnimation(peekRollSV);
  }, [clearDeferredTimers, clearPeekTimers, peekRollSV, progress]);

  const finishCollapse = useCallback((epoch: number) => {
    if (epoch !== collapseEpochRef.current || expandedRef.current) return;
    if (layoutSettleTimerRef.current !== null) {
      clearTimeout(layoutSettleTimerRef.current);
      layoutSettleTimerRef.current = null;
    }
    scrollRef.current?.scrollTo?.({ x: 0, animated: false });
    setSettledCollapsed(true);
  }, []);

  const expand = useCallback((withHaptic = true) => {
    if (expandedRef.current) return;
    const epoch = Math.max(collapseEpochRef.current, collapseEpochSV.value) + 1;
    collapseEpochRef.current = epoch;
    collapseEpochSV.value = epoch;
    clearDeferredTimers();
    expandedRef.current = true;
    targetExpanded.value = true;
    gestureClosing.value = false;
    suppressCardPressRef.current = false;
    dismissPeekNow();
    setExpanded(true);
    setSettledCollapsed(false);
    if (withHaptic) playHaptic('selection');
    cancelAnimation(progress);
    if (reduceMotion === false) {
      progress.value = withTiming(1, { duration: motionDuration.enter, easing: EASE_OUT });
    } else {
      progress.value = 1;
    }
  }, [clearDeferredTimers, collapseEpochSV, dismissPeekNow, gestureClosing, progress, reduceMotion, targetExpanded]);

  const collapse = useCallback((withHaptic = false, deferLayoutDrop = false) => {
    if (!expandedRef.current) return;
    const epoch = Math.max(collapseEpochRef.current, collapseEpochSV.value) + 1;
    collapseEpochRef.current = epoch;
    collapseEpochSV.value = epoch;
    clearDeferredTimers();
    expandedRef.current = false;
    targetExpanded.value = false;
    dragging.value = false;
    gestureClosing.value = false;
    suppressCardPressRef.current = false;
    setExpanded(false);
    if (withHaptic) playHaptic('selection');
    cancelAnimation(progress);
    if (reduceMotion === false) {
      progress.value = withTiming(
        0,
        { duration: motionDuration.base, easing: EASE_OUT },
        (finished) => {
          if (finished) scheduleOnRN(finishCollapse, epoch);
        },
      );
    } else {
      progress.value = 0;
      if (deferLayoutDrop) {
        layoutSettleTimerRef.current = setTimeout(() => {
          layoutSettleTimerRef.current = null;
          finishCollapse(epoch);
        }, motionDuration.fast);
      } else {
        finishCollapse(epoch);
      }
    }
  }, [clearDeferredTimers, collapseEpochSV, dragging, finishCollapse, gestureClosing, progress, reduceMotion, targetExpanded]);

  const collapseFromGesture = useCallback((epoch: number) => {
    if (epoch < collapseEpochRef.current) return;
    collapseEpochRef.current = epoch;
    expandedRef.current = false;
    setExpanded(false);
    playHaptic('selection');
  }, []);

  const markSwipeDownStart = useCallback(() => {
    if (suppressClearTimerRef.current !== null) {
      clearTimeout(suppressClearTimerRef.current);
      suppressClearTimerRef.current = null;
    }
    suppressCardPressRef.current = true;
  }, []);

  const scheduleSwipeDownSuppressClear = useCallback(() => {
    if (suppressClearTimerRef.current !== null) {
      clearTimeout(suppressClearTimerRef.current);
    }
    suppressClearTimerRef.current = setTimeout(() => {
      suppressClearTimerRef.current = null;
      suppressCardPressRef.current = false;
    }, SWIPE_SUPPRESS_CLEAR_MS);
  }, []);

  const expandFromGesture = useCallback(() => {
    expand(true);
  }, [expand]);

  useEffect(() => {
    if (rows.length > 0) return;
    const epoch = Math.max(collapseEpochRef.current, collapseEpochSV.value) + 1;
    collapseEpochRef.current = epoch;
    collapseEpochSV.value = epoch;
    clearDeferredTimers();
    expandedRef.current = false;
    targetExpanded.value = false;
    dragging.value = false;
    gestureClosing.value = false;
    cancelAnimation(progress);
    progress.value = 0;
    setExpanded(false);
    setSettledCollapsed(true);
    setVisible(false);
    dismissPeekNow();
    previousRowsRef.current = null;
  }, [clearDeferredTimers, collapseEpochSV, dismissPeekNow, dragging, gestureClosing, progress, rows.length, targetExpanded]);

  useEffect(() => {
    const previous = previousRowsRef.current;
    previousRowsRef.current = rows;
    if (peekKeyRef.current !== null && !rows.some((row) => prStatusKey(row.ref) === peekKeyRef.current)) {
      dismissPeekNow();
    }
    if (!previous || expandedRef.current) return;
    const detected = detectPrCapsulePeek(previous, rows);
    if (!detected) return;
    clearPeekTimers();
    peekKeyRef.current = detected.key;
    setPeek(detected);
    setPulse((prev) => ({ key: detected.key, tick: (prev?.tick ?? 0) + 1 }));
    cancelAnimation(peekRollSV);
    if (reduceMotion === false) {
      peekRollSV.value = withTiming(1, { duration: motionDuration.enter, easing: EASE_OUT });
    } else {
      peekRollSV.value = 1;
    }
    pulseClearTimerRef.current = setTimeout(() => {
      pulseClearTimerRef.current = null;
      setPulse(null);
    }, motionDuration.fast + motionDuration.enter);
    peekHoldTimerRef.current = setTimeout(() => {
      peekHoldTimerRef.current = null;
      if (reduceMotion === false) {
        peekRollSV.value = withTiming(0, { duration: motionDuration.base, easing: EASE_OUT });
        peekClearTimerRef.current = setTimeout(() => {
          peekClearTimerRef.current = null;
          peekKeyRef.current = null;
          setPeek(null);
        }, motionDuration.base);
      } else {
        peekRollSV.value = 0;
        peekKeyRef.current = null;
        setPeek(null);
      }
    }, PEEK_HOLD_MS);
  }, [clearPeekTimers, dismissPeekNow, peekRollSV, reduceMotion, rows]);

  useOutsideTouchStart(
    expanded && !detailsOpen,
    () => innerTouchActiveRef.current,
    () => collapse(false, true),
  );

  useEffect(() => {
    if (!expanded || detailsOpen || typeof BackHandler?.addEventListener !== 'function') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      collapse(false);
      return true;
    });
    return () => subscription.remove();
  }, [collapse, detailsOpen, expanded]);

  const capsulePanGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(!expanded)
        .activeOffsetY(-12)
        .failOffsetY(10)
        .failOffsetX([-14, 14])
        .onStart(() => {
          'worklet';
          scheduleOnRN(expandFromGesture);
        }),
    [expandFromGesture, expanded],
  );

  const cardsPanGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(expanded && !detailsOpen)
        .activeOffsetY(8)
        .failOffsetY(-10)
        .failOffsetX([-12, 12])
        .shouldCancelWhenOutside(false)
        .onStart(() => {
          'worklet';
          if (!targetExpanded.value) return;
          gestureClosing.value = false;
          cancelAnimation(progress);
          dragging.value = true;
          dragStartProgress.value = progress.value;
          scheduleOnRN(markSwipeDownStart);
        })
        .onUpdate((event) => {
          'worklet';
          if (!dragging.value || !targetExpanded.value) return;
          const next = dragStartProgress.value - Math.max(0, event.translationY) / SWIPE_DISMISS_DISTANCE;
          progress.value = Math.max(0, Math.min(1, next));
        })
        .onEnd((event, success) => {
          'worklet';
          if (!dragging.value) return;
          if (!success || !targetExpanded.value) return;
          const shouldCollapse =
            progress.value < SWIPE_DISMISS_PROGRESS || event.velocityY > SWIPE_DISMISS_VELOCITY;
          const releaseVelocity = -event.velocityY / SWIPE_DISMISS_DISTANCE;
          if (shouldCollapse) {
            const epoch = collapseEpochSV.value + 1;
            collapseEpochSV.value = epoch;
            targetExpanded.value = false;
            gestureClosing.value = true;
            scheduleOnRN(collapseFromGesture, epoch);
            if (animateMotionSV.value) {
              progress.value = withSpring(
                0,
                { ...mobileDrawerSpring, velocity: releaseVelocity },
                (finished) => {
                  gestureClosing.value = false;
                  if (finished) scheduleOnRN(finishCollapse, epoch);
                },
              );
            } else {
              progress.value = 0;
              gestureClosing.value = false;
              scheduleOnRN(finishCollapse, epoch);
            }
          } else {
            progress.value = animateMotionSV.value
              ? withSpring(1, { ...mobileDrawerSpring, velocity: releaseVelocity })
              : 1;
          }
        })
        .onFinalize((_event, success) => {
          'worklet';
          const wasDragging = dragging.value;
          dragging.value = false;
          if (wasDragging) scheduleOnRN(scheduleSwipeDownSuppressClear);
          if (success || !wasDragging || !targetExpanded.value || gestureClosing.value) return;
          progress.value = animateMotionSV.value ? withSpring(1, mobileDrawerSpring) : 1;
        }),
    [
      animateMotionSV,
      collapseEpochSV,
      collapseFromGesture,
      detailsOpen,
      dragStartProgress,
      dragging,
      expanded,
      finishCollapse,
      gestureClosing,
      markSwipeDownStart,
      progress,
      scheduleSwipeDownSuppressClear,
      targetExpanded,
    ],
  );

  const cardsScrollGesture = useMemo(
    () =>
      Gesture.Simultaneous(
        Gesture.Native().enabled(expanded && !detailsOpen),
        cardsPanGesture,
      ),
    [cardsPanGesture, detailsOpen, expanded],
  );

  const capsuleFadeStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 0.55], [1, 0], Extrapolation.CLAMP),
  }));

  const tickerRollStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -peekRollSV.value * tickerHeightSV.value }],
  }));

  const handleDockLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.floor(event.nativeEvent.layout.width);
    if (width > 0) setDockWidth(width);
  }, []);

  const handleDockTouchStart = useCallback(() => {
    innerTouchActiveRef.current = true;
    void Promise.resolve().then(() => {
      innerTouchActiveRef.current = false;
    });
  }, []);

  const handleCapsuleLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.ceil(event.nativeEvent.layout.width);
    if (width > 0) capsuleWidthSV.value = width;
  }, [capsuleWidthSV]);

  const handleFirstCardLayout = useCallback((event: LayoutChangeEvent) => {
    const width = Math.ceil(event.nativeEvent.layout.width);
    if (width > 0) firstCardWidthSV.value = width;
  }, [firstCardWidthSV]);

  const handleHeadlineLayout = useCallback((event: LayoutChangeEvent) => {
    const measured = Math.ceil(event.nativeEvent.layout.height);
    if (measured > 0) setTickerHeight(measured);
  }, []);

  const detailsSheet = selectedRow ? (
    <SessionPrDetailsSheet
      deviceId={deviceId}
      onClose={() => setVisible(false)}
      onClosed={() => {
        setSelected(null);
        lastSelectedRowRef.current = null;
      }}
      onOpen={onOpen}
      row={selectedRow}
      visible={visible}
    />
  ) : null;

  if (!summary || hidden) {
    return (
      <>
        {null}
        {detailsSheet}
      </>
    );
  }

  const headlineParts = formatHeadlineParts(summary.headline, t);
  const peekParts = peek
    ? { number: peek.number, text: t(`session.githubPrs.capsule.short.${peek.kind}`) }
    : null;
  const spokenSummary = headlineParts.number
    ? `${headlineParts.number} ${headlineParts.text}`
    : headlineParts.text;
  const capsuleA11yLabel = t('session.githubPrs.capsule.accessibilityLabel', {
    count: summary.total,
    summary: spokenSummary,
  });
  const maxCapsuleWidth = dockWidth > horizontalInset * 2 ? dockWidth - horizontalInset * 2 : undefined;
  const mountCards = !settledCollapsed && (expanded || reduceMotion === false);
  const screen = mountCards && Platform.OS === 'android' ? Dimensions.get('screen') : null;
  const tabletCards = screen !== null && Math.min(screen.width, screen.height) >= 600;
  const exitingTabletCards = tabletCards && !expanded;

  return (
    <>
      <View
        onLayout={handleDockLayout}
        onTouchStart={handleDockTouchStart}
        pointerEvents="box-none"
        style={[styles.dock, settledCollapsed ? styles.dockCollapsed : styles.dockExpanded]}
        testID="session.prStrip.dock"
      >
        {!settledCollapsed ? (
          <CapsuleMorphShell
            capsuleWidth={capsuleWidthSV}
            firstCardWidth={firstCardWidthSV}
            horizontalInset={horizontalInset}
            progress={progress}
          />
        ) : null}

        <GestureDetector gesture={capsulePanGesture}>
          <Reanimated.View
            accessibilityElementsHidden={expanded}
            importantForAccessibility={expanded ? 'no-hide-descendants' : 'auto'}
            pointerEvents={expanded ? 'none' : 'auto'}
            style={[
              styles.capsuleSlot,
              { left: horizontalInset },
              settledCollapsed ? styles.capsuleSlotCollapsed : styles.capsuleSlotMorphing,
              maxCapsuleWidth !== undefined && { maxWidth: maxCapsuleWidth },
              capsuleFadeStyle,
            ]}
          >
            <Pressable
              accessibilityHint={t('session.githubPrs.capsule.expandHint')}
              accessibilityLabel={capsuleA11yLabel}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              disabled={expanded}
              onPress={() => expand(true)}
              style={({ pressed }) => [
                styles.capsuleHitTarget,
                !settledCollapsed && styles.capsuleHitTargetCompact,
                pressed && !expanded && styles.pressed,
              ]}
              testID="session.prStrip.capsule"
            >
              <View
                onLayout={handleCapsuleLayout}
                style={[styles.capsulePill, !settledCollapsed && styles.capsulePillGhost]}
              >
                <PrCapsuleBeads summary={summary} animateLoop={!expanded} pulse={pulse} />

                <View style={[styles.tickerViewport, { height: tickerHeight }]}>
                  <Reanimated.View style={[styles.tickerRoll, tickerRollStyle]}>
                    <View
                      onLayout={handleHeadlineLayout}
                      style={styles.tickerLine}
                      testID="session.prStrip.headline"
                    >
                      {headlineParts.number ? (
                        <Text numberOfLines={1} style={styles.capsuleNumber}>
                          {headlineParts.number}
                        </Text>
                      ) : null}
                      <Text
                        ellipsizeMode="tail"
                        numberOfLines={1}
                        style={[styles.capsuleHeadline, summary.quiet && styles.capsuleHeadlineQuiet]}
                      >
                        {headlineParts.text}
                      </Text>
                    </View>
                    {peekParts ? (
                      <View
                        style={[styles.tickerLine, { height: tickerHeight }]}
                        testID="session.prStrip.peek"
                      >
                        <Text numberOfLines={1} style={styles.capsuleNumber}>
                          {peekParts.number}
                        </Text>
                        <Text ellipsizeMode="tail" numberOfLines={1} style={styles.capsuleHeadline}>
                          {peekParts.text}
                        </Text>
                      </View>
                    ) : null}
                  </Reanimated.View>
                </View>

                <ChevronUp
                  color={colors.textTertiary}
                  size={iconSize.xs}
                  strokeWidth={iconStroke.regular}
                  style={styles.capsuleChevron}
                />
              </View>
            </Pressable>
          </Reanimated.View>
        </GestureDetector>

        {mountCards ? (
          <View
            importantForAccessibility={exitingTabletCards ? 'no-hide-descendants' : undefined}
            onAccessibilityEscape={() => collapse(false)}
            pointerEvents={expanded ? 'auto' : 'none'}
            style={styles.cardsLayer}
          >
            <GestureDetector gesture={cardsScrollGesture}>
              <ScrollView
                ref={scrollRef}
                accessibilityLabel={t('session.githubPrs.strip')}
                contentContainerStyle={[styles.content, { paddingHorizontal: horizontalInset }]}
                horizontal
                keyboardShouldPersistTaps="handled"
                showsHorizontalScrollIndicator={false}
                style={styles.strip}
                testID="session.prStrip"
              >
                {visibleRows.map((row, index) => (
                  <AnimatedCardSlot
                    key={prStatusKey(row.ref)}
                    index={index}
                    onLayout={index === 0 ? handleFirstCardLayout : undefined}
                    progress={progress}
                  >
                    <PrStripCard
                      exiting={exitingTabletCards}
                      onCollapse={() => collapse(false)}
                      onPressIn={() => {
                        suppressCardPressRef.current = false;
                      }}
                      onSelect={() => {
                        if (suppressCardPressRef.current || (tabletCards && !expandedRef.current)) return;
                        setSelected(prStatusKey(row.ref));
                        setVisible(true);
                      }}
                      row={row}
                    />
                  </AnimatedCardSlot>
                ))}
              </ScrollView>
            </GestureDetector>
          </View>
        ) : null}
      </View>

      {detailsSheet}
    </>
  );
}

function CapsuleMorphShell({
  horizontalInset,
  progress,
  capsuleWidth,
  firstCardWidth,
}: {
  horizontalInset: number;
  progress: SharedValue<number>;
  capsuleWidth: SharedValue<number>;
  firstCardWidth: SharedValue<number>;
}) {
  const styles = useThemedStyles(makeStyles);
  const animatedStyle = useAnimatedStyle(() => {
    const startW = capsuleWidth.value > 0 ? capsuleWidth.value : CAPSULE_FALLBACK_WIDTH;
    const endW = firstCardWidth.value > 0 ? firstCardWidth.value : CARD_MIN_WIDTH;
    return {
      width: interpolate(progress.value, [0, 1], [startW, endW], Extrapolation.CLAMP),
      height: interpolate(progress.value, [0, 1], [CAPSULE_HEIGHT, CARD_HEIGHT], Extrapolation.CLAMP),
      borderRadius: interpolate(
        progress.value,
        [0, 1],
        [CAPSULE_MORPH_RADIUS, CARD_MORPH_RADIUS],
        Extrapolation.CLAMP,
      ),
      opacity: interpolate(progress.value, [0.8, 1], [1, 0], Extrapolation.CLAMP),
    };
  });
  return (
    <Reanimated.View
      pointerEvents="none"
      style={[styles.morphShell, { left: horizontalInset }, animatedStyle]}
    />
  );
}

export function formatHeadlineParts(
  headline: PrCapsuleHeadline,
  t: (key: string, options?: Record<string, unknown>) => string,
): { number: string; text: string } {
  switch (headline.mode) {
    case 'single-pending':
      return {
        number: headline.number,
        text: t('session.githubPrs.capsule.pendingProgress', {
          completed: headline.completed,
          total: headline.total,
        }),
      };
    case 'single':
      return {
        number: headline.number,
        text: t(`session.githubPrs.capsule.short.${headline.kind}`),
      };
    case 'all':
      return {
        number: '',
        text: t(`session.githubPrs.capsule.all.${headline.kind}`),
      };
    case 'count':
      return {
        number: '',
        text: t(`session.githubPrs.capsule.count.${headline.kind}`, { count: headline.count }),
      };
  }
}

function AnimatedCardSlot({
  index,
  progress,
  onLayout,
  children,
}: {
  index: number;
  progress: SharedValue<number>;
  onLayout?: (event: LayoutChangeEvent) => void;
  children: ReactNode;
}) {
  const animatedStyle = useAnimatedStyle(() => {
    if (index === 0) {
      return {
        opacity: interpolate(progress.value, [0.8, 1], [0, 1], Extrapolation.CLAMP),
      };
    }
    const shift = -CARD_TUCK_STEP * Math.min(index, 3);
    return {
      opacity: interpolate(progress.value, [0.2, 1], [0, 1], Extrapolation.CLAMP),
      transform: [{ translateX: interpolate(progress.value, [0, 1], [shift, 0], Extrapolation.CLAMP) }],
    };
  });

  return (
    <Reanimated.View onLayout={onLayout} style={animatedStyle}>
      {children}
    </Reanimated.View>
  );
}

export function PrCapsuleBeads({ summary, animateLoop, pulse, markFailures }: {
  summary: PrCapsuleSummary;
  animateLoop: boolean;
  pulse?: { key: string; tick: number } | null;
  markFailures?: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.beads} testID="session.prStrip.beads">
      {summary.beads.map((row) => {
        const rowKey = prStatusKey(row.ref);
        return (
          <PrCapsuleBead
            key={rowKey}
            animateLoop={animateLoop}
            pulseTick={pulse?.key === rowKey ? pulse.tick : 0}
            row={row}
            markFailure={markFailures}
          />
        );
      })}
      {summary.overflowCount > 0 ? (
        <Text style={styles.overflowText} testID="session.prStrip.overflow">
          {`+${summary.overflowCount}`}
        </Text>
      ) : null}
    </View>
  );
}

export function PrCapsuleBead({
  row,
  pulseTick = 0,
  animateLoop,
  markFailure,
}: {
  row: HomeSessionPrInfo;
  pulseTick?: number;
  animateLoop: boolean;
  markFailure?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const reduceMotion = useReduceMotionEnabled();
  const status = okStatus(row.status);
  const { Icon, color } = prStatusVisual(status?.status ?? null, colors, status?.conflicts);
  const ring = useMemo(() => prCapsuleRingModel(row, RING_RADIUS), [row]);
  const scale = useSharedValue(1);

  useEffect(() => {
    if (pulseTick <= 0 || reduceMotion !== false) {
      cancelAnimation(scale);
      scale.value = 1;
      return;
    }
    scale.value = withSequence(
      withTiming(1.24, { duration: motionDuration.fast, easing: EASE_OUT }),
      withTiming(1, { duration: motionDuration.enter, easing: EASE_OUT }),
    );
  }, [pulseTick, reduceMotion, scale]);

  const pulseStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  const pendingArc = ring.mode === 'segments'
    ? ring.arcs.find((arc) => arc.kind === 'pending')
    : undefined;
  const staticArcs = ring.mode === 'segments'
    ? ring.arcs.filter((arc) => arc.kind !== 'pending')
    : [];

  return (
    <Reanimated.View
      style={[styles.bead, pulseStyle]}
      testID={`session.prStrip.bead.${row.ref.id}`}
    >
      <Svg
        height={BEAD_SIZE}
        style={StyleSheet.absoluteFill}
        viewBox={`0 0 ${RING_VIEWBOX} ${RING_VIEWBOX}`}
        width={BEAD_SIZE}
      >
        <G origin={`${RING_CENTER}, ${RING_CENTER}`} rotation={-90}>
          <Circle
            cx={RING_CENTER}
            cy={RING_CENTER}
            fill="none"
            r={RING_RADIUS}
            stroke={colors.surfaceChip}
            strokeWidth={iconStroke.medium}
          />
          {ring.mode === 'merged' ? (
            <Circle
              cx={RING_CENTER}
              cy={RING_CENTER}
              fill="none"
              r={RING_RADIUS}
              stroke={colors.prMerged}
              strokeOpacity={0.42}
              strokeWidth={iconStroke.medium}
            />
          ) : ring.mode === 'dashed' ? (
            <Circle
              cx={RING_CENTER}
              cy={RING_CENTER}
              fill="none"
              r={RING_RADIUS}
              stroke={colors.textTertiary}
              strokeDasharray="2.4 3.15"
              strokeLinecap="round"
              strokeOpacity={0.6}
              strokeWidth={iconStroke.medium}
            />
          ) : ring.mode === 'segments' ? (
            staticArcs.map((arc) => (
              <Circle
                key={arc.kind}
                cx={RING_CENTER}
                cy={RING_CENTER}
                fill="none"
                r={RING_RADIUS}
                stroke={SEGMENT_COLOR[arc.kind](colors)}
                strokeDasharray={`${arc.dashLength.toFixed(2)} ${Math.max(0, ring.circumference - arc.dashLength).toFixed(2)}`}
                strokeDashoffset={arc.dashOffset}
                strokeWidth={iconStroke.medium}
              />
            ))
          ) : null}
        </G>
      </Svg>
      {ring.mode === 'segments' && pendingArc ? (
        <BreathingRingArc
          circumference={ring.circumference}
          color={colors.statusAccent}
          dashLength={pendingArc.dashLength}
          dashOffset={pendingArc.dashOffset}
          enabled={animateLoop}
        />
      ) : null}
      {markFailure && prCapsuleKind(row) === 'failed' ? (
        <X color={colors.statusError} size={iconSize.md} strokeWidth={iconStroke.bold} />
      ) : (
        <Icon color={color} size={iconSize.xs} strokeWidth={iconStroke.medium} />
      )}
    </Reanimated.View>
  );
}

function BreathingRingArc({
  color,
  circumference,
  dashLength,
  dashOffset,
  enabled,
}: {
  color: string;
  circumference: number;
  dashLength: number;
  dashOffset: number;
  enabled: boolean;
}) {
  const animate = useLoopingAnimation(enabled);
  const opacity = useSharedValue(1);

  useEffect(() => {
    if (!animate) {
      cancelAnimation(opacity);
      opacity.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.38, { duration: BREATH_HALF_CYCLE_MS }),
        withTiming(1, { duration: BREATH_HALF_CYCLE_MS }),
      ),
      -1,
      false,
    );
    return () => {
      cancelAnimation(opacity);
      opacity.value = 1;
    };
  }, [animate, opacity]);

  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  return (
    <Reanimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, animatedStyle]}>
      <Svg
        height={BEAD_SIZE}
        viewBox={`0 0 ${RING_VIEWBOX} ${RING_VIEWBOX}`}
        width={BEAD_SIZE}
      >
        <G origin={`${RING_CENTER}, ${RING_CENTER}`} rotation={-90}>
          <Circle
            cx={RING_CENTER}
            cy={RING_CENTER}
            fill="none"
            r={RING_RADIUS}
            stroke={color}
            strokeDasharray={`${dashLength.toFixed(2)} ${Math.max(0, circumference - dashLength).toFixed(2)}`}
            strokeDashoffset={dashOffset}
            strokeWidth={iconStroke.medium}
          />
        </G>
      </Svg>
    </Reanimated.View>
  );
}

export function openPrLink(url: string, failedMessage: string): void {
  if (!url) {
    Alert.alert(failedMessage);
    return;
  }
  void Linking.openURL(url).catch(() => Alert.alert(failedMessage));
}

const SEGMENT_COLOR: Record<PrChecksSegmentKind, (colors: ThemeColors) => string> = {
  passed: (colors) => colors.statusDone,
  skipped: (colors) => colors.borderStrong,
  failed: (colors) => colors.statusError,
  pending: (colors) => colors.statusAccent,
};

const CHECK_LABEL_KEYS: Record<PrChecksSegmentKind, string> = {
  failed: 'plugins.prStatus.checksFailed',
  pending: 'plugins.prStatus.checksPending',
  passed: 'plugins.prStatus.checksPassed',
  skipped: 'plugins.prStatus.checksSkipped',
};

function PrStripCard({
  exiting,
  row,
  onSelect,
  onPressIn,
  onCollapse,
}: {
  exiting: boolean;
  row: HomeSessionPrInfo;
  onSelect(): void;
  onPressIn(): void;
  onCollapse(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const status = okStatus(row.status);
  const { Icon, color } = prStatusVisual(status?.status ?? null, colors, status?.conflicts);
  const repo = `${row.ref.owner}/${row.ref.repo}`;
  const number = prNumberLabel(row.ref);
  const title = status?.title.trim() || repo;
  const segments = prChecksSegments(status?.checks);
  const checks = status?.checks;
  const stateLabel = status
    ? t(`session.githubPrs.status.${status.status}`)
    : t('session.githubPrs.statusUnavailable');
  const conflict = status?.conflicts === true && (status.status === 'open' || status.status === 'draft');
  const checkParts = (['failed', 'pending', 'passed', 'skipped'] as const)
    .map((kind) => segments.find((segment) => segment.kind === kind))
    .filter((segment) => segment !== undefined)
    .map((segment) => `${segment.count} ${t(CHECK_LABEL_KEYS[segment.kind])}`);
  const accessibilityLabel = [
    `${repo} ${number}`,
    title !== repo ? title : null,
    stateLabel,
    conflict ? t('plugins.prStatus.mergeConflict') : null,
    ...checkParts,
  ].filter(Boolean).join(' · ');
  const summary = checks && checks.failed > 0
    ? { Glyph: CircleX, tint: colors.statusError, count: checks.failed }
    : checks && checks.pending > 0
      ? { Glyph: Clock, tint: colors.statusAccent, count: checks.pending }
      : checks && checks.passed > 0
        ? { Glyph: Check, tint: colors.statusDone, count: null }
        : null;
  return (
    <Pressable
      {...(exiting ? { accessible: false, focusable: false, disabled: true } : {})}
      accessibilityActions={[{ name: 'collapse', label: t('session.githubPrs.capsule.collapse') }]}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === 'collapse') onCollapse();
      }}
      onPress={onSelect}
      onPressIn={onPressIn}
      style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      testID={`session.prStrip.card.${row.ref.id}`}
    >
      <View>
        {prChecksInFlight(status) && <PendingHalo color={color} />}
        <Icon color={color} size={iconSize.md} strokeWidth={iconStroke.regular} />
      </View>
      <View style={styles.body}>
        <Text numberOfLines={1} style={styles.title}>{title}</Text>
        <View style={styles.meta}>
          <Text numberOfLines={1} style={styles.metaText}>
            {segments.length > 0 ? number : `${number} · ${stateLabel}`}
          </Text>
          {segments.length > 0 ? (
            <View style={styles.track} testID={`session.prStrip.checks.${row.ref.id}`}>
              {segments.map((segment) => (
                <View
                  key={segment.kind}
                  style={[styles.segment, { backgroundColor: SEGMENT_COLOR[segment.kind](colors), flexGrow: segment.count }]}
                  testID={`session.prStrip.segment.${segment.kind}`}
                />
              ))}
            </View>
          ) : null}
          {summary ? (
            <View style={styles.summary}>
              <summary.Glyph color={summary.tint} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              {summary.count !== null ? <Text style={styles.metaText}>{summary.count}</Text> : null}
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

function PendingHalo({ color }: { color: string }) {
  const animate = useLoopingAnimation();
  const opacity = useSharedValue(0.1);
  useEffect(() => {
    if (!animate) {
      cancelAnimation(opacity);
      opacity.value = 0.1;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.24, { duration: BREATH_HALF_CYCLE_MS }),
        withTiming(0.1, { duration: BREATH_HALF_CYCLE_MS }),
      ),
      -1,
      false,
    );
    return () => {
      cancelAnimation(opacity);
      opacity.value = 0.1;
    };
  }, [animate, opacity]);
  const animatedStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Reanimated.View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { borderRadius: radius.pill, backgroundColor: color }, animatedStyle]}
    />
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  dock: {
    justifyContent: 'flex-end',
    position: 'relative',
  },
  dockCollapsed: {
    height: CAPSULE_HIT_HEIGHT,
    marginTop: -CAPSULE_TOP_SLOP,
  },
  dockExpanded: {
    height: CARD_HEIGHT,
    marginBottom: spacing.sm,
  },
  morphShell: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    bottom: 0,
    position: 'absolute',
    zIndex: 2,
  },
  capsuleSlot: {
    bottom: 0,
    position: 'absolute',
    zIndex: 3,
  },
  capsuleSlotCollapsed: {
    height: CAPSULE_HIT_HEIGHT,
  },
  capsuleSlotMorphing: {
    height: CAPSULE_HEIGHT,
  },
  capsuleHitTarget: {
    height: CAPSULE_HIT_HEIGHT,
    justifyContent: 'flex-end',
    paddingBottom: spacing.sm,
    paddingTop: CAPSULE_TOP_SLOP,
  },
  capsuleHitTargetCompact: {
    height: CAPSULE_HEIGHT,
    paddingBottom: 0,
    paddingTop: 0,
  },
  capsulePill: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.sm,
    height: CAPSULE_HEIGHT,
    overflow: 'hidden',
    paddingLeft: spacing.xs,
    paddingRight: CAPSULE_PADDING_RIGHT,
  },
  capsulePillGhost: {
    backgroundColor: 'transparent',
    borderColor: 'transparent',
  },
  beads: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: BEAD_GAP,
  },
  bead: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: BEAD_SIZE,
    justifyContent: 'center',
    width: BEAD_SIZE,
  },
  overflowText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
    marginLeft: spacing.xs / 2,
  },
  tickerViewport: {
    flexShrink: 1,
    minWidth: 0,
    overflow: 'hidden',
  },
  tickerRoll: {
    alignItems: 'flex-start',
    maxWidth: '100%',
  },
  tickerLine: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    maxWidth: '100%',
  },
  capsuleNumber: {
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  capsuleHeadline: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  capsuleHeadlineQuiet: {
    color: colors.textTertiary,
    fontWeight: fontWeight.regular,
  },
  capsuleChevron: {
    flexShrink: 0,
  },
  cardsLayer: {
    bottom: 0,
    height: CARD_HEIGHT,
    left: 0,
    position: 'absolute',
    right: 0,
    zIndex: 1,
  },
  strip: { flexGrow: 0 },
  content: { gap: spacing.sm },
  card: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    height: CARD_HEIGHT,
    maxWidth: CARD_MAX_WIDTH,
    minWidth: CARD_MIN_WIDTH,
    paddingHorizontal: spacing.md,
  },
  pressed: { opacity: 0.72 },
  body: { flexShrink: 1, flexGrow: 1, minWidth: 0 },
  title: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  meta: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  metaText: {
    fontVariant: ['tabular-nums'],
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  track: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    flexDirection: 'row',
    flexGrow: 1,
    flexShrink: 1,
    gap: StyleSheet.hairlineWidth,
    height: CI_TRACK_HEIGHT,
    minWidth: spacing.xxl,
    overflow: 'hidden',
  },
  segment: { flexBasis: 0, height: '100%' },
  summary: { alignItems: 'center', flexDirection: 'row', flexShrink: 0, gap: spacing.xs },
});
