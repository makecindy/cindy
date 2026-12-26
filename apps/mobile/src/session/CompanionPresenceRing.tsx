import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet } from 'react-native';
import { LoopMotion } from '@/components/LoopMotion';
import { RUNNING_BREATH_CYCLE_MS, RUNNING_BREATH_TRACKS } from '@/components/loopMotionTracks';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { motionDuration, radius, useTheme } from '@/theme';

const REDUCED_OPACITY = 0.8;

export function CompanionPresenceRing({ active, gap = 2, width = 2 }: { active: boolean; gap?: number; width?: number }) {
  const { colors } = useTheme();
  const animate = useLoopingAnimation();
  const presence = useRef(new Animated.Value(active ? 1 : 0)).current;
  const [mounted, setMounted] = useState(active);
  const mountedRef = useRef(active); mountedRef.current = mounted;

  useEffect(() => {
    presence.stopAnimation();
    if (active) {
      presence.setValue(1);
      setMounted(true);
      return;
    }
    if (!mountedRef.current) return;
    if (!animate) { setMounted(false); return; }
    const fade = Animated.timing(presence, { toValue: 0, duration: motionDuration.fast, easing: Easing.in(Easing.ease), useNativeDriver: true });
    fade.start(({ finished }) => { if (finished) setMounted(false); });
    return () => fade.stop();
  }, [active, presence, animate]);

  if (!mounted) return null;
  const inset = -(gap + width);
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    testID="companion.presenceRing" style={[styles.frame, { top: inset, right: inset, bottom: inset, left: inset, opacity: presence }]}>
    <LoopMotion duration={RUNNING_BREATH_CYCLE_MS} playing={animate} restStyle={styles.steady} tracks={RUNNING_BREATH_TRACKS}
      style={[styles.ring, { borderWidth: width, borderColor: colors.statusAccent }]} />
  </Animated.View>;
}

const styles = StyleSheet.create({
  frame: { position: 'absolute' },
  ring: { flex: 1, borderRadius: radius.pill },
  steady: { opacity: REDUCED_OPACITY },
});
