import { useMemo, type ReactElement } from 'react';
import { StyleSheet } from 'react-native';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { Gesture, GestureDetector, NativeControlPressable } from '@/platform/gestureHandler';
import { navigationChrome } from '@/theme/tokens';
import { sessionPaneLayout } from './sessionPaneLayout';
import { useSidebarToggleEcho, type SidebarToggleEchoState } from './sessionPaneMotion';
import { sidebarTapsInWorklet } from './sidebarTap';

const SIZE = navigationChrome.target;

type TouchesProps = { active: boolean; children: ReactElement };

export function SidebarToggleTouches({ active, children }: TouchesProps) {
  const echo = useSidebarToggleEcho();
  return echo && sidebarTapsInWorklet ? <TouchesWhileSliding echo={echo} active={active}>{children}</TouchesWhileSliding> : children;
}

function TouchesWhileSliding({ echo: { covers, onPress }, active, children }: TouchesProps & { echo: SidebarToggleEchoState }) {
  const { canCollapseSidebar } = sessionPaneLayout(useAdaptiveWindow());
  const enabled = active && canCollapseSidebar;
  const landed = useSharedValue({ x: 0, y: 0 });
  const press = useStableCallback(() => onPress.current?.());
  const gesture = useMemo(() => Gesture.Manual().enabled(enabled)
    .onTouchesDown((event, manager) => {
      'worklet';
      const touch = event.allTouches[0];
      if (event.numberOfTouches !== 1 || !touch || !covers(touch.absoluteX, touch.absoluteY)) return manager.fail();
      landed.value = { x: touch.absoluteX, y: touch.absoluteY };
      manager.begin();
      manager.activate();
    })
    .onTouchesMove((event, manager) => {
      'worklet';
      const touch = event.allTouches[0];
      if (touch && Math.hypot(touch.absoluteX - landed.value.x, touch.absoluteY - landed.value.y) > SIZE) manager.fail();
    })
    .onTouchesUp((_event, manager) => {
      'worklet';
      manager.end();
    })
    .onEnd((_event, successful) => {
      'worklet';
      if (successful) runOnJS(press)();
    }), [covers, enabled, landed, press]);
  return <GestureDetector gesture={gesture}>{children}</GestureDetector>;
}

export function SidebarToggleEcho() {
  const echo = useSidebarToggleEcho();
  return echo && !sidebarTapsInWorklet ? <>
    <PlacedToggleEcho {...echo} edge={echo.startEdge} testID="session.sidebarToggleEcho" />
    <PlacedToggleEcho {...echo} testID="session.sidebarToggleFollower" />
  </> : null;
}

function PlacedToggleEcho({ frame, edge, target, onPress, testID }: SidebarToggleEchoState & { testID: string }) {
  const place = useAnimatedStyle(() => {
    const spot = target.value === null ? null : frame.value;
    return { transform: [
      { translateX: spot ? spot.fromEdge + edge.value : -SIZE },
      { translateY: spot ? spot.y : -SIZE },
    ] };
  });
  return <Animated.View collapsable={false} accessible={false} importantForAccessibility="no-hide-descendants"
    style={[styles.area, place]} testID={testID}>
    <NativeControlPressable onPress={() => onPress.current?.()} style={styles.fill} />
  </Animated.View>;
}

const styles = StyleSheet.create({
  area: { position: 'absolute', left: 0, top: 0, width: SIZE, height: SIZE, zIndex: 41 },
  fill: { flex: 1 },
});
