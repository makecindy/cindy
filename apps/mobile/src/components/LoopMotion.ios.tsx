import { useMemo } from 'react';
import type { ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { AnimatedLoopClock, AnimatedLoopMotion } from './AnimatedLoopMotion';
import type { LoopClockProps, LoopMotionProps } from './loopMotionProps';
import type { LoopTrack } from './loopMotionTracks';

type NativeProps = ViewProps & {
  animation: { duration: number; delay: number; tracks: readonly LoopTrack[] } | null;
};
const NativeView = requireOptionalNativeModule('CindyLoopMotion')
  ? requireNativeViewManager<NativeProps>('CindyLoopMotion')
  : null;

function NativeLoopMotion({ playing, duration, delay = 0, tracks, restStyle, style, children, ...view }: LoopMotionProps) {
  const animation = useMemo(() => playing ? { duration, delay, tracks } : null, [delay, duration, playing, tracks]);
  const Native = NativeView!;
  return <Native {...view} animation={animation} style={[style, !playing && restStyle]}>{children}</Native>;
}

function NativeLoopClock({ children }: LoopClockProps) {
  return children;
}

export const LoopClock = NativeView ? NativeLoopClock : AnimatedLoopClock;
export const LoopMotion = NativeView ? NativeLoopMotion : AnimatedLoopMotion;
