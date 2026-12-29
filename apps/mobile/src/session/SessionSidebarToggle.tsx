import { useMemo, useRef } from 'react';
import { View, type GestureResponderEvent, type ViewInstance } from 'react-native';
import { runOnJS, useSharedValue } from 'react-native-reanimated';
import { GestureDetector } from '@/platform/gestureHandler';
import { navigationChrome } from '@/theme/tokens';
import { SessionSidebarToggleButton } from './SessionSidebarToggleButton';
import { useSessionPaneMotion } from './sessionPaneMotion';
import { useSessionSidebarCollapsedIntent, type SessionSidebarToggleState } from './sessionSidebarIntent';
import { sidebarTap, sidebarTapsInWorklet } from './sidebarTap';

const PRESSABLE_RETENTION = { left: 20, top: 20, right: 20, bottom: 30 };

function releasedOnButton(x: number, y: number) {
  'worklet';
  return x > -PRESSABLE_RETENTION.left && x < navigationChrome.target + PRESSABLE_RETENTION.right
    && y > -PRESSABLE_RETENTION.top && y < navigationChrome.target + PRESSABLE_RETENTION.bottom;
}

export function SessionSidebarToggle({ toggle, testID }: { toggle: SessionSidebarToggleState; testID?: string }) {
  const collapsed = useSessionSidebarCollapsedIntent();
  const motion = useSessionPaneMotion();
  const origin = useRef<ViewInstance>(null);
  const pressedAt = useSharedValue({ x: 0, y: 0 });
  const tap = useMemo(() => {
    if (!sidebarTapsInWorklet || !motion) return null;
    const { launch } = motion;
    return sidebarTap().onBegin(event => {
      'worklet';
      pressedAt.value = { x: event.absoluteX - event.x, y: event.absoluteY - event.y };
    }).onEnd((event, successful) => {
      'worklet';
      if (!successful || !releasedOnButton(event.absoluteX - pressedAt.value.x, event.absoluteY - pressedAt.value.y)) return;
      launch(event.absoluteX - event.x, event.absoluteY - event.y);
      runOnJS(toggle.onToggle)();
    });
  }, [motion, pressedAt, toggle]);
  const press = (event?: GestureResponderEvent) => {
    if (!tap || !event?.nativeEvent?.touches) toggle.onToggle(origin.current);
  };
  const button = <View ref={origin} collapsable={false}>
    <SessionSidebarToggleButton collapsed={collapsed} onPress={press} testID={testID} />
  </View>;
  return tap ? <GestureDetector gesture={tap}>{button}</GestureDetector> : button;
}
