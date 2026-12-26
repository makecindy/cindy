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
  applyAskSheetDrag,
  applyCollapsedAskBarDrag,
  normalizeAskSheetBounds,
  settleAskSheetDrag,
  settleCollapsedAskBarDrag,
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
  const settledGestureId = useSharedValue(0);
  const collapseGestureId = useSharedValue(0);
  const deferredSnap = useRef<{ snap: AskSheetSnap; id: number } | null>(null);
  const mounted = useRef(true);
  const lastNotification = useRef<{ snap: AskSheetSnap; id: number } | null>(null);
  const prevSnapRef = useRef<AskSheetSnap>(input.snap);
  const geometry = useSharedValue({ bounds: normalizedBounds, snap: input.snap });

  const notify = useCallback((target: AskSheetSettle, id: number) => {
    if (!mounted.current) return;
    const currentId = gestureId.value;
    if (target === 'collapse') {
      if (id === currentId) {
        deferredSnap.current = null;
        Keyboard.dismiss();
        latest.current.onCollapse();
        return;
      }
      // A touch can cancel the collapse after JS has already deferred the preceding snap.
      const pending = deferredSnap.current;
      if (!pending || id !== collapseGestureId.value) return;
      target = pending.snap;
      id = pending.id;
    }
    if (id !== currentId) {
      if (id !== settledGestureId.value || target !== settledSnap.value) return;
      if (currentId === collapseGestureId.value) {
        deferredSnap.current = { snap: target, id };
        return;
      }
    }
    deferredSnap.current = null;
    lastNotification.current = { snap: target, id };
    latest.current.onSnapChange(target);
  }, [collapseGestureId, gestureId, settledGestureId, settledSnap]);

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
    const snapChanged = prevSnapRef.current !== input.snap;
    prevSnapRef.current = input.snap;
    const observedGesture = notification?.snap === input.snap ? notification.id : gestureId.value;
    if (notification && (notification.snap === input.snap || snapChanged)) {
      lastNotification.current = null;
    }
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
    .activeOffsetY([-4, 4])
    .failOffsetX([-14, 14])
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
      if (!successful || !hasDragMoved(startHeight.value, maxHeight.value)) {
        maxHeight.value = withTiming(current.bounds[settledSnap.value], {
          duration: reduceMotion === false ? motionDuration.fast : 0,
          easing: Easing.bezier(...motionEasing.move),
        });
        return;
      }
      const target = settleAskSheetDrag({
        startSnap: settledSnap.value,
        startHeight: startHeight.value,
        draggedHeight: maxHeight.value,
        velocityY: event.velocityY,
        bounds: current.bounds,
      });
      if (target === 'collapse') {
        collapseGestureId.value = id;
        runOnJS(notify)(target, id);
        return;
      }
      settledGestureId.value = id;
      settledSnap.value = target;
      runOnJS(notify)(target, id);
      maxHeight.value = withTiming(current.bounds[target], {
        duration: reduceMotion === false ? motionDuration.fast : 0,
        easing: Easing.bezier(...motionEasing.move),
      });
    }), [active, collapseGestureId, geometry, gestureId, maxHeight, measuredHeight, notify, reduceMotion, settledGestureId, settledSnap, startHeight]);

  const gesture = useMemo(() => buildPanGesture(), [buildPanGesture]);
  const headerGesture = useMemo(() => buildPanGesture(), [buildPanGesture]);

  const panHandlers = useMemo(() => {
    if (!isStoreClient) return {};
    const settle = (successful: boolean, velocityY: number) => {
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
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        cancelAnimation(maxHeight);
        gestureId.value += 1;
        const currentVisible = Math.min(measuredHeight.value, maxHeight.value);
        startHeight.value = currentVisible > 0 ? currentVisible : maxHeight.value;
        maxHeight.value = startHeight.value;
        active.value = true;
        dismissKeyboard();
      },
      onPanResponderMove: (_event, gestureState) => {
        maxHeight.value = applyAskSheetDrag({
          startHeight: startHeight.value,
          translationY: gestureState.dy,
          maxHeight: normalizeAskSheetBounds(latest.current.bounds).full,
        });
      },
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
