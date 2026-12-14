import { useCallback, useEffect, useMemo, useRef } from 'react';
import { PanResponder } from 'react-native';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { cancelAnimation, Easing, runOnJS, runOnUI, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { Gesture } from '@/platform/gestureHandler';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration, motionEasing } from '@/theme';
import { applyContextSheetDrag, settleContextSheetDrag, type ContextSheetSnap, type ContextSheetSnapHeights } from '@/session/contextSheetModel';

export interface UseContextSheetDragInput {
  heights: ContextSheetSnapHeights;
  snap: ContextSheetSnap;
  onSnapChange: (snap: ContextSheetSnap) => void;
  onDismiss: () => void;
}

const isStoreClient = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;

function sheetDragOrigin(height: number, heights: ContextSheetSnapHeights) {
  'worklet';
  return {
    startHeight: Math.min(height, heights.full),
    heights: { half: Math.min(height, heights.half), full: heights.full },
  };
}

function hasDragMoved(start: number, current: number): boolean {
  'worklet';
  return Math.abs(current - start) >= 3;
}

export function useContextSheetDrag(input: UseContextSheetDragInput) {
  const latest = useRef(input);
  latest.current = input;
  const reduceMotion = useReduceMotionEnabled();
  const height = useSharedValue(input.heights[input.snap]);
  const origin = useSharedValue({ startHeight: input.heights[input.snap], heights: input.heights });
  const active = useSharedValue(false);
  const settledSnap = useSharedValue(input.snap);
  const gestureId = useSharedValue(0);
  const mounted = useRef(true);
  const lastNotification = useRef<{ snap: ContextSheetSnap; id: number } | null>(null);
  const geometry = useSharedValue({ heights: input.heights, snap: input.snap });
  const notify = useCallback((target: ContextSheetSnap | 'dismiss', id: number) => {
    if (!mounted.current || id !== gestureId.value) return;
    if (target === 'dismiss') latest.current.onDismiss();
    else {
      lastNotification.current = { snap: target, id };
      latest.current.onSnapChange(target);
    }
  }, [gestureId]);
  useEffect(() => {
    const nextGeometry = { heights: input.heights, snap: input.snap };
    const duration = reduceMotion === false ? motionDuration.fast : 0;
    const notification = lastNotification.current;
    const observedGesture = notification?.snap === input.snap ? notification.id : gestureId.value;
    runOnUI((next: typeof nextGeometry, durationMs: number, observed: number) => {
      'worklet';
      if (next.snap !== geometry.value.snap && observed === gestureId.value) settledSnap.value = next.snap;
      geometry.value = next;
      if (active.value) return;
      height.value = withTiming(next.heights[settledSnap.value], {
        duration: durationMs,
        easing: Easing.bezier(...motionEasing.move),
      });
    })(nextGeometry, duration, observedGesture);
  }, [active, geometry, gestureId, height, input.heights.half, input.heights.full, input.snap, reduceMotion, settledSnap]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelAnimation(height);
    };
  }, [height]);

  const gesture = useMemo(() => Gesture.Pan()
    .activeOffsetY([-3, 3])
    .failOffsetX([-12, 12])
    .onBegin(() => {
      'worklet';
      cancelAnimation(height);
      gestureId.value += 1;
      active.value = true;
      origin.value = sheetDragOrigin(height.value, geometry.value.heights);
    })
    .onUpdate((event) => {
      'worklet';
      height.value = applyContextSheetDrag({ ...origin.value, translationY: event.translationY });
    })
    .onFinalize((_event, successful) => {
      'worklet';
      active.value = false;
      const current = geometry.value;
      const id = gestureId.value;
      const target = successful && hasDragMoved(origin.value.startHeight, height.value)
        ? settleContextSheetDrag({ draggedHeight: height.value, heights: origin.value.heights })
        : settledSnap.value;
      if (target === 'dismiss') {
        runOnJS(notify)(target, id);
        return;
      }
      settledSnap.value = target;
      runOnJS(notify)(target, id);
      height.value = withTiming(current.heights[target], {
        duration: reduceMotion === false ? motionDuration.fast : 0,
        easing: Easing.bezier(...motionEasing.move),
      });
    }), [active, geometry, gestureId, height, notify, origin, reduceMotion, settledSnap]);

  const panHandlers = useMemo(() => {
    if (!isStoreClient) return {};
    const settle = (successful: boolean) => {
      active.value = false;
      if (!successful || !hasDragMoved(origin.value.startHeight, height.value)) {
        height.value = withTiming(latest.current.heights[settledSnap.value], { duration: reduceMotion === false ? motionDuration.fast : 0 });
        return;
      }
      const target = settleContextSheetDrag({ draggedHeight: height.value, heights: origin.value.heights });
      if (target === 'dismiss') notify(target, gestureId.value);
      else {
        settledSnap.value = target;
        height.value = withTiming(latest.current.heights[target], { duration: reduceMotion === false ? motionDuration.fast : 0 });
        notify(target, gestureId.value);
      }
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        cancelAnimation(height);
        gestureId.value += 1;
        origin.value = sheetDragOrigin(height.value, latest.current.heights);
        active.value = true;
      },
      onPanResponderMove: (_event, event) => {
        height.value = applyContextSheetDrag({ ...origin.value, translationY: event.dy });
      },
      onPanResponderRelease: () => settle(true),
      onPanResponderTerminate: () => settle(false),
      onPanResponderTerminationRequest: () => false,
    }).panHandlers;
  }, [active, gestureId, height, notify, origin, reduceMotion, settledSnap]);

  const animatedStyle = useAnimatedStyle(() => ({ height: Math.min(height.value, geometry.value.heights.full) }));
  return { animatedStyle, gesture, panHandlers };
}
