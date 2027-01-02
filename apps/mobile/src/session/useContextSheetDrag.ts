import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Dimensions, PanResponder, Platform } from 'react-native';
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

function hasDragMoved(start: number, current: number): boolean {
  'worklet';
  return Math.abs(current - start) >= 3;
}

export function useContextSheetDrag(input: UseContextSheetDragInput) {
  const latest = useRef(input);
  latest.current = input;
  const reduceMotion = useReduceMotionEnabled();
  const height = useSharedValue(input.heights[input.snap]);
  const startHeight = useSharedValue(height.value);
  const active = useSharedValue(false);
  const settledSnap = useSharedValue(input.snap);
  const gestureId = useSharedValue(0);
  const rebasedId = useSharedValue(-1);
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
    const currentId = gestureId.value;
    const observedGesture = notification?.snap === input.snap ? notification.id : currentId;
    const screen = Platform.OS === 'android' ? Dimensions.get('screen') : null;
    const tabletGesture = screen && Math.min(screen.width, screen.height) >= 600 ? currentId : null;
    runOnUI((next: typeof nextGeometry, durationMs: number, observed: number, resizeId: number | null) => {
      'worklet';
      const previous = geometry.value;
      if (next.snap !== previous.snap && observed === gestureId.value) settledSnap.value = next.snap;
      geometry.value = next;
      if (active.value) {
        const resized = next.heights.half !== previous.heights.half || next.heights.full !== previous.heights.full;
        if (resized && resizeId !== null) {
          const origin = next.heights[settledSnap.value];
          if (resizeId === gestureId.value) {
            active.value = false;
            height.value = origin;
            return;
          }
          startHeight.value = origin;
          rebasedId.value = gestureId.value;
        }
        height.value = Math.min(height.value, next.heights.full);
        return;
      }
      height.value = withTiming(next.heights[settledSnap.value], {
        duration: durationMs,
        easing: Easing.bezier(...motionEasing.move),
      });
    })(nextGeometry, duration, observedGesture, tabletGesture);
  }, [active, geometry, gestureId, height, input.heights.half, input.heights.full, input.snap, rebasedId, reduceMotion, settledSnap, startHeight]);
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
      startHeight.value = height.value;
    })
    .onUpdate((event) => {
      'worklet';
      if (!active.value) return;
      height.value = applyContextSheetDrag({ heights: geometry.value.heights, startHeight: startHeight.value, translationY: event.translationY });
    })
    .onFinalize((event, successful) => {
      'worklet';
      if (!active.value) return;
      active.value = false;
      const current = geometry.value;
      const id = gestureId.value;
      const draggedHeight = successful && rebasedId.value === id
        ? applyContextSheetDrag({ heights: current.heights, startHeight: startHeight.value, translationY: event.translationY })
        : height.value;
      const target = successful && hasDragMoved(startHeight.value, draggedHeight)
        ? settleContextSheetDrag({ draggedHeight, heights: current.heights })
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
    }), [active, geometry, gestureId, height, notify, rebasedId, reduceMotion, settledSnap, startHeight]);

  const panHandlers = useMemo(() => {
    if (!isStoreClient) return {};
    const settle = (successful: boolean, dy?: number) => {
      if (!active.value) return;
      active.value = false;
      const draggedHeight = dy !== undefined && rebasedId.value === gestureId.value
        ? applyContextSheetDrag({ heights: latest.current.heights, startHeight: startHeight.value, translationY: dy })
        : height.value;
      if (!successful || !hasDragMoved(startHeight.value, draggedHeight)) {
        height.value = withTiming(latest.current.heights[settledSnap.value], { duration: reduceMotion === false ? motionDuration.fast : 0 });
        return;
      }
      const target = settleContextSheetDrag({ draggedHeight, heights: latest.current.heights });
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
        startHeight.value = height.value;
        active.value = true;
      },
      onPanResponderMove: (_event, event) => {
        if (!active.value) return;
        height.value = applyContextSheetDrag({ heights: latest.current.heights, startHeight: startHeight.value, translationY: event.dy });
      },
      onPanResponderRelease: (_event, event) => settle(true, event.dy),
      onPanResponderTerminate: () => settle(false),
      onPanResponderTerminationRequest: () => false,
    }).panHandlers;
  }, [active, gestureId, height, notify, rebasedId, reduceMotion, settledSnap, startHeight]);

  const animatedStyle = useAnimatedStyle(() => ({ height: height.value }));
  return { animatedStyle, gesture, panHandlers };
}
