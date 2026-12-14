import { useIsFocused } from 'expo-router';
import { memo, useCallback, useEffect, useState } from 'react';
import { Animated, Easing, Platform, StyleSheet, View, type LayoutChangeEvent, type ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme } from '@/theme';
import { supportsChatSnow, useChatSnowEnabled } from '@/theme/chatSnowPreference';

const AREA_PER_FLAKE = 9500;
const MIN_FLAKES = 14;
const MAX_FLAKES = 48;
const MIN_FALL_SPEED = 42;
const MAX_FALL_SPEED = 82;
const FALL_SPEED_SPREAD = 11;
const MIN_LAYOUT_DELTA = 2;
const GOLDEN_RATIO_CONJUGATE = 0.61803398875;
const SNOWCAP_HEIGHT = 12;
const SNOWCAP_OVERLAP = 3;
const SNOWCAP_HORIZONTAL_INSET = 12;
const SNOWCAP_RIM_STROKE = 0.7;
const SNOWCAP_PATH = 'M1 9 C4 8 6 5 12 5 C17 5 18 2 24 2 C30 2 34 6 39 6 C43 6 45 8 48 9 C39 10 31 8 22 9 C15 10 7 10 1 9 Z M62 9 C66 8 69 6 74 6 C79 6 81 4 86 4 C91 4 93 8 99 9 C94 10 90 9 85 9 C79 10 68 10 62 9 Z';

export function computeSnowfallFlakeCount(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  return Math.max(MIN_FLAKES, Math.min(MAX_FLAKES, Math.round((width * height) / AREA_PER_FLAKE)));
}

export function computeSnowflakeDuration(index: number, height: number, size: number): number {
  const travel = Math.max(1, height + size * 2);
  const depth = (index % 5) / 4;
  const speed = MIN_FALL_SPEED + depth * (MAX_FALL_SPEED - MIN_FALL_SPEED) + (index * 17) % FALL_SPEED_SPREAD;
  return Math.round((travel / speed) * 1000);
}

export function ChatSnowfall() {
  if (!supportsChatSnow(Platform.OS)) return null;
  return <FocusedSnowfall />;
}

function FocusedSnowfall() {
  const enabled = useChatSnowEnabled();
  const focused = useIsFocused();
  return enabled && focused ? <SnowfallField /> : null;
}

function SnowfallField() {
  const { colors, mode } = useTheme();
  const [fieldSize, setFieldSize] = useState({ width: 0, height: 0 });
  const animating = useLoopingAnimation(fieldSize.width > 0 && fieldSize.height > 0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setFieldSize(prev => {
      if (
        prev.width > 0
        && prev.height > 0
        && Math.abs(nextWidth - prev.width) < MIN_LAYOUT_DELTA
        && Math.abs(nextHeight - prev.height) < MIN_LAYOUT_DELTA
      ) {
        return prev;
      }
      return { width: nextWidth, height: nextHeight };
    });
  }, []);

  const dark = mode === 'dark';
  const flakeCount = computeSnowfallFlakeCount(fieldSize.width, fieldSize.height);
  const flakeColor = dark ? colors.textPrimary : colors.inputCaret;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={handleLayout}
      pointerEvents="none"
      style={styles.snowfallLayer}
      testID="chatSnowfall"
    >
      {animating && Array.from({ length: flakeCount }, (_, index) => (
        <Snowflake
          key={index}
          index={index}
          count={flakeCount}
          height={fieldSize.height}
          color={flakeColor}
          dark={dark}
        />
      ))}
    </View>
  );
}

export function ChatSnowcap({ inset = 0 }: { inset?: number }) {
  if (!supportsChatSnow(Platform.OS)) return null;
  return <FocusedSnowcap inset={inset} />;
}

function FocusedSnowcap({ inset }: { inset: number }) {
  const enabled = useChatSnowEnabled();
  const focused = useIsFocused();
  return enabled && focused ? <SnowcapDecoration inset={inset} /> : null;
}

function SnowcapDecoration({ inset }: { inset: number }) {
  const { colors, mode } = useTheme();
  const dark = mode === 'dark';
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[styles.snowcapLayer, { left: SNOWCAP_HORIZONTAL_INSET + inset }]}
      testID="chatSnowcap"
    >
      <Svg width="100%" height={SNOWCAP_HEIGHT} viewBox="0 0 100 12" preserveAspectRatio="none" style={styles.snowcap}>
        <Path
          d={SNOWCAP_PATH}
          fill={dark ? colors.textPrimary : colors.surfaceElevated}
          fillOpacity={dark ? 0.48 : 1}
        />
        <Path
          d={SNOWCAP_PATH}
          fill="none"
          stroke={dark ? colors.textPrimary : colors.inputCaret}
          strokeOpacity={dark ? 0.24 : 0.28}
          strokeWidth={SNOWCAP_RIM_STROKE}
          vectorEffect="non-scaling-stroke"
        />
      </Svg>
    </View>
  );
}

const Snowflake = memo(function Snowflake({ index, count, height, color, dark }: {
  index: number;
  count: number;
  height: number;
  color: string;
  dark: boolean;
}) {
  const [progress] = useState(() => new Animated.Value(0));
  const depth = (index % 5) / 4;
  const phase = (index * GOLDEN_RATIO_CONJUGATE) % 1;
  const drift = (index % 2 === 0 ? 1 : -1) * (10 + depth * 12 + (index % 3) * 3);
  const size = 2.5 + depth * 3;
  const opacity = (dark ? 0.28 : 0.24) + depth * (dark ? 0.28 : 0.22);
  const duration = computeSnowflakeDuration(index, height, size);

  useEffect(() => {
    progress.setValue(0);
    const animation = Animated.loop(Animated.timing(progress, {
      toValue: 1,
      duration,
      easing: Easing.linear,
      useNativeDriver: true,
      isInteraction: false,
    }));
    animation.start();
    return () => animation.stop();
  }, [duration, progress]);

  const y = Animated.modulo(Animated.add(progress, phase), 1);
  const leftPercent = Math.max(2, Math.min(98, ((index + 0.5) / count) * 100 + (((index * 13) % 7) - 3) * 0.6));
  const left: ViewStyle['left'] = `${leftPercent}%`;
  return <Animated.View style={[styles.flake, {
    left,
    width: size,
    height: size,
    borderRadius: size / 2,
    backgroundColor: color,
    opacity: y.interpolate({ inputRange: [0, 0.06, 0.92, 1], outputRange: [0, opacity, opacity, 0] }),
    transform: [
      { translateY: y.interpolate({ inputRange: [0, 1], outputRange: [-size, height + size] }) },
      { translateX: y.interpolate({ inputRange: [0, 0.25, 0.5, 0.75, 1], outputRange: [0, drift, 0, -drift * 0.7, drift * 0.5] }) },
    ],
  }]} />;
});

const styles = StyleSheet.create({
  snowfallLayer: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, overflow: 'hidden' },
  snowcapLayer: {
    position: 'absolute',
    top: -SNOWCAP_HEIGHT + SNOWCAP_OVERLAP,
    right: SNOWCAP_HORIZONTAL_INSET,
    height: SNOWCAP_HEIGHT,
  },
  flake: { position: 'absolute', top: 0 },
  snowcap: { position: 'absolute', bottom: 0 },
});
