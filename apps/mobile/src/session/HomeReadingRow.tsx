import Constants, { ExecutionEnvironment } from 'expo-constants';
import { useLayoutEffect, useMemo, type ComponentPropsWithRef } from 'react';
import { Pressable, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import Reanimated, { ReduceMotion, useAnimatedStyle, useSharedValue, withDelay, withTiming } from 'react-native-reanimated';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';
import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { PENDING_OPEN_FALLBACK_MS } from './pendingOpen';

const isStoreClient = Constants.executionEnvironment === ExecutionEnvironment.StoreClient;
const AnimatedPressable = Reanimated.createAnimatedComponent(Pressable);
const REST = 0, FINGER_DOWN = 1, AWAITING_PRESS = 2;

type DimmingProps = Omit<ComponentPropsWithRef<typeof Pressable>, 'style'> & {
  style?: StyleProp<ViewStyle>;
  restOpacity?: number;
  hasInnerButton?: boolean;
  rowKey?: string;
};

export function DimmingPressable({ style, restOpacity = 1, hasInnerButton = false, rowKey, disabled, onPressIn, onPressOut, ...props }: DimmingProps) {
  const dim = useSharedValue(REST);
  const dimsOnTouch = !disabled && !hasInnerButton && !isStoreClient;
  useLayoutEffect(() => () => { dim.value = REST; }, [dim, rowKey, disabled, dimsOnTouch]);
  const gesture = useMemo(() => {
    const releaseFinger = () => {
      'worklet';
      if (dim.value === FINGER_DOWN) dim.value = REST;
    };
    return Gesture.Manual()
      .enabled(dimsOnTouch)
      .shouldCancelWhenOutside(true)
      .onTouchesDown(touches => {
        'worklet';
        dim.value = touches.numberOfTouches === 1 ? FINGER_DOWN : REST;
      })
      .onTouchesUp((_touches, manager) => {
        'worklet';
        if (dim.value === FINGER_DOWN) {
          dim.value = AWAITING_PRESS;
          dim.value = withDelay(PENDING_OPEN_FALLBACK_MS, withTiming(REST, { duration: 0 }), ReduceMotion.Never);
        }
        manager.fail();
      })
      .onTouchesCancelled(releaseFinger)
      .onFinalize(releaseFinger);
  }, [dim, dimsOnTouch]);
  const dimStyle = useAnimatedStyle(() => ({ opacity: dim.value === REST ? restOpacity : mobileInteractionStyles.pressed.opacity }));
  return <GestureDetector gesture={gesture}>
    <AnimatedPressable {...props} disabled={disabled} style={[style, dimStyle]}
      onPressIn={event => { if (!dimsOnTouch) dim.value = FINGER_DOWN; onPressIn?.(event); }}
      onPressOut={event => {
        if (!dimsOnTouch) dim.value = REST;
        else dim.modify(state => {
          'worklet';
          return state === AWAITING_PRESS ? REST : state;
        });
        onPressOut?.(event);
      }} />
  </GestureDetector>;
}

export function TouchShield(props: ViewProps) {
  const gesture = useMemo(() => Gesture.Manual().onTouchesDown((_touches, manager) => {
    'worklet';
    manager.fail();
  }), []);
  return <GestureDetector gesture={gesture}><View {...props} /></GestureDetector>;
}

export function DimmingReadingRow({ rowStyle, style, ...props }: DimmingProps & { rowStyle: StyleProp<ViewStyle> }) {
  const surface = useWallpaperReadingSurface(useWallpaper());
  return <DimmingPressable {...props} style={[rowStyle, surface, style]} />;
}

export function HomeReadingRow({ rowStyle, style, ...props }: ComponentPropsWithRef<typeof Pressable> & {
  rowStyle: StyleProp<ViewStyle>;
}) {
  const surface = useWallpaperReadingSurface(useWallpaper());
  return <Pressable {...props} style={state => [
    rowStyle, surface, typeof style === 'function' ? style(state) : style,
  ]} />;
}
