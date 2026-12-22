import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration } from '@/theme/tokens';

export function useHomeMenuFadeTiming(): { inMs: number; outMs: number } {
  const reduceMotion = useReduceMotionEnabled();
  return reduceMotion === false
    ? { inMs: motionDuration.fast, outMs: motionDuration.instant }
    : { inMs: 0, outMs: 0 };
}
