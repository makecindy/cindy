import { useMemo, useState } from 'react';
import { Platform, useWindowDimensions } from 'react-native';
import { cancelAnimation, runOnJS, useSharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useStableCallback } from '@/hooks/useStableCallback';
import { Gesture } from '@/platform/gestureHandler';
import { HOME_DRAWER_EDGE } from './homeDrawerEdge';
import { useHasActiveNativeModal } from './nativeModalPresentation';

const INTENT_DISTANCE = 8;
const HORIZONTAL_BIAS = 1.5;
const OPEN_VELOCITY = 800;

export function useHomeDrawerWidth() {
  const { width } = useWindowDimensions();
  const { left } = useSafeAreaInsets();
  return Math.max(1, Math.min(320, Math.round(width * 0.82)) + left);
}

export function useHomeDrawerPull({ enabled, systemGestureLeft, listLeft, onBegin, onOpen }: {
  enabled: boolean;
  systemGestureLeft?: number;
  listLeft: number;
  onBegin(): void;
  onOpen(): void;
}) {
  const modal = useHasActiveNativeModal();
  const available = enabled && !modal;
  const width = useHomeDrawerWidth();
  const [pulling, setPulling] = useState(false);
  const progress = useSharedValue(0);
  const start = useSharedValue({ x: 0, y: 0 });
  const tracking = useSharedValue(false);
  const inset = Math.max(0, (systemGestureLeft ?? 0) - listLeft);
  const edgeWidth = Platform.OS === 'android' && systemGestureLeft === undefined
    ? HOME_DRAWER_EDGE * 2 : HOME_DRAWER_EDGE;
  const begin = useStableCallback(() => {
    if (!available) return;
    onBegin();
    setPulling(true);
  });
  const finish = useStableCallback((open: boolean) => {
    setPulling(false);
    if (available && open) onOpen();
  });
  const gesture = useMemo(() => Gesture.Pan()
    .enabled(available)
    .hitSlop({ left: -inset, width: edgeWidth })
    .maxPointers(1)
    .manualActivation(true)
    .onTouchesDown((event, manager) => {
      'worklet';
      const touch = event.allTouches[0];
      if (!touch || event.numberOfTouches !== 1) return manager.fail();
      start.value = { x: touch.absoluteX, y: touch.absoluteY };
    })
    .onTouchesMove((event, manager) => {
      'worklet';
      const touch = event.allTouches[0];
      if (!touch || tracking.value) return;
      const dx = touch.absoluteX - start.value.x;
      const dy = touch.absoluteY - start.value.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < INTENT_DISTANCE) return;
      if (dx > Math.abs(dy) * HORIZONTAL_BIAS) manager.activate();
      else manager.fail();
    })
    .onStart(event => {
      'worklet';
      tracking.value = true;
      cancelAnimation(progress);
      progress.value = Math.max(0, Math.min(1, (event.absoluteX - start.value.x) / width));
      runOnJS(begin)();
    })
    .onUpdate(event => {
      'worklet';
      progress.value = Math.max(0, Math.min(1, (event.absoluteX - start.value.x) / width));
    })
    .onFinalize((event, success) => {
      'worklet';
      if (!tracking.value) return;
      tracking.value = false;
      const dx = event.absoluteX - start.value.x;
      runOnJS(finish)(success && (dx > width / 3 || event.velocityX > OPEN_VELOCITY));
    }), [available, begin, edgeWidth, finish, inset, progress, start, tracking, width]);
  return { gesture, progress, pulling: available && pulling, rowInset: available ? inset + edgeWidth : 0 };
}
