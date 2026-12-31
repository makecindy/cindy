import { TaskDrawerPresentation, useTaskDrawerPresentation } from './TaskDrawerPresentation';
import { SharedTaskListContent, useSharedTaskList } from './SharedTaskList';
import { HomePopupsDismissedContext } from './homePopupState';
import { useIsFocused } from 'expo-router/react-navigation';
import type { ViewInstance } from 'react-native';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ComponentProps } from 'react';
import { AccessibilityInfo, BackHandler, findNodeHandle, Modal, Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation, Easing, runOnJS, runOnUI, useAnimatedReaction, useAnimatedStyle, useDerivedValue, useSharedValue, withSpring, withTiming, type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Gesture, GestureDetector, GestureHandlerRootView } from '@/platform/gestureHandler';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { mobileDrawerSpring, motionDuration, motionEasing } from '@/theme/tokens';
import type { RemoteSessionListItem } from './sessionList';
import type { SidebarSessionRemovalBridge } from './sessionRemovalNavigation';
import { MobileHome } from './HomeSurface';
import { PANE_DIVIDER_BAND, PaneEdgeInsetProvider, usePaneEdgeInset, useSessionPaneDivider } from './SessionPaneDivider';
import { NativeHistoryHost, NativeHistorySlot, NativeTaskDrawerHost, taskDrawerHandoffAvailable } from './NativeResidentHistory';
import { HomePresentationFocus } from './HomePresentationFocus';
import { LocalHomeList, useSlidingSidebarColumn } from './ResidentHomeList';
import { PaneColumnClip, useSessionPaneMotion } from './sessionPaneMotion';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getActiveNativeModalCount } from './nativeModalPresentation';
import { useWallpaper } from '@/theme/wallpaper';

const DRAWER_CLOSE_DISTANCE_RATIO = 1 / 3;
const DRAWER_CLOSE_VELOCITY = -800;
const DRAWER_EXIT_SPRING_WATCHDOG_MS = 1000;
const DRAWER_OPEN_SPRING_WATCHDOG_MS = 1000;
const FLOATING_MODAL_SETTLE_TIMEOUT_MS = 600;
const DRAWER_OPEN_DISTANCE_RATIO = 1 / 3;
const DRAWER_OPEN_VELOCITY = 800;
const DRAWER_STRETCH = 120;
const DRAWER_HOME_TRAVEL = 96;

type FloatingModalPhase = 'idle' | 'presenting' | 'presented' | 'dismissing';

export function rubberBand(offset: number): number {
  'worklet';
  const magnitude = Math.abs(offset);
  return Math.sign(offset) * DRAWER_STRETCH * (1 - 1 / ((magnitude * 0.55) / DRAWER_STRETCH + 1));
}

export type SessionListDrawerMotion = {
  progress: SharedValue<number>;
  dragX: SharedValue<number>;
  tracking: SharedValue<boolean>;
  settling: SharedValue<boolean>;
};

export function useSessionListDrawerMotion(initialProgress = 0): SessionListDrawerMotion {
  const progress = useSharedValue(initialProgress);
  const dragX = useSharedValue(0);
  const tracking = useSharedValue(false);
  const settling = useSharedValue(false);
  return useMemo(() => ({ progress, dragX, tracking, settling }), [progress, dragX, tracking, settling]);
}

export function useSessionListDrawerOpenGesture({ motion, enabled, overlayMounted, width, onOpen, onCancel, onSettle, onSwipeBack }: {
  motion: SessionListDrawerMotion;
  enabled: boolean;
  overlayMounted: boolean;
  width: number;
  onOpen(): void;
  onCancel(): void;
  onSettle(opened: boolean): void;
  onSwipeBack?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const panelWidth = Math.max(1, width + insets.left);
  const reduceMotion = useReduceMotionEnabled();
  const startProgress = useSharedValue(0);
  const enabledShared = useSharedValue(enabled);
  const mountedShared = useSharedValue(overlayMounted);
  useLayoutEffect(() => { mountedShared.value = overlayMounted; }, [mountedShared, overlayMounted]);
  useLayoutEffect(() => { enabledShared.value = enabled; }, [enabled, enabledShared]);
  return useMemo(() => {
    const { progress, dragX, tracking, settling } = motion;
    const pan = Gesture.Pan().enabled(enabled)
      .activeOffsetX(16)
      .failOffsetX(-16)
      .failOffsetY([-16, 16]);
    if (onSwipeBack) {
      return pan.onEnd((event, success) => {
        'worklet';
        if (success && (event.translationX > panelWidth * DRAWER_OPEN_DISTANCE_RATIO || event.velocityX > DRAWER_OPEN_VELOCITY)) {
          runOnJS(onSwipeBack)();
        }
      });
    }
    return pan
      .onStart((event) => {
        'worklet';
        cancelAnimation(progress);
        settling.value = false;
        dragX.value = 0;
        startProgress.value = mountedShared.value && progress.value > 0 && progress.value < 1 ? progress.value : 0;
        progress.value = Math.max(0, Math.min(1, startProgress.value + event.translationX / panelWidth));
        tracking.value = true;
        runOnJS(onOpen)();
      })
      .onUpdate((event) => {
        'worklet';
        if (!tracking.value) return;
        progress.value = Math.max(0, Math.min(1, startProgress.value + event.translationX / panelWidth));
      })
      .onEnd((event, success) => {
        'worklet';
        if (!tracking.value || success === false || !enabledShared.value) return;
        tracking.value = false;
        const released = Math.max(0, Math.min(1, startProgress.value + event.translationX / panelWidth));
        progress.value = released;
        const opened = released > DRAWER_OPEN_DISTANCE_RATIO || event.velocityX > DRAWER_OPEN_VELOCITY;
        if (opened) {
          settling.value = reduceMotion === false && released < 1;
          progress.value = settling.value
            ? withSpring(1, { ...mobileDrawerSpring, velocity: event.velocityX / panelWidth }, () => {
              settling.value = false;
            })
            : 1;
        } else {
          if (!mountedShared.value) progress.value = 0;
          runOnJS(onCancel)();
        }
        runOnJS(onSettle)(opened);
      })
      .onFinalize((event) => {
        'worklet';
        if (!tracking.value) return;
        tracking.value = false;
        const eventProgress = typeof event?.translationX === 'number'
          ? Math.max(0, Math.min(1, startProgress.value + event.translationX / panelWidth))
          : 0;
        const released = Math.max(progress.value, eventProgress);
        const velocityX = typeof event?.velocityX === 'number' ? event.velocityX : 0;
        const opened = enabledShared.value && (released > DRAWER_OPEN_DISTANCE_RATIO || velocityX > DRAWER_OPEN_VELOCITY);
        if (opened) {
          progress.value = released;
          settling.value = reduceMotion === false && released < 1;
          progress.value = settling.value
            ? withSpring(1, { ...mobileDrawerSpring, velocity: velocityX / panelWidth }, () => {
              settling.value = false;
            })
            : 1;
          runOnJS(onSettle)(true);
          return;
        }
        if (!mountedShared.value) progress.value = 0;
        runOnJS(onCancel)();
        runOnJS(onSettle)(false);
      });
  }, [enabled, enabledShared, mountedShared, motion, onCancel, onOpen, onSettle, onSwipeBack, panelWidth, reduceMotion, startProgress]);
}

export function SessionListDrawer(props: ComponentProps<typeof SessionListDrawerSurface>) {
  const presentation = useTaskDrawerPresentation();
  const column = useSlidingColumnProps(props.persistent === true);
  if (!presentation) return <SessionListDrawerSurface {...props} {...column} />;
  return <TaskDrawerPresentation element={<SessionListDrawerSurface {...props} {...column} motion={presentation.motion} />} />;
}

function useSlidingColumnProps(persistent: boolean) {
  const sidebar = useSlidingSidebarColumn();
  const column = persistent ? sidebar : null;
  const focused = useIsFocused();
  const [retained, setRetained] = useState(column?.open === true);
  const retainable = focused && column !== null;
  const retain = retainable && (retained || column.open);
  if (retained !== retain && (retain || !retainable)) setRetained(retain);
  useEffect(() => {
    if (!retainable || retain) return;
    const handle = requestIdleCallback(() => setRetained(true));
    return () => cancelIdleCallback(handle);
  }, [retainable, retain]);
  return column && {
    open: column.open || retain, width: column.width, live: column.live, popupsHidden: column.dismissed, sliding: true,
  };
}

export function SessionListDrawerSurface({ currentSessionId, yieldsToBody, currentDeviceId, currentBotId, currentGroupId, persistent = false, newSessionInSystemBar = false, aboveSystemBar = false,
  onClose, onClosed, onModalDismissed, onSelectSession, runNavigation, newSessionActionRef, sessionRemovalBridgeRef, open, width, topInset, resize, motion, retainedHeight: requestedRetainedHeight, onColumnReady, retainPresentation = false, immediateExit = false, live = true, popupsHidden = false, sliding = false,
}: {
  currentSessionId: string;
  yieldsToBody?: boolean;
  currentDeviceId?: string;
  currentBotId?: string;
  currentGroupId?: string;
  retainPresentation?: boolean;
  immediateExit?: boolean;
  live?: boolean;
  popupsHidden?: boolean;
  sliding?: boolean;
  topInset?: number;
  persistent?: boolean;
  newSessionInSystemBar?: boolean;
  aboveSystemBar?: boolean;
  retainedHeight?: number;
  onClose(): void;
  onClosed?(): void;
  onModalDismissed?(): void;
  onColumnReady?(): void;
  onSelectSession?(item: RemoteSessionListItem): boolean | void;
  runNavigation(action: () => boolean | void): boolean | void;
  newSessionActionRef?: MutableRefObject<(() => void) | null>;
  sessionRemovalBridgeRef?: MutableRefObject<SidebarSessionRemovalBridge>;
  open: boolean;
  width: number;
  resize?: {
    bounds: { min: number; max: number };
    onResize(width: number): void;
    home?: { width: number; open(): void };
  };
  motion?: SessionListDrawerMotion;
}) {
  const styles = useThemedStyles(makeStyles);
  const { selected: wallpaper } = useWallpaper();
  const window = useAdaptiveWindow();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionEnabled();
  const sharedList = useSharedTaskList();
  const paneMotion = useSessionPaneMotion();
  const focused = useIsFocused();
  const localSurfaceId = `task-drawer:${useId()}`;
  const surfaceId = sharedList?.surfaceId ?? localSurfaceId;
  const ownMotion = useSessionListDrawerMotion(open ? 1 : 0);
  const { progress, dragX, tracking, settling } = motion ?? ownMotion;
  const stretch = useSharedValue(0);
  const closeVelocity = useSharedValue<number | null>(null);
  const [homeWidth, setHomeWidth] = useState<number | null>(null);
  const shownWidth = homeWidth ?? Math.max(1, width);
  const panelWidth = Math.max(1, shownWidth + insets.left);
  const dismissingRef = useRef(false);
  const [keepMounted, setMounted] = useState(open);
  const mounted = open || keepMounted;
  if (open && !keepMounted) setMounted(true);
  const retainedHeight = requestedRetainedHeight
    ?? (persistent && sharedList ? Math.max(1, window.height - (topInset ?? insets.top)) : undefined);
  const retainHome = !!NativeHistoryHost && !!NativeHistorySlot
    && retainedHeight !== undefined && retainedHeight > 0;
  const [prepared, setPrepared] = useState(false);
  if (retainHome && mounted && !prepared) setPrepared(true);
  useEffect(() => {
    if (!retainHome) { setPrepared(false); return; }
    if (prepared) return;
    const handle = requestIdleCallback(() => setPrepared(true));
    return () => cancelIdleCallback(handle);
  }, [retainHome, prepared]);
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const openRef = useRef(open);
  openRef.current = open;
  const finishClose = useCallback(() => {
    if (openRef.current) return;
    settling.value = false;
    cancelAnimation(stretch);
    stretch.value = 0;
    closeVelocity.value = null;
    setHomeWidth(null);
    setMounted(false);
  }, [closeVelocity, settling, stretch]);
  const presentation = useRef({ aboveSystemBar, panelWidth, top: topInset ?? insets.top });
  const [presentedPersistent, setPresentedPersistent] = useState(persistent);
  const [handoff, setHandoff] = useState<{ width: number; top: number } | null>(null);
  if (presentedPersistent !== persistent) {
    if (persistent && presentation.current.aboveSystemBar && mounted
      && retainHome && NativeTaskDrawerHost && taskDrawerHandoffAvailable) {
      setHandoff({ width: presentation.current.panelWidth, top: presentation.current.top });
    } else setHandoff(null);
    setPresentedPersistent(persistent);
  }
  useLayoutEffect(() => {
    presentation.current = { aboveSystemBar, panelWidth, top: topInset ?? insets.top };
  });
  if (handoff && !retainHome) setHandoff(null);
  const persistentRef = useRef(persistent);
  persistentRef.current = persistent;
  const finishHandoff = useCallback(() => {
    setHandoff(current => persistentRef.current && current === handoff ? null : current);
  }, [handoff]);
  useEffect(() => {
    if (persistent && !handoff) onColumnReady?.();
  }, [persistent, handoff, onColumnReady]);
  const previousPersistent = useRef(persistent);
  const columnCollapsed = useRef(false);
  const collapsingColumn = previousPersistent.current && !persistent && !open;
  useLayoutEffect(() => {
    if (!previousPersistent.current && persistent) {
      cancelAnimation(progress);
      cancelAnimation(dragX);
      cancelAnimation(stretch);
      progress.value = 1;
      dragX.value = 0;
      tracking.value = false;
      settling.value = false;
      stretch.value = 0;
      closeVelocity.value = null;
      setHomeWidth(null);
    }
    if (previousPersistent.current && !persistent && !open) {
      columnCollapsed.current = true;
      cancelAnimation(progress);
      progress.value = 0;
      dragX.value = 0;
      setMounted(false);
    }
    previousPersistent.current = persistent;
  }, [persistent, open, progress, dragX, stretch, tracking, settling, closeVelocity]);
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasMountedRef = useRef(mounted);
  useEffect(() => {
    const wasMounted = wasMountedRef.current;
    wasMountedRef.current = mounted;
    if (!wasMounted || mounted) return;
    if (columnCollapsed.current) { columnCollapsed.current = false; return; }
    if (openRef.current) return;
    onClosedRef.current?.();
  }, [mounted]);
  useLayoutEffect(() => {
    if (open) dismissingRef.current = false;
  }, [open]);
  const drawerStateConverged = presentedPersistent === persistent && !(handoff && !retainHome);
  const showSurface = mounted && !collapsingColumn && !(sharedList && retainHome && persistent && !handoff);
  const floatingModalVisible = showSurface && ((!persistent && aboveSystemBar) || !!handoff);
  const showColumnOverlay = showSurface && (persistent || !aboveSystemBar);
  const coordinateIosFloatingModal = Platform.OS === 'ios';
  const [floatingModalHosted, setFloatingModalHosted] = useState(floatingModalVisible);
  if (drawerStateConverged && floatingModalVisible && !floatingModalHosted) setFloatingModalHosted(true);
  const [floatingModalPhase, setFloatingModalPhase] = useState<FloatingModalPhase>(
    () => (floatingModalVisible ? (coordinateIosFloatingModal ? 'presenting' : 'presented') : 'idle'),
  );
  if (drawerStateConverged) {
    if (coordinateIosFloatingModal) {
      if (floatingModalVisible && floatingModalPhase === 'idle') setFloatingModalPhase('presenting');
      else if (!floatingModalVisible && floatingModalPhase === 'presented') setFloatingModalPhase('dismissing');
    } else {
      const desiredPhase: FloatingModalPhase = floatingModalVisible ? 'presented' : 'idle';
      if (floatingModalPhase !== desiredPhase) setFloatingModalPhase(desiredPhase);
    }
  }
  const coordinatesFloatingModal = coordinateIosFloatingModal && !persistent && aboveSystemBar;
  const holdsOpening = coordinatesFloatingModal && reduceMotion === false;
  const awaitsFloatingModal = holdsOpening && floatingModalPhase !== 'presented';
  const [openingSettled, setOpeningSettled] = useState(false);
  if (!mounted && openingSettled) setOpeningSettled(false);
  const openingAttemptRef = useRef(0);
  const openingReadyRef = useRef(false);
  const settleOpening = useStableCallback((attempt: number) => {
    if (holdsOpening && attempt === openingAttemptRef.current) setOpeningSettled(true);
  });
  const openIntent = useSharedValue(open);
  const gestureOpening = useSharedValue(0);
  useAnimatedReaction(
    () => !tracking.value && !settling.value,
    (idle, wasIdle) => {
      if (!idle || wasIdle || gestureOpening.value === 0) return;
      const attempt = gestureOpening.value;
      gestureOpening.value = 0;
      runOnJS(settleOpening)(attempt);
    },
  );
  useLayoutEffect(() => {
    openIntent.value = open;
    const openingReady = open && !awaitsFloatingModal;
    const startsOpening = openingReady && !openingReadyRef.current;
    openingReadyRef.current = openingReady;
    if (!openingReady) return;
    const attempt = ++openingAttemptRef.current;
    if (holdsOpening && startsOpening) setOpeningSettled(false);
    runOnUI((animate: boolean) => {
      'worklet';
      if (!openIntent.value) return;
      closeVelocity.value = null;
      if (tracking.value || settling.value) {
        gestureOpening.value = attempt;
        return;
      }
      const effective = Math.max(0, Math.min(1, progress.value + dragX.value / panelWidth));
      progress.value = effective;
      dragX.value = 0;
      if (!animate || effective === 1) {
        progress.value = 1;
        runOnJS(settleOpening)(attempt);
        return;
      }
      progress.value = withSpring(1, mobileDrawerSpring, () => {
        'worklet';
        runOnJS(settleOpening)(attempt);
      });
    })(reduceMotion === false && !persistent && !dismissingRef.current);
    const watchdog = holdsOpening
      ? setTimeout(settleOpening, DRAWER_OPEN_SPRING_WATCHDOG_MS, attempt) : undefined;
    return () => {
      openingAttemptRef.current += 1;
      clearTimeout(watchdog);
    };
  }, [awaitsFloatingModal, closeVelocity, dragX, gestureOpening, holdsOpening, open, openIntent, panelWidth, persistent, progress, reduceMotion, settleOpening, settling, tracking]);

  useEffect(() => {
    if (open || !mountedRef.current) return;
    const floatingModalPendingShow = !persistent && aboveSystemBar && !handoff && !floatingModalShownRef.current;
    if (reduceMotion !== false || persistent || dismissingRef.current || immediateExit || floatingModalPendingShow) {
      cancelAnimation(progress);
      progress.value = 0;
      dragX.value = 0;
      finishClose();
      return;
    }
    let exitActive = true;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const completeExit = () => {
      if (!exitActive || openRef.current) return;
      exitActive = false;
      clearTimeout(watchdog);
      finishClose();
    };
    const armWatchdog = (duration: number) => {
      if (!exitActive) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (!exitActive || openRef.current) return;
        progress.value = 0;
        completeExit();
      }, duration);
    };
    runOnUI(() => {
      'worklet';
      if (openIntent.value) return;
      const effective = Math.max(0, Math.min(1, progress.value + dragX.value / panelWidth));
      progress.value = effective;
      dragX.value = 0;
      if (effective === 0) {
        runOnJS(finishClose)();
        return;
      }
      const releaseVel = closeVelocity.value;
      if (releaseVel !== null) {
        closeVelocity.value = 0;
        runOnJS(armWatchdog)(DRAWER_EXIT_SPRING_WATCHDOG_MS);
        progress.value = withSpring(0, { ...mobileDrawerSpring, velocity: releaseVel }, (finished) => {
          'worklet';
          if (finished) runOnJS(completeExit)();
        });
        return;
      }
      const remainingDuration = motionDuration.exit * effective;
      runOnJS(armWatchdog)(remainingDuration);
      progress.value = withTiming(
        0,
        { duration: remainingDuration, easing: Easing.bezier(...motionEasing.in) },
        (finished) => {
          'worklet';
          if (finished) runOnJS(completeExit)();
        },
      );
    })();
    return () => {
      exitActive = false;
      clearTimeout(watchdog);
    };
  }, [aboveSystemBar, closeVelocity, dragX, finishClose, handoff, immediateExit, open, openIntent, panelWidth, progress, reduceMotion, persistent]);

  useEffect(() => {
    if (!open || persistent) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [onClose, open, persistent]);

  const closeFromGesture = useStableCallback(onClose);
  const home = resize?.home;
  const homeFullWidth = home?.width;
  const enterHome = useStableCallback(() => {
    if (!home) return;
    dismissingRef.current = true;
    setHomeWidth(home.width - insets.left);
    home.open();
  });
  const stretchTo = useCallback((overflow: number) => { stretch.value = rubberBand(overflow); }, [stretch]);
  const settleStretch = useCallback(() => {
    stretch.value = withSpring(0, mobileDrawerSpring);
  }, [stretch]);
  const panelOffset = useDerivedValue(() => persistent ? 0 : Math.max(-panelWidth,
    Math.min(0, (progress.value - 1) * panelWidth + dragX.value)));
  const getEdgeLeft = useCallback(() => {
    'worklet';
    return panelWidth + Math.max(0, stretch.value) + panelOffset.value;
  }, [panelOffset, panelWidth, stretch]);
  const edge = useSessionPaneDivider({
    enabled: !persistent && open && !!resize, width, bounds: resize?.bounds ?? null,
    left: panelWidth, getLeft: getEdgeLeft, top: topInset ?? insets.top, bottom: insets.bottom,
    onResize: resize?.onResize ?? ignoreResize, elastic: { onStretch: stretchTo, onSettle: settleStretch },
  });
  const homeAt = useSharedValue(DRAWER_HOME_TRAVEL);
  const homeEntered = useSharedValue(false);
  const edgeInset = edge.rowInset;
  const gestures = useMemo(() => {
    const settleSlide = (translationX: number, velocityX: number) => {
      'worklet';
      const offsetX = (progress.value - 1) * panelWidth + Math.min(0, translationX);
      if (offsetX < -panelWidth * DRAWER_CLOSE_DISTANCE_RATIO || velocityX < DRAWER_CLOSE_VELOCITY) {
        closeVelocity.value = velocityX / panelWidth;
        runOnJS(closeFromGesture)();
        return;
      }
      const effective = Math.max(0, Math.min(1, progress.value + dragX.value / panelWidth));
      cancelAnimation(progress);
      cancelAnimation(dragX);
      progress.value = effective;
      dragX.value = 0;
      progress.value = withSpring(1, { ...mobileDrawerSpring, velocity: velocityX / panelWidth });
    };
    const panel = Gesture.Pan().enabled(!persistent && open)
      .hitSlop({ right: -edgeInset })
      .activeOffsetX(-16)
      .failOffsetX(16)
      .failOffsetY([-16, 16])
      .onStart(() => {
        'worklet';
        cancelAnimation(progress);
        cancelAnimation(dragX);
      })
      .onUpdate((event) => {
        'worklet';
        dragX.value = Math.min(0, event.translationX);
      })
      .onEnd((event) => {
        'worklet';
        settleSlide(event.translationX, event.velocityX);
      });
    const scrim = Gesture.Pan().enabled(!persistent && open)
      .onTouchesDown((event, manager) => {
        'worklet';
        const touch = event.allTouches[0];
        if (edgeInset && touch && touch.x < getEdgeLeft() + edgeInset) manager.fail();
      })
      .activeOffsetX([-16, 16])
      .failOffsetY([-16, 16])
      .onStart((event) => {
        'worklet';
        cancelAnimation(progress);
        cancelAnimation(dragX);
        cancelAnimation(stretch);
        homeEntered.value = false;
        const room = homeFullWidth === undefined ? 0 : homeFullWidth - (event.absoluteX - event.translationX);
        homeAt.value = Math.min(DRAWER_HOME_TRAVEL, Math.max(24, room * 0.6));
      })
      .onUpdate((event) => {
        'worklet';
        if (homeEntered.value) return;
        if (event.translationX <= 0) {
          stretch.value = 0;
          dragX.value = event.translationX;
          return;
        }
        dragX.value = 0;
        if (homeFullWidth !== undefined && event.translationX >= homeAt.value) {
          homeEntered.value = true;
          runOnJS(enterHome)();
          return;
        }
        stretch.value = rubberBand(event.translationX);
      })
      .onEnd((event) => {
        'worklet';
        if (homeEntered.value) return;
        stretch.value = withSpring(0, mobileDrawerSpring);
        settleSlide(event.translationX, event.velocityX);
      });
    return { panel, scrim };
  }, [closeFromGesture, closeVelocity, dragX, edgeInset, enterHome, getEdgeLeft, homeAt, homeEntered, homeFullWidth, open, panelWidth, persistent, progress, stretch]);

  const scrimStyle = useAnimatedStyle(() => ({
    opacity: Math.max(0, Math.min(1, progress.value + dragX.value / panelWidth)),
  }));
  const panelSizeStyle = useAnimatedStyle(() => ({
    width: Math.max(1, panelWidth + stretch.value),
  }));
  const panelSlideStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: panelOffset.value }],
  }));


  const residentEdgeInset = usePaneEdgeInset();
  const rowSwipeInset = persistent ? residentEdgeInset
    : retainHome && resize ? PANE_DIVIDER_BAND / 2 : edge.rowInset;
  const idleEdgeGesture = useMemo(() => Gesture.Pan().enabled(false), []);

  const homeHost = useRef({ onSelectSession, runNavigation });
  homeHost.current = { onSelectSession, runNavigation };
  const selectHomeSession = useCallback((item: RemoteSessionListItem) => homeHost.current.onSelectSession?.(item), []);
  const runHomeNavigation = useCallback((action: () => boolean | void) => homeHost.current.runNavigation(action), []);
  const selectsSession = !!onSelectSession;
  const highlightSidebarSelection = persistent && Platform.OS === 'ios' && Platform.isPad === true;
  const homeContent = useMemo(() => <PaneEdgeInsetProvider value={rowSwipeInset}><MobileHome newSessionActionRef={newSessionActionRef} sessionRemovalBridgeRef={sessionRemovalBridgeRef} width={shownWidth} yieldsToBody={yieldsToBody} currentSessionId={currentSessionId} currentDeviceId={currentDeviceId} currentBotId={currentBotId} currentGroupId={currentGroupId}
    highlightSidebarSelection={highlightSidebarSelection} newSessionInSystemBar={newSessionInSystemBar} newSessionInHeader={!persistent}
    onSelectSession={selectsSession ? selectHomeSession : undefined} runNavigation={runHomeNavigation} /></PaneEdgeInsetProvider>,
  [newSessionActionRef, sessionRemovalBridgeRef, shownWidth, yieldsToBody, currentSessionId, currentDeviceId, currentBotId, currentGroupId, highlightSidebarSelection, newSessionInSystemBar, persistent, rowSwipeInset, selectsSession, selectHomeSession, runHomeNavigation]);
  const surfaceReady = mounted && !collapsingColumn && (!coordinatesFloatingModal || floatingModalPhase === 'presented');
  const listActive = surfaceReady && (!holdsOpening || openingSettled);
  const contentInteractive = open && !popupsHidden && (!sharedList || !retainHome || surfaceReady);
  const [popupHost, setPopupHost] = useState<'idle' | 'presenting' | 'column' | 'drawer' | null>(persistent ? 'column' : 'idle');
  const nextPopupHost = persistent ? 'column'
    : open ? (contentInteractive ? 'drawer' : popupHost === 'idle' ? 'presenting' : popupHost)
      : popupHost === 'column' || popupHost === 'idle' ? popupHost : null;
  if (popupHost !== nextPopupHost) setPopupHost(nextPopupHost);
  const popupsDismissed = popupsHidden || nextPopupHost === null;
  const scopedHomeContent = useMemo(() => <HomePopupsDismissedContext.Provider value={popupsDismissed}>
    {homeContent}
  </HomePopupsDismissedContext.Provider>, [homeContent, popupsDismissed]);
  const homeContentRef = useRef<ViewInstance>(null);
  useEffect(() => {
    if (!contentInteractive || persistent) return;
    const timer = setTimeout(() => {
      const node = findNodeHandle(homeContentRef.current);
      if (node != null) AccessibilityInfo.setAccessibilityFocus(node);
    }, motionDuration.enter);
    return () => clearTimeout(timer);
  }, [contentInteractive, persistent]);

  const RetainedHost = NativeTaskDrawerHost ?? NativeHistoryHost;
  const retainedHome = retainHome && (prepared || mounted) && RetainedHost ? sharedList
    ? <SharedTaskListContent retainPresentation={retainPresentation} width={shownWidth} height={retainedHeight!} active={listActive && live} onDock={persistent && handoff ? finishHandoff : undefined}>{scopedHomeContent}</SharedTaskListContent>
    : <RetainedHost key="home" surfaceId={surfaceId}
    testID="sessionDrawer.retainedHost" pointerEvents="none" accessibilityElementsHidden
    style={{ position: 'absolute', width: shownWidth, height: retainedHeight }}>
    <LocalHomeList><HomePresentationFocus active={mounted && !collapsingColumn}>{scopedHomeContent}</HomePresentationFocus></LocalHomeList>
  </RetainedHost> : null;
  const floatingModalPhaseRef = useRef<FloatingModalPhase>(floatingModalPhase);
  floatingModalPhaseRef.current = floatingModalPhase;
  const nativeModalVisible = coordinateIosFloatingModal
    ? floatingModalPhase === 'presenting' || floatingModalPhase === 'presented'
    : floatingModalVisible;
  const floatingModalVisibleRef = useRef(floatingModalVisible);
  floatingModalVisibleRef.current = floatingModalVisible;
  const nativeModalVisibleRef = useRef(nativeModalVisible);
  nativeModalVisibleRef.current = nativeModalVisible;
  const onModalDismissedRef = useRef(onModalDismissed);
  onModalDismissedRef.current = onModalDismissed;
  const prevNativeModalVisibleRef = useRef(false);
  const modalPresentedAtRef = useRef<number | null>(null);
  const floatingModalShownRef = useRef(false);
  const prevNativeModalVisibleSyncRef = useRef(nativeModalVisible);
  if (nativeModalVisible !== prevNativeModalVisibleSyncRef.current) {
    prevNativeModalVisibleSyncRef.current = nativeModalVisible;
    floatingModalShownRef.current = false;
  }
  useEffect(() => {
    if (!coordinateIosFloatingModal) return;
    if (floatingModalPhase === 'presenting') {
      const timer = setTimeout(() => {
        if (floatingModalPhaseRef.current !== 'presenting') return;
        const wanted = floatingModalVisibleRef.current;
        const nextPhase: FloatingModalPhase = wanted ? 'presented' : 'dismissing';
        floatingModalPhaseRef.current = nextPhase;
        if (wanted) floatingModalShownRef.current = true;
        setFloatingModalPhase(nextPhase);
        mobileDebugLog('warn', 'lifecycle', 'task drawer modal', {
          event: 'show-timeout',
          open: openRef.current,
          mounted: mountedRef.current,
          wanted,
        });
      }, FLOATING_MODAL_SETTLE_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
    if (floatingModalPhase === 'dismissing') {
      const timer = setTimeout(() => {
        if (floatingModalPhaseRef.current !== 'dismissing') return;
        floatingModalShownRef.current = false;
        modalPresentedAtRef.current = null;
        const wanted = floatingModalVisibleRef.current;
        const nextPhase: FloatingModalPhase = wanted ? 'presenting' : 'idle';
        floatingModalPhaseRef.current = nextPhase;
        setFloatingModalPhase(nextPhase);
        if (nextPhase === 'idle') setFloatingModalHosted(false);
        mobileDebugLog('warn', 'lifecycle', 'task drawer modal', {
          event: 'dismiss-timeout',
          open: openRef.current,
          mounted: mountedRef.current,
          wanted,
        });
        if (nextPhase === 'idle') onModalDismissedRef.current?.();
      }, FLOATING_MODAL_SETTLE_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }
  }, [coordinateIosFloatingModal, floatingModalPhase]);
  useEffect(() => {
    const prev = prevNativeModalVisibleRef.current;
    prevNativeModalVisibleRef.current = nativeModalVisible;
    if (nativeModalVisible && !prev) {
      modalPresentedAtRef.current = Date.now();
      const activeNativeModals = getActiveNativeModalCount();
      mobileDebugLog(activeNativeModals > 0 ? 'warn' : 'info', 'lifecycle', 'task drawer modal', {
        event: 'present',
        open,
        mounted,
        handoff: !!handoff,
        activeNativeModals,
      });
    } else if (!nativeModalVisible && prev) {
      const elapsedMs = modalPresentedAtRef.current !== null
        ? Math.max(0, Date.now() - modalPresentedAtRef.current)
        : undefined;
      mobileDebugLog('info', 'lifecycle', 'task drawer modal', {
        event: 'hide',
        open,
        mounted,
        persistent,
        handoff: !!handoff,
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      });
    }
  }, [nativeModalVisible, handoff, mounted, open, persistent]);
  useEffect(() => () => {
    if (!nativeModalVisibleRef.current) return;
    mobileDebugLog('warn', 'lifecycle', 'task drawer modal', {
      event: 'unmount-while-visible',
      open: openRef.current,
      mounted: mountedRef.current,
      phase: floatingModalPhaseRef.current,
    });
  }, []);
  const handleFloatingModalShow = useCallback(() => {
    const phase = floatingModalPhaseRef.current;
    const wanted = floatingModalVisibleRef.current;
    if (coordinateIosFloatingModal) {
      if (phase === 'presenting') {
        const nextPhase: FloatingModalPhase = wanted ? 'presented' : 'dismissing';
        floatingModalPhaseRef.current = nextPhase;
        if (wanted) floatingModalShownRef.current = true;
        setFloatingModalPhase(nextPhase);
      }
    } else if (wanted) {
      floatingModalShownRef.current = true;
    }
    mobileDebugLog('info', 'lifecycle', 'task drawer modal', {
      event: 'show',
      open: openRef.current,
      mounted: mountedRef.current,
      wanted,
      activeNativeModals: getActiveNativeModalCount(),
    });
  }, [coordinateIosFloatingModal]);
  const handleFloatingModalDismiss = useCallback(() => {
    const elapsedMs = modalPresentedAtRef.current !== null
      ? Math.max(0, Date.now() - modalPresentedAtRef.current)
      : undefined;
    const phase = floatingModalPhaseRef.current;
    const accepted = !coordinateIosFloatingModal || phase === 'dismissing';
    if (accepted) {
      floatingModalShownRef.current = false;
      modalPresentedAtRef.current = null;
      if (coordinateIosFloatingModal) {
        const nextPhase: FloatingModalPhase = floatingModalVisibleRef.current ? 'presenting' : 'idle';
        floatingModalPhaseRef.current = nextPhase;
        setFloatingModalPhase(nextPhase);
        if (nextPhase === 'idle') onModalDismissedRef.current?.();
      }
    }
    mobileDebugLog('info', 'lifecycle', 'task drawer modal', {
      event: 'dismiss',
      open: openRef.current,
      mounted: mountedRef.current,
      stillVisible: floatingModalVisibleRef.current,
      phase,
      ignored: !accepted,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    });
  }, [coordinateIosFloatingModal]);
  const panel = (handoffShell: boolean) => <Animated.View style={[styles.panel, { paddingLeft: insets.left, paddingTop: topInset ?? insets.top, width: panelWidth },
        persistent && wallpaper !== 'none' && { backgroundColor: 'transparent' },
        sliding && { borderRightColor: 'transparent' },
        (!persistent || handoffShell) && panelSizeStyle,
        (!persistent || handoffShell) && panelSlideStyle,
        handoffShell && { width: handoff!.width, paddingTop: handoff!.top, backgroundColor: 'transparent', borderRightWidth: 0 },
      ]} testID="sessionDrawer.panel">
        <View ref={homeContentRef} style={styles.content} pointerEvents={contentInteractive ? 'auto' : 'none'}
          accessibilityElementsHidden={!contentInteractive} importantForAccessibility={contentInteractive ? 'auto' : 'no-hide-descendants'}>
          {retainHome && NativeHistorySlot ? <NativeHistorySlot surfaceId={surfaceId} selected={!handoffShell && (!sharedList || (focused || retainPresentation) && !persistent)}
            onDock={persistent && !handoffShell && taskDrawerHandoffAvailable ? finishHandoff : undefined}
            testID="sessionDrawer.retainedSlot" style={styles.content} />
            : Platform.OS === 'ios' ? <LocalHomeList>{scopedHomeContent}</LocalHomeList>
              : <HomePresentationFocus active={live} screenFocused={focused}>{scopedHomeContent}</HomePresentationFocus>}
        </View>

      </Animated.View>;
  const overlay = (handoffShell = false) => <GestureDetector gesture={handoffShell ? idleEdgeGesture : edge.gesture}>
  <View accessibilityViewIsModal={mounted && !persistent} pointerEvents={handoffShell ? "none" : "auto"}
    style={[styles.overlay, persistent && { width: panelWidth }]} testID="sessionDrawer.overlay">
    {!persistent ? <GestureDetector gesture={gestures.scrim}>
      <Animated.View style={[styles.scrim, scrimStyle]}>
        <Pressable accessibilityLabel={t('home.drawer.closeA11y')} accessibilityRole="button"
          onPress={onClose} style={styles.scrimPressable} testID="sessionDrawer.scrim" />
      </Animated.View>
    </GestureDetector> : null}
    {persistent && retainHome && NativeTaskDrawerHost && !handoffShell ? panel(false)
      : <GestureDetector gesture={gestures.panel}>{panel(handoffShell)}</GestureDetector>}
    {edge.edge && !handoffShell ? <Animated.View pointerEvents="box-none" style={[styles.edge, panelSizeStyle, panelSlideStyle]}>
      {edge.edge}
    </Animated.View> : null}
  </View>
  </GestureDetector>;
  return <>{retainedHome}
    {floatingModalHosted ? <Modal key="floating" animationType="none" transparent visible={nativeModalVisible}
      onRequestClose={onClose} onShow={handleFloatingModalShow} onDismiss={handleFloatingModalDismiss}
      supportedOrientations={['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right']}>
      {floatingModalVisible && nativeModalVisible ? (
        <GestureHandlerRootView style={[styles.window, { width: window.width, height: window.height }]}>{overlay(!!handoff)}</GestureHandlerRootView>
      ) : null}
    </Modal> : null}
    {!showColumnOverlay ? null : paneMotion
      ? <PaneColumnClip key="column" motion={paneMotion} width={window.width} still={!sliding}
        backgroundColor={sliding && wallpaper === 'none' ? colors.surface : undefined}
        dividerColor={sliding ? colors.border : undefined}>{overlay()}</PaneColumnClip>
      : <View key="column" pointerEvents="box-none" style={StyleSheet.absoluteFill}>{overlay()}</View>}
  </>;

}

function ignoreResize() {}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  overlay: { ...StyleSheet.absoluteFill, zIndex: 40 },
  scrim: { ...StyleSheet.absoluteFill, backgroundColor: colors.overlay },
  scrimPressable: { flex: 1 },
  panel: { backgroundColor: colors.surface, borderRightColor: colors.border, borderRightWidth: StyleSheet.hairlineWidth,
    position: 'absolute', top: 0, bottom: 0, left: 0 },
  content: { flex: 1, minHeight: 0 },
  edge: { ...StyleSheet.absoluteFill },
  window: { flexGrow: 0, flexShrink: 0 },
});
