import type { ScrollViewInstance, ViewProps } from 'react-native';
import { useContext, useEffect, useMemo, useState } from 'react';
import { NativeSheetContext } from './NativeSheetContext';
import { FloatingSheetContext, usePaneViewport } from '@/platform/AdaptiveWindowContext';
import type { ReactNode, RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft } from 'lucide-react-native';
import { Pressable, ScrollView, View, type ScrollViewProps, type StyleProp, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';
import { GestureDetector } from '@/platform/gestureHandler';
import { Text } from '@/components/AppText';
import { BlurBackdrop } from '@/session/BlurBackdrop';
import type { ContextSheetSnap, ContextSheetSnapHeights } from '@/session/contextSheetModel';
import { useContextSheetDrag } from '@/session/useContextSheetDrag';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export interface SheetSurfaceProps extends Pick<ViewProps, 'importantForAccessibility'> {
  title: string;
  onClose: () => void;
  onBack?: () => void;
  backAccessibilityLabel?: string;
  headerTrailing?: ReactNode;
  headerLeading?: ReactNode;
  balanceTitleForTrailingAction?: boolean;
  pinnedTop?: ReactNode;
  children: ReactNode;
  renderScrollContent?: (props: Pick<ScrollViewProps, 'style' | 'contentContainerStyle' | 'keyboardShouldPersistTaps' | 'testID'>) => ReactNode;
  footer?: ReactNode;
  scrollRef?: RefObject<ScrollViewInstance | null>;
  heights: ContextSheetSnapHeights;
  snap: ContextSheetSnap;
  onSnapChange: (snap: ContextSheetSnap) => void;
  bottomInset: number;
  variant?: SheetSurfaceVariant;
  testID?: string;
}

export type SheetSurfaceVariant = 'default' | 'tasksheet';

export function SheetSurface({
  importantForAccessibility,
  title,
  onClose,
  onBack,
  backAccessibilityLabel,
  headerTrailing,
  headerLeading,
  balanceTitleForTrailingAction,
  pinnedTop,
  children,
  renderScrollContent,
  footer,
  scrollRef,
  heights,
  snap,
  onSnapChange,
  bottomInset,
  variant = 'default',
  testID,
}: SheetSurfaceProps) {
  const styles = useThemedStyles(makeSheetSurfaceStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [trailingWidth, setTrailingWidth] = useState(0);
  const balanceTitle = balanceTitleForTrailingAction && !headerLeading && !!headerTrailing;
  const viewport = usePaneViewport();
  const floating = useContext(FloatingSheetContext);
  const nativeSheet = useContext(NativeSheetContext);
  useEffect(() => { if (snap === 'full') nativeSheet?.expand(); }, [snap, nativeSheet]);
  const boundedHeights = useMemo(() => ({ half: Math.min(heights.half, viewport.height), full: Math.min(heights.full, viewport.height) }), [heights, viewport.height]);
  const drag = useContextSheetDrag({
    heights: boundedHeights,
    onDismiss: onClose,
    onSnapChange,
    snap,
  });

  return (
    <Animated.View
      importantForAccessibility={importantForAccessibility}
      style={[
        styles.sheet,
        variant === 'tasksheet' && styles.sheetTasksheet,
        { paddingBottom: nativeSheet || floating ? spacing.md : bottomInset },
        floating && { borderRadius: radius.container },
        nativeSheet ? { height: Math.min(boundedHeights[snap], nativeSheet.height) } : drag.animatedStyle,
        { maxHeight: "100%" },
      ]}
      testID={testID}
    >
      {!nativeSheet && <BlurBackdrop
        intensity={32}
        overlayColor={variant === 'tasksheet' ? colors.sheetSurface : colors.surfaceGlassPanel}
      />}
      <GestureDetector gesture={drag.gesture.enabled(!nativeSheet)}>
      <View collapsable={false} style={styles.dragZone} {...(nativeSheet ? {} : drag.panHandlers)}>
        {!nativeSheet && <SheetGrabber variant={variant} />}
        <View style={styles.header}>
          {headerLeading ?? (onBack ? (
            <Pressable
              accessibilityLabel={backAccessibilityLabel ?? t('shared.back')}
              accessibilityRole="button"
              hitSlop={8}
              onPress={onBack}
              style={styles.headerButton}
              testID={testID ? `${testID}.back` : undefined}
            >
              <ChevronLeft color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : (
            <View style={styles.headerSpacer} />
          ))}
          {balanceTitle && <View pointerEvents="none" style={{
            flexShrink: 1,
            width: Math.max(0, trailingWidth - HEADER_SIDE_WIDTH),
          }} />}
          <View pointerEvents="none" style={balanceTitle ? styles.headerTitleInFlow : styles.headerTitleOverlay}>
            <Text numberOfLines={1} style={styles.headerTitle}>{title}</Text>
          </View>
          {balanceTitle ? <View onLayout={event => setTrailingWidth(event.nativeEvent.layout.width)}>
            {headerTrailing}
          </View> : headerTrailing ?? <View style={styles.headerSpacer} />}
        </View>
      </View>
      </GestureDetector>
      {pinnedTop ? <View style={styles.pinnedTop}>{pinnedTop}</View> : null}
      {renderScrollContent ? renderScrollContent({
        contentContainerStyle: styles.contentScrollContent,
        keyboardShouldPersistTaps: 'handled',
        style: styles.contentScroll,
        testID: testID ? `${testID}.scroll` : undefined,
      }) : <ScrollView
        contentContainerStyle={styles.contentScrollContent}
        keyboardShouldPersistTaps="handled"
        ref={scrollRef}
        style={styles.contentScroll}
        testID={testID ? `${testID}.scroll` : undefined}
      >
        {children}
      </ScrollView>}
      {footer ? (
        <View style={styles.footer} testID={testID ? `${testID}.footer` : undefined}>
          {footer}
        </View>
      ) : null}
    </Animated.View>
  );
}

export function SheetGrabber({
  style,
  variant = 'default',
}: {
  style?: StyleProp<ViewStyle>;
  variant?: SheetSurfaceVariant;
}) {
  const styles = useThemedStyles(makeSheetSurfaceStyles);
  return (
    <View style={[styles.grabberWrap, style]}>
      <View style={[styles.grabber, variant === 'tasksheet' && styles.grabberTasksheet]} />
    </View>
  );
}

export const SHEET_HORIZONTAL_PADDING = 20;
const HEADER_SIDE_WIDTH = 36;

function makeSheetSurfaceStyles(colors: ThemeColors) {
  return {
    sheet: {
      backgroundColor: 'transparent',
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
      overflow: 'hidden' as const,
    },
    sheetTasksheet: {
      backgroundColor: 'transparent',
    },
    dragZone: {
      paddingHorizontal: SHEET_HORIZONTAL_PADDING,
      paddingTop: spacing.sm,
    },
    grabberWrap: {
      alignItems: 'center' as const,
      paddingBottom: 10,
    },
    grabber: {
      backgroundColor: colors.border,
      borderRadius: radius.pill,
      height: 5,
      width: 36,
    },
    grabberTasksheet: {
      backgroundColor: colors.sheetGrabber,
      width: 30,
    },
    header: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      height: 44,
      justifyContent: 'space-between' as const,
    },
    headerButton: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center' as const,
      width: HEADER_SIDE_WIDTH,
    },
    headerTitleOverlay: {
      alignItems: 'center' as const,
      bottom: 0,
      justifyContent: 'center' as const,
      left: 44,
      position: 'absolute' as const,
      right: 44,
      top: 0,
    },
    headerTitleInFlow: {
      alignItems: 'center' as const,
      flex: 1,
      minWidth: 0,
      overflow: 'hidden' as const,
      paddingHorizontal: spacing.sm,
    },
    headerTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
      textAlign: 'center' as const,
    },
    headerSpacer: {
      height: 36,
      width: HEADER_SIDE_WIDTH,
    },
    pinnedTop: {
      paddingHorizontal: SHEET_HORIZONTAL_PADDING,
    },
    contentScroll: {
      flex: 1,
    },
    contentScrollContent: {
      paddingHorizontal: SHEET_HORIZONTAL_PADDING,
    },
    footer: {
      paddingHorizontal: SHEET_HORIZONTAL_PADDING,
      paddingTop: spacing.md,
    },
  };
}
