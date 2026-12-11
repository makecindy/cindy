import { useEffect, useRef } from 'react';
import { Animated, Easing } from 'react-native';
import { LoaderCircle } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { iconSize, iconStroke, motionDuration, useTheme } from '@/theme';

export function SessionRightSpinner({ testID }: { testID?: string }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const spin = useRef(new Animated.Value(0)).current;
  const animate = useLoopingAnimation();
  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(
      Animated.timing(spin, {
        duration: motionDuration.spinnerCycle,
        easing: Easing.linear,
        toValue: 1,
        useNativeDriver: true,
        isInteraction: false,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      spin.setValue(0);
    };
  }, [animate, spin]);
  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  return (
    <Animated.View accessibilityLabel={t('devices.list.a11y.running')} style={{ transform: [{ rotate }] }} testID={testID}>
      <LoaderCircle color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
    </Animated.View>
  );
}
