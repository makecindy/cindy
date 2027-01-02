import { GlassView } from 'expo-glass-effect';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { avoidReservedRegions, controlRegion, windowDivision, type WindowGeometry } from '@/platform/windowGeometry';
import type { ReactNode } from 'react';
import { Animated, Modal, Platform, Pressable, ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { BlurBackdrop } from '@/session/BlurBackdrop';
import { useLiquidGlassAvailable } from '@/session/useLiquidGlassAvailable';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { radius, spacing } from '@/theme/tokens';

const MENU_WIDTH = 280;
const MIN_MENU_HEIGHT = 100;

function homeMenuRegion(geometry: WindowGeometry) {
  const preferred = controlRegion(geometry);
  if (Platform.OS !== 'android' || preferred.width >= MENU_WIDTH + 2 * spacing.lg) return preferred;
  const split = windowDivision(geometry);
  if (split?.axis !== 'vertical') return preferred;
  const alternative = avoidReservedRegions(split.first, geometry.regions.filter(r => r.kind === 'occlusion'));
  return alternative.width > preferred.width && alternative.height >= Math.min(MIN_MENU_HEIGHT, preferred.height)
    ? alternative : preferred;
}

export function HomeGlassMenuPanel({
  children,
  style,
  testID,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  testID: string;
}) {
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const liquidGlass = useLiquidGlassAvailable();

  return (
    <Pressable
      accessible={false}
      onPress={() => undefined}
      style={[styles.shell, liquidGlass ? styles.shellGlass : styles.shellSolid, style, { maxWidth: '100%' }]}
      testID={testID}
    >
      {liquidGlass ? (
        <GlassView
          colorScheme={mode}
          glassEffectStyle="regular"
          isInteractive
          style={styles.glass}
        >
          <View style={styles.body}>{children}</View>
        </GlassView>
      ) : (
        <>
          <BlurBackdrop intensity={40} overlayColor={colors.sheetSurface} />
          <View style={styles.body}>{children}</View>
        </>
      )}
    </Pressable>
  );
}

export function HomeMenuScrim({
  backdropTestID,
  children,
  onClose,
  onShow,
  progress,
  topOffset,
  visible,
}: {
  backdropTestID: string;
  children: ReactNode;
  onClose(): void;
  onShow(): void;
  progress: Animated.Value;
  topOffset: number;
  visible: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const geometry = useAdaptiveWindow();
  const region = homeMenuRegion(geometry);
  return (
    <Modal supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]} animationType="none" onShow={onShow} transparent visible={visible} onRequestClose={onClose}>
      <View style={styles.layer}>
        <Animated.View pointerEvents="none" style={[styles.dim, { opacity: progress }]} />
        <Pressable
          accessible={false}
          onAccessibilityEscape={onClose}
          onPress={onClose}
          style={[styles.hit, { paddingTop: Math.max(region.y, Math.min(topOffset, region.y + region.height - MIN_MENU_HEIGHT)),
            paddingLeft: region.x + spacing.lg, paddingRight: geometry.width - region.x - region.width + spacing.lg,
            paddingBottom: geometry.height - region.y - region.height }]}
          testID={backdropTestID}
        >
          <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>{children}</ScrollView>
        </Pressable>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    shell: {
      overflow: 'hidden',
      width: MENU_WIDTH,
    },
    shellGlass: {
      borderRadius: radius.container,
    },
    shellSolid: {
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
    },
    glass: {
      maxWidth: '100%',
      borderRadius: radius.container,
      overflow: 'hidden',
      width: MENU_WIDTH,
    },
    body: {
      padding: spacing.sm,
      zIndex: 1,
    },
    layer: {
      flex: 1,
    },
    dim: {
      backgroundColor: colors.overlay,
      bottom: 0,
      left: 0,
      position: 'absolute',
      right: 0,
      top: 0,
    },
    hit: {
      flex: 1,
      paddingHorizontal: spacing.lg,
    },
  });
