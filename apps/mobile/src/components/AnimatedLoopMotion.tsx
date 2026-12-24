import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Animated, Easing, type ViewStyle } from 'react-native';
import type { LoopClockProps, LoopMotionProps } from './loopMotionProps';
import type { LoopTrack } from './loopMotionTracks';

function animatedStyle(progress: Animated.Value, tracks: readonly LoopTrack[]) {
  const follow = (property: LoopTrack['property']) => {
    const track = tracks.find(candidate => candidate.property === property);
    return track ? progress.interpolate({ inputRange: [...track.times], outputRange: [...track.values] }) : undefined;
  };
  const turn = tracks.find(track => track.property === 'rotate');
  const opacity = follow('opacity');
  const translateX = follow('translateX');
  const scale = follow('scale');
  const rotate = turn && progress.interpolate({
    inputRange: [...turn.times], outputRange: turn.values.map(value => `${value}deg`),
  });
  const transform = [
    ...(translateX ? [{ translateX }] : []),
    ...(rotate ? [{ rotate }] : []),
    ...(scale ? [{ scale }] : []),
  ];
  return { ...(opacity ? { opacity } : {}), ...(transform.length > 0 ? { transform } : {}) };
}

function restingStyle(tracks: readonly LoopTrack[]): ViewStyle {
  const tracked = (property: LoopTrack['property']) => tracks.some(track => track.property === property);
  const transform = [
    ...(tracked('translateX') ? [{ translateX: 0 }] : []),
    ...(tracked('rotate') ? [{ rotate: '0deg' }] : []),
    ...(tracked('scale') ? [{ scale: 1 }] : []),
  ];
  return { ...(tracked('opacity') ? { opacity: 1 } : {}), ...(transform.length > 0 ? { transform } : {}) };
}

function useLoopProgress(playing: boolean, duration: number, delay: number): Animated.Value {
  const [progress] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!playing) return;
    progress.setValue(0);
    const loop = Animated.loop(Animated.timing(progress, {
      toValue: 1, duration, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }));
    const run = delay > 0 ? Animated.sequence([Animated.delay(delay), loop]) : loop;
    run.start();
    return () => run.stop();
  }, [delay, duration, playing, progress]);
  return progress;
}

const SharedLoopProgress = createContext<Animated.Value | null>(null);

export function AnimatedLoopClock({ playing, duration, children }: LoopClockProps) {
  return <SharedLoopProgress.Provider value={useLoopProgress(playing, duration, 0)}>{children}</SharedLoopProgress.Provider>;
}

export function AnimatedLoopMotion({ playing, duration, delay = 0, tracks, restStyle, style, children, ...view }: LoopMotionProps) {
  const shared = useContext(SharedLoopProgress);
  const own = useLoopProgress(playing && !shared, duration, delay);
  const progress = shared ?? own;
  const motion = useMemo(() => playing ? animatedStyle(progress, tracks) : restingStyle(tracks), [playing, progress, tracks]);
  return <Animated.View {...view} style={[style, motion, !playing && restStyle]}>{children}</Animated.View>;
}
