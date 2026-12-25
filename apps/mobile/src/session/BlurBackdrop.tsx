import type { ReactNode } from 'react';
import { BlurView } from 'expo-blur';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';

export const FLOATING_CHROME_BLUR_INTENSITY = 55;

export interface BlurBackdropProps {
  intensity?: number;
  overlayColor?: string;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

export function BlurBackdrop({ intensity = 50, overlayColor, children, style }: BlurBackdropProps) {
  const { mode, colors } = useTheme();
  const isScrim = overlayColor === undefined;
  const tint: 'light' | 'dark' = isScrim ? 'dark' : mode === 'dark' ? 'dark' : 'light';
  const backgroundColor = overlayColor ?? colors.overlay;
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, style]}>
      <BlurView intensity={intensity} tint={tint} style={StyleSheet.absoluteFill} />
      <View style={[StyleSheet.absoluteFill, { backgroundColor }]} />
      {children}
    </View>
  );
}
