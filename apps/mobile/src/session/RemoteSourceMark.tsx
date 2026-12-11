import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';

import { useTheme } from '@/theme';

const BRAND_UNITS = 12.5;
const SIGNAL_BAND_UNITS = 16 - BRAND_UNITS;
const SIGNAL_MARK_SIZE = 13;

export function RemoteSourceMark({
  size,
  inset,
  color,
  children,
}: {
  size: number;
  inset: { x: number; y: number };
  color?: string;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const stroke = color ?? colors.textSecondary;
  const unit = SIGNAL_MARK_SIZE / BRAND_UNITS;
  const band = SIGNAL_BAND_UNITS * unit;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ height: size, width: size }}
    >
      {children}
      <Svg
        height={unit * 16}
        style={[styles.signal, { right: inset.x - band, top: inset.y - band }]}
        viewBox="0 0 16 16"
        width={unit * 16}
      >
        <Path
          d="M12 1.4A2.6 2.6 0 0 1 14.6 4"
          fill="none"
          stroke={stroke}
          strokeLinecap="round"
          strokeWidth={1.4}
        />
        <Circle cx={12.6} cy={3.4} fill={stroke} r={0.95} />
      </Svg>
    </View>
  );
}

const ROUTED_BADGE_SIZE = 9;
const ROUTED_BADGE_UNIT = 24 / ROUTED_BADGE_SIZE;
const ROUTED_BADGE_STROKE = 0.6 * ROUTED_BADGE_UNIT;
const ROUTED_BADGE_PATH =
  'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962'
  + 'L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0'
  + 'L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964'
  + 'L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z';

export function RoutedCornerMark({
  children,
  color,
  inset = { x: 0, y: 0 },
  size = 18,
}: {
  children: ReactNode;
  color: string;
  inset?: { x: number; y: number };
  size?: number;
}) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{ height: size, width: size }}
    >
      {children}
      <View
        style={{
          position: 'absolute',
          right: Math.max(-4, inset.x - 5),
          top: Math.max(-4, inset.y - 5),
        }}
      >
        <Svg height={ROUTED_BADGE_SIZE} viewBox="0 0 24 24" width={ROUTED_BADGE_SIZE}>
          <Path
            d={ROUTED_BADGE_PATH}
            fill="none"
            stroke={color}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={ROUTED_BADGE_STROKE}
          />
        </Svg>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  signal: {
    position: 'absolute',
  },
});
