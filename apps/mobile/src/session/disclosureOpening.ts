import { Easing, type Animated } from 'react-native';
import { listDisclosureMotion } from '@/theme/tokens';

const LONGEST_STEP_MS = 1000 / 60;

export function animateDisclosureOpening(height: Animated.Value, toValue: number, onOpened: () => void): () => void {
  const easing = Easing.inOut(Easing.ease);
  let from = toValue;
  height.stopAnimation(value => { from = value; });
  let progressed = 0;
  let drawnAt = Date.now();
  let frame = requestAnimationFrame(function step() {
    const now = Date.now();
    progressed += Math.min(LONGEST_STEP_MS, Math.max(0, now - drawnAt));
    drawnAt = now;
    const progress = Math.min(1, progressed / listDisclosureMotion.duration);
    height.setValue(from + easing(progress) * (toValue - from));
    if (progress < 1) frame = requestAnimationFrame(step);
    else onOpened();
  });
  return () => cancelAnimationFrame(frame);
}
