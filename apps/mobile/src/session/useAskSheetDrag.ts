import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Keyboard, PanResponder } from 'react-native';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import {
  cancelAnimation,
  Easing,
  runOnJS,
  runOnUI,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { Gesture } from '@/platform/gestureHandler';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration, motionEasing } from '@/theme';
import {
  ASK_SHEET_DRAG_ACTIVATE_OFFSET_Y,
  ASK_SHEET_DRAG_FAIL_OFFSET_X,
  applyAskSheetDrag,
  applyCollapsedAskBarDrag,
  normalizeAskSheetBounds,
  settleAskSheetDrag,
  settleCollapsedAskBarDrag,
  shouldTakeAskSheetPanResponder,
  type AskSheetSettle,
  type AskSheetSnap,
  type AskSheetSnapBounds,
} from '@/session/askSheetDragModel';

export interface UseAskSheetDragInput {
  bounds: AskSheetSnapBounds;
  snap: AskSheetSnap;
  onSnapChange: (snap: AskSheetSnap) => void;
  onCollapse: () => void;
}

const isStoreClient = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

function hasDragMoved(start: number, current: number): boolean {
  'worklet';
  return Math.abs(current - start) >= 4;
}

function dismissKeyboard() {
  Keyboard.dismiss();
}

export function useAskSheetDrag(input: UseAskSheetDragInput) {
  const latest = useRef(input);
  latest.current = input;
  const reduceMotion = useReduceMotionEnabled();
  const normalizedBounds = useMemo(() => normalizeAskSheetBounds(input.bounds), [input.bounds.half, input.bounds.full]);
  const maxHeight = useSharedValue(normalizedBounds[input.snap]);
  const measuredHeight = useSharedValue(normalizedBounds[input.snap]);
  const startHeight = useSharedValue(normalizedBounds[input.snap]);
  const active = useSharedValue(false);
  const settledSnap = useSharedValue<AskSheetSnap>(input.snap);
  const gestureId = useSharedValue(0);
  const mounted = useRef(true);
  const lastNotification = useRef<{ snap: AskSheetSnap; id: number } | null>(null);
  const panTransferY = useRef(0);
  const geometry = useSharedValue({ bounds: normalizedBounds, snap: input.snap });

  const notify = useCallback((target: AskSheetSettle, id: number) => {
    if (!mounted.current || id !== gestureId.value) return;
    if (target === 'collapse') {
      Keyboard.dismiss();
      latest.current.onCollapse();
      return;
    }
    lastNotification.current = { snap: target, id };
    latest.current.onSnapChange(target);
  }, [gestureId]);

  const recordMeasuredHeight = useCallback((height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    runOnUI((nextHeight: number) => {
      'worklet';
      if (!active.value) {
        measuredHeight.value = nextHeight;
      }
    })(height);
  }, [active, measuredHeight]);

  useEffect(() => {
    const nextGeometry = { bounds: normalizedBounds, snap: input.snap };
    const duration = reduceMotion === false ? motionDuration.fast : 0;
    const notification = lastNotification.current;
    const observedGesture = notification?.snap === input.snap ? notification.id : gestureId.value;
    runOnUI((next: typeof nextGeometry, durationMs: number, observed: number) => {
      'worklet';
      if (next.snap !== geometry.value.snap && observed === gestureId.value) {
        settledSnap.value = next.snap;
      }
      geometry.value = next;
      if (active.value) {
        maxHeight.value = Math.min(maxHeight.value, next.bounds.full);
        return;
      }
      maxHeight.value = withTiming(next.bounds[settledSnap.value], {
        duration: durationMs,
        easing: Easing.bezier(...motionEasing.move),
      });
    })(nextGeometry, duration, observedGesture);
  }, [active, geometry, gestureId, maxHeight, normalizedBounds, input.snap, reduceMotion, settledSnap]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelAnimation(maxHeight);
    };
  }, [maxHeight]);

  const buildPanGesture = useCallback(() => Gesture.Pan()
    .activeOffsetY([-ASK_SHEET_DRAG_ACTIVATE_OFFSET_Y, ASK_SHEET_DRAG_ACTIVATE_OFFSET_Y])
    .failOffsetX([-ASK_SHEET_DRAG_FAIL_OFFSET_X, ASK_SHEET_DRAG_FAIL_OFFSET_X])
    .onBegin(() => {
      'worklet';
      if (active.value) return;
      cancelAnimation(maxHeight);
      gestureId.value += 1;
      active.value = true;
      const currentVisible = Math.min(measuredHeight.value, maxHeight.value);
      startHeight.value = currentVisible > 0 ? currentVisible : maxHeight.value;
      maxHeight.value = startHeight.value;
      runOnJS(dismissKeyboard)();
    })
    .onUpdate((event) => {
      'worklet';
      if (!active.value) return;
      maxHeight.value = applyAskSheetDrag({
        startHeight: startHeight.value,
        translationY: event.translationY,
        maxHeight: geometry.value.bounds.full,
      });
    })
    .onFinalize((event, successful) => {
      'worklet';
      if (!active.value) return;
      active.value = false;
      const current = geometry.value;
      const id = gestureId.value;
      const target = successful && hasDragMoved(startHeight.value, maxHeight.value)
        ? settleAskSheetDrag({
          startSnap: settledSnap.value,
          startHeight: startHeight.value,
          draggedHeight: maxHeight.value,
          velocityY: event.velocityY,
          bounds: current.bounds,
        })
        : settledSnap.value;
      if (target === 'collapse') {
        runOnJS(notify)(target, id);
        return;
      }
      settledSnap.value = target;
      runOnJS(notify)(target, id);
      maxHeight.value = withTiming(current.bounds[target], {
        duration: reduceMotion === false ? motionDuration.fast : 0,
        easing: Easing.bezier(...motionEasing.move),
      });
    }), [active, geometry, gestureId, maxHeight, measuredHeight, notify, reduceMotion, settledSnap, startHeight]);

  const gesture = useMemo(() => buildPanGesture(), [buildPanGesture]);
  const headerGesture = useMemo(() => buildPanGesture(), [buildPanGesture]);

  const panHandlers = useMemo(() => {
    if (!isStoreClient) return {};
    const settle = (successful: boolean, velocityY: number) => {
      panTransferY.current = 0;
      active.value = false;
      const currentBounds = normalizeAskSheetBounds(latest.current.bounds);
      if (!successful || !hasDragMoved(startHeight.value, maxHeight.value)) {
        maxHeight.value = withTiming(currentBounds[settledSnap.value], {
          duration: reduceMotion === false ? motionDuration.fast : 0,
        });
        return;
      }
      const target = settleAskSheetDrag({
        startSnap: settledSnap.value,
        startHeight: startHeight.value,
        draggedHeight: maxHeight.value,
        velocityY,
        bounds: currentBounds,
      });
      if (target === 'collapse') {
        notify(target, gestureId.value);
        return;
      }
      settledSnap.value = target;
      maxHeight.value = withTiming(currentBounds[target], {
        duration: reduceMotion === false ? motionDuration.fast : 0,
      });
      notify(target, gestureId.value);
    };
    const dragTo = (dy: number) => {
      maxHeight.value = applyAskSheetDrag({
        startHeight: startHeight.value,
        translationY: dy + panTransferY.current,
        maxHeight: normalizeAskSheetBounds(latest.current.bounds).full,
      });
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_event, gestureState) => {
        if (!shouldTakeAskSheetPanResponder(gestureState.dx, gestureState.dy)) return false;
        panTransferY.current = gestureState.dy;
        return true;
      },
      onPanResponderReject: () => {
        panTransferY.current = 0;
      },
      onPanResponderGrant: () => {
        cancelAnimation(maxHeight);
        gestureId.value += 1;
        const currentVisible = Math.min(measuredHeight.value, maxHeight.value);
        startHeight.value = currentVisible > 0 ? currentVisible : maxHeight.value;
        maxHeight.value = startHeight.value;
        active.value = true;
        dismissKeyboard();
        if (panTransferY.current !== 0) dragTo(0);
      },
      onPanResponderMove: (_event, gestureState) => dragTo(gestureState.dy),
      onPanResponderRelease: (_event, gestureState) => settle(true, gestureState.vy * 1000),
      onPanResponderTerminate: () => settle(false, 0),
      onPanResponderTerminationRequest: () => false,
    }).panHandlers;
  }, [active, gestureId, maxHeight, measuredHeight, notify, reduceMotion, settledSnap, startHeight]);

  const animatedStyle = useAnimatedStyle(() => ({
    maxHeight: maxHeight.value,
  }));

  return { animatedStyle, gesture, headerGesture, panHandlers, recordMeasuredHeight };
}

export interface UseCollapsedAskBarDragInput {
  bounds: AskSheetSnapBounds;
  enabled: boolean;
  onExpand: (snap: AskSheetSnap) => void;
}

export function useCollapsedAskBarDrag(input: UseCollapsedAskBarDragInput) {
  const latest = useRef(input);
  latest.current = input;
  const reduceMotion = useReduceMotionEnabled();
  const translateY = useSharedValue(0);
  const normalizedBounds = useMemo(() => normalizeAskSheetBounds(input.bounds), [input.bounds.half, input.bounds.full]);
  const boundsValue = useSharedValue(normalizedBounds);

  useEffect(() => {
    boundsValue.value = normalizedBounds;
  }, [boundsValue, normalizedBounds]);

  useEffect(() => () => {
    cancelAnimation(translateY);
  }, [translateY]);

  const expand = useCallback((snap: AskSheetSnap) => {
    Keyboard.dismiss();
    latest.current.onExpand(snap);
  }, []);

  const gesture = useMemo(() => Gesture.Pan()
    .enabled(input.enabled)
    .activeOffsetY([-6, 6])
    .failOffsetX([-14, 14])
    .onBegin(() => {
      'worklet';
      cancelAnimation(translateY);
    })
    .onUpdate((event) => {
      'worklet';
      translateY.value = applyCollapsedAskBarDrag(event.translationY);
    })
    .onFinalize((event, successful) => {
      'worklet';
      const target = successful
        ? settleCollapsedAskBarDrag({
          translationY: event.translationY,
          velocityY: event.velocityY,
          bounds: boundsValue.value,
        })
        : 'collapse';
      translateY.value = withTiming(0, {
        duration: reduceMotion === false ? motionDuration.fast : 0,
        easing: Easing.bezier(...motionEasing.move),
      });
      if (target !== 'collapse') {
        runOnJS(expand)(target);
      }
    }), [boundsValue, expand, input.enabled, reduceMotion, translateY]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  return { animatedStyle, gesture };
}
