import { useEffect, useRef, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Reanimated, { cubicBezier, Easing, withTiming } from 'react-native-reanimated';
import { ChevronRight } from 'lucide-react-native';
import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { iconStroke, listDisclosureMotion, motionDuration, motionEasing } from '@/theme/tokens';

const DISCLOSURE_EASING = cubicBezier(1 / 3, 2 / 3, 2 / 3, 1);

export function DisclosureChevron({
  open,
  color,
  size,
  strokeWidth = iconStroke.regular,
}: {
  open: boolean;
  color: string;
  size: number;
  strokeWidth?: number;
}) {
  const animate = getCachedReduceMotionEnabled() === false;
  return (
    <Reanimated.View
      style={{
        transform: [{ rotate: open ? '90deg' : '0deg' }],
        transitionProperty: 'transform',
        transitionDuration: animate ? listDisclosureMotion.duration : 0,
        transitionTimingFunction: DISCLOSURE_EASING,
      }}
    >
      <ChevronRight color={color} size={size} strokeWidth={strokeWidth} />
    </Reanimated.View>
  );
}

const STATUS_ENTER_DURATION = motionDuration.base;
const statusEnterEasing = Easing.bezier(...motionEasing.out);
const STATUS_ENTER_SCALE = 0.6;

function statusEnter() {
  'worklet';
  const config = { duration: STATUS_ENTER_DURATION, easing: statusEnterEasing };
  return {
    initialValues: { opacity: 0, transform: [{ scale: STATUS_ENTER_SCALE }] },
    animations: {
      opacity: withTiming(1, config),
      transform: [{ scale: withTiming(1, config) }],
    },
  };
}

export function StatusSwap({
  statusKey,
  children,
  style,
}: {
  statusKey: string | null;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
  }, []);
  if (statusKey === null) return null;
  const animate = mounted.current && getCachedReduceMotionEnabled() === false;
  return (
    <Reanimated.View key={statusKey} entering={animate ? statusEnter : undefined} style={style}>
      {children}
    </Reanimated.View>
  );
}
