import { useEffect, type ReactNode } from 'react';
import type { Insets } from 'react-native';
import Reanimated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration, motionEasing } from '@/theme/tokens';

export function useVoicePillWidthStyle(width: number) {
  const animated = useSharedValue(width);
  useEffect(() => {
    animated.value = getCachedReduceMotionEnabled() === false
      ? withTiming(width, { duration: motionDuration.base, easing: Easing.bezier(...motionEasing.move) })
      : width;
  }, [animated, width]);
  return useAnimatedStyle(() => ({ width: animated.value }));
}

export function VoicePillWidthFrame({ children, hitSlop, width }: { children: ReactNode; hitSlop?: number | Insets; width: number }) {
  const style = useVoicePillWidthStyle(width);
  return <Reanimated.View hitSlop={hitSlop} style={style}>{children}</Reanimated.View>;
}
