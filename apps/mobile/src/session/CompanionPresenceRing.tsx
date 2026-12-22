import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet } from 'react-native';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { motionDuration, radius, useTheme } from '@/theme';

const BREATH_MIN = 0.3;
const BREATH_HALF_MS = 750;
const REDUCED_OPACITY = 0.8;

export function CompanionPresenceRing({ active, gap = 2, width = 2 }: { active: boolean; gap?: number; width?: number }) {
  const { colors } = useTheme();
  const animate = useLoopingAnimation();
  const opacity = useRef(new Animated.Value(active ? BREATH_MIN : 0)).current;
  const [mounted, setMounted] = useState(active);
  const mountedRef = useRef(active); mountedRef.current = mounted;

  useEffect(() => {
    opacity.stopAnimation();
    if (!active) {
      if (!mountedRef.current) return;
      if (!animate) { setMounted(false); return; }
      const fade = Animated.timing(opacity, { toValue: 0, duration: motionDuration.fast, easing: Easing.in(Easing.ease), useNativeDriver: true });
      fade.start(({ finished }) => { if (finished) setMounted(false); });
      return () => fade.stop();
    }
    setMounted(true);
    if (!animate) {
      opacity.setValue(REDUCED_OPACITY);
      return;
    }
    opacity.setValue(BREATH_MIN);
    const breathe = (toValue: number) => Animated.timing(opacity, { toValue, duration: BREATH_HALF_MS, easing: Easing.inOut(Easing.ease), useNativeDriver: true });
    const loop = Animated.loop(Animated.sequence([breathe(1), breathe(BREATH_MIN)]));
    loop.start();
    return () => loop.stop();
  }, [active, opacity, animate]);

  if (!mounted) return null;
  const inset = -(gap + width);
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    testID="companion.presenceRing"
    style={[styles.ring, { top: inset, right: inset, bottom: inset, left: inset, borderWidth: width, borderColor: colors.statusAccent, opacity }]} />;
}

const styles = StyleSheet.create({
  ring: { position: 'absolute', borderRadius: radius.pill },
});
