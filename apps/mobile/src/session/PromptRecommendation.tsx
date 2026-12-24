import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ArrowDownRight, ChevronDown, ChevronUp, Sparkles } from 'lucide-react-native';
import { GlassView } from 'expo-glass-effect';
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';
import { useLiquidGlassAvailable } from '@/session/useLiquidGlassAvailable';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, motionDuration, motionEasing, radius, spacing, typeScale } from '@/theme/tokens';

export function PromptRecommendation({
  prompt,
  onAccept,
  onDismiss,
  inline = false,
  relatedNumber,
  previewMaxHeight = 120,
}: {
  inline?: boolean;
  relatedNumber?: string;
  previewMaxHeight?: number;
  prompt: string;
  onAccept(): void;
  onDismiss(): void;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const glass = useLiquidGlassAvailable();
  const reduceMotion = useReduceMotionEnabled();
  const { width } = useWindowDimensions();
  const [expandedPrompt, setExpandedPrompt] = useState<string | null>(null);
  const [textWidth, setTextWidth] = useState(0);
  const [layout, setLayout] = useState<{ text: string; width: number; clipped: boolean } | null>(null);
  const translation = useSharedValue(0);
  const origin = useSharedValue(0);
  const dismissing = useSharedValue(false);
  useEffect(() => () => cancelAnimation(translation), [translation]);
  const gesture = useMemo(() => Gesture.Pan()
    .activeOffsetX([-8, 8])
    .failOffsetY([-8, 8])
    .onStart(() => {
      if (dismissing.value) return;
      cancelAnimation(translation);
      origin.value = translation.value;
    })
    .onUpdate((event) => {
      if (!dismissing.value) translation.value = origin.value + event.translationX;
    })
    .onEnd((event, successful) => {
      if (!successful || dismissing.value) return;
      const distance = translation.value;
      const dismiss = Math.abs(distance) > Math.min(90, width * 0.25)
        || (Math.abs(distance) > 24 && Math.abs(event.velocityX) > 550 && distance * event.velocityX > 0);
      if (dismiss) {
        dismissing.value = true;
        translation.value = withTiming(Math.sign(distance) * width, {
          duration: reduceMotion === false ? motionDuration.fast : 0,
          easing: Easing.bezier(...motionEasing.in),
        }, () => { scheduleOnRN(onDismiss); });
      }
    })
    .onFinalize(() => {
      if (!dismissing.value) translation.value = withTiming(0, {
        duration: reduceMotion === false ? motionDuration.base : 0,
        easing: Easing.bezier(...motionEasing.out),
      });
    }), [dismissing, onDismiss, origin, reduceMotion, translation, width]);
  const animatedStyle = useAnimatedStyle(() => ({ transform: [{ translateX: translation.value }] }));
  const suffix = inline && relatedNumber ? /\s+(?:PR|MR)\s*([#!]\d+)\s*$/i.exec(prompt) : null;
  const preview = suffix && suffix[1] === relatedNumber ? prompt.slice(0, suffix.index) || prompt : prompt;
  const expanded = expandedPrompt === prompt;
  const expandable =
    preview !== prompt ||
    (layout?.text === preview && layout.width === textWidth
      ? layout.clipped
      : /[\r\n]/.test(preview) || preview.length > 40);
  useEffect(() => {
    setExpandedPrompt((current) => (current === prompt ? current : null));
  }, [prompt]);
  const Icon = inline ? ArrowDownRight : Sparkles;
  const DisclosureIcon = expanded ? ChevronUp : ChevronDown;
  const content = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={prompt}
      accessibilityActions={[{ name: 'dismiss', label: t('session.common.dismissRecommendation') }]}
      onAccessibilityAction={({ nativeEvent }) => { if (nativeEvent.actionName === 'dismiss') onDismiss(); }}
      onAccessibilityEscape={onDismiss}
      onPress={() => { if (!dismissing.value) onAccept(); }}
      style={({ pressed }) => [styles.action, inline && styles.inlineAction, pressed && styles.pressed]}
      testID="session.promptRecommendationAction"
    >
      <Icon color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
      <View
        pointerEvents="none"
        onLayout={({ nativeEvent }) => setTextWidth(nativeEvent.layout.width)}
        style={styles.textSlot}
      >
        <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.text, inline && styles.preview]}>
          {preview}
        </Text>
      </View>
    </Pressable>
  );
  const row = (
    <View style={styles.row}>
      {content}
      {textWidth > 0 && (
        <View pointerEvents="none" style={[styles.measure, { width: textWidth }]}>
          <Text
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            numberOfLines={2}
            onTextLayout={({ nativeEvent: { lines } }) => {
              const clipped = lines.length > 1;
              setLayout((current) =>
                current?.text === preview &&
                current.width === textWidth &&
                current.clipped === clipped
                  ? current
                  : { text: preview, width: textWidth, clipped },
              );
            }}
            style={[styles.text, inline && styles.preview]}
          >
            {preview}
          </Text>
        </View>
      )}
      {expandable || expanded ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(
            expanded
              ? 'session.common.collapseRecommendation'
              : 'session.common.expandRecommendation',
          )}
          accessibilityState={{ expanded }}
          onPress={() => {
            if (!dismissing.value) setExpandedPrompt(expanded ? null : prompt);
          }}
          style={({ pressed }) => [styles.disclosure, pressed && styles.pressed]}
          testID="session.promptRecommendationExpand"
        >
          <DisclosureIcon
            color={colors.textSecondary}
            size={iconSize.md}
            strokeWidth={iconStroke.regular}
          />
        </Pressable>
      ) : null}
    </View>
  );
  return (
    <View style={inline ? styles.inline : styles.root} testID="session.promptRecommendation">
      {expanded ? (
        <ScrollView
          testID="session.promptRecommendationPreview"
          style={[styles.fullPreview, { maxHeight: previewMaxHeight }]}
          contentContainerStyle={styles.fullPreviewContent}
          keyboardShouldPersistTaps="always"
          keyboardDismissMode="none"
          nestedScrollEnabled
        >
          <Text selectable style={styles.text}>{prompt}</Text>
        </ScrollView>
      ) : null}
      <GestureDetector gesture={gesture}>
        <Animated.View style={animatedStyle}>
          {inline ? row : glass ? (
            <GlassView colorScheme={mode} glassEffectStyle="regular" isInteractive={false} style={styles.glass}>
              {row}
            </GlassView>
          ) : <View style={styles.fallback}>{row}</View>}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  inline: { flex: 1, minWidth: 0 },
  row: { flexDirection: 'row', alignItems: 'center' },
  textSlot: { flex: 1, minWidth: 0 },
  measure: { position: 'absolute', start: 0, top: 0, opacity: 0 },
  disclosure: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  fullPreview: {
    flexGrow: 0,
    marginBottom: spacing.xs,
    borderRadius: radius.container,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.borderTranslucent,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fullPreviewContent: { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  inlineAction: { paddingStart: spacing.sm, paddingEnd: 0, paddingVertical: 0, gap: spacing.xs },
  preview: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  root: { marginHorizontal: spacing.sm, marginBottom: spacing.sm },
  glass: { borderRadius: radius.pill, overflow: 'hidden' },
  fallback: {
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.borderTranslucent,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  action: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  pressed: { opacity: 0.72 },
  text: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
});
