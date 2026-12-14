import { useIsFocused } from 'expo-router';
import { memo, useEffect, useState } from 'react';
import { AccessibilityInfo, Animated, AppState, Easing, Platform, StyleSheet, View, type ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTheme } from '@/theme';
import { useChatSnowEnabled } from '@/theme/chatSnowPreference';

const FALL_HEIGHT = 144;
const SNOWCAP = 'M1 9 C4 8 6 5 12 5 C17 5 18 2 24 2 C30 2 34 6 39 6 C43 6 45 8 48 9 C39 10 31 8 22 9 C15 10 7 10 1 9 Z M62 9 C66 8 69 6 74 6 C79 6 81 4 86 4 C91 4 93 8 99 9 C94 10 90 9 85 9 C79 10 68 10 62 9 Z';

export function ChatSnow({ inset = 0 }: { inset?: number }) {
  const enabled = useChatSnowEnabled();
  const focused = useIsFocused();
  return Platform.OS === 'ios' && enabled && focused ? <SnowDecoration inset={inset} /> : null;
}

function SnowDecoration({ inset }: { inset: number }) {
  const { colors, mode } = useTheme();
  const [width, setWidth] = useState(0);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [reduceMotion, setReduceMotion] = useState(true);

  useEffect(() => {
    let live = true;
    let preferenceChanged = false;
    const appState = AppState.addEventListener('change', state => setForeground(state === 'active'));
    const motion = AccessibilityInfo.addEventListener('reduceMotionChanged', reduced => {
      preferenceChanged = true;
      setReduceMotion(reduced);
    });
    setForeground(AppState.currentState === 'active');
    void AccessibilityInfo.isReduceMotionEnabled().then(reduced => {
      if (live && !preferenceChanged) setReduceMotion(reduced);
    }).catch(() => undefined);
    return () => {
      live = false;
      appState.remove();
      motion.remove();
    };
  }, []);

  const dark = mode === 'dark';
  const flakeCount = Math.min(22, Math.round(width / 35));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={event => setWidth(event.nativeEvent.layout.width)}
      pointerEvents="none"
      style={[styles.layer, { left: 12 + inset }]}
      testID="chatSnow"
    >
      {foreground && !reduceMotion && Array.from({ length: flakeCount }, (_, index) => (
        <Snowflake key={index} index={index} count={flakeCount} color={dark ? colors.textPrimary : colors.inputCaret} dark={dark} />
      ))}
      <Svg width="100%" height={12} viewBox="0 0 100 12" preserveAspectRatio="none" style={styles.snowcap}>
        <Path d={SNOWCAP} fill={dark ? colors.textPrimary : colors.surfaceElevated} />
        <Path d={SNOWCAP} fill="none" stroke={dark ? colors.textTertiary : colors.inputCaret} strokeOpacity={0.28} strokeWidth={0.7} vectorEffect="non-scaling-stroke" />
      </Svg>
    </View>
  );
}

const Snowflake = memo(function Snowflake({ index, count, color, dark }: {
  index: number;
  count: number;
  color: string;
  dark: boolean;
}) {
  const [progress] = useState(() => new Animated.Value(0));
  const phase = ((index * 7) % 19) / 19;
  const drift = (index % 2 === 0 ? 1 : -1) * (8 + index % 5 * 3);
  const size = 2 + (index * 7) % 4;
  const opacity = (dark ? 0.32 : 0.24) + index % 4 * 0.05;

  useEffect(() => {
    const duration = 4500 + index * 937 % 4200;
    const animation = Animated.loop(Animated.timing(progress, {
      toValue: 1,
      duration,
      easing: Easing.linear,
      useNativeDriver: true,
      isInteraction: false,
    }));
    animation.start();
    return () => animation.stop();
  }, [index, progress]);

  const y = Animated.modulo(Animated.add(progress, phase), 1);
  const left: ViewStyle['left'] = `${((index + 0.25 + index % 3 * 0.2) / count) * 100}%`;
  return <Animated.View style={[styles.flake, {
    left,
    width: size,
    height: size,
    borderRadius: size / 2,
    backgroundColor: color,
    opacity: y.interpolate({ inputRange: [0, 0.18, 0.78, 1], outputRange: [0, opacity, opacity, 0] }),
    transform: [
      { translateY: y.interpolate({ inputRange: [0, 1], outputRange: [0, FALL_HEIGHT] }) },
      { translateX: y.interpolate({ inputRange: [0, 0.35, 0.7, 1], outputRange: [0, drift, drift / 2, drift * 1.4] }) },
    ],
  }]} />;
});

const styles = StyleSheet.create({
  layer: { position: 'absolute', top: -FALL_HEIGHT + 3, right: 12, height: FALL_HEIGHT, overflow: 'hidden' },
  flake: { position: 'absolute', top: 0 },
  snowcap: { position: 'absolute', bottom: 0 },
});
