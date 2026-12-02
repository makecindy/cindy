import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, Pressable, StyleSheet, View } from 'react-native';
import { Check, ChevronDown, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { fontWeight, radius, iconSize, iconStroke, lineHeight, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useFoldableExpandedState } from './expandedBlockMemory';
import type { ToolRowStatus } from './messagePresentation';

const stylesStatic = StyleSheet.create({
  compactActivityIndicator: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  workActivityIconSlot: {
    alignItems: 'center',
    height: lineHeight.bodySmall,
    justifyContent: 'center',
    width: iconSize.md,
  },
});

export const toolActivityStyles = (colors: ThemeColors) => ({
  toolRowDetailText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  toolResult: {
    backgroundColor: colors.chatCodeSurface,
    borderColor: colors.chatCodeBorder,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    padding: spacing.sm,
  },
  toolRow: {
    gap: spacing.xs,
  },
  toolRowHeader: {
    alignItems: 'center' as const,
    flexDirection: 'row' as const,
    gap: 6,
    minHeight: 28,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  toolRowDetails: {
    gap: spacing.xs,
    marginBottom: spacing.xs,
    marginHorizontal: spacing.sm,
  },
  toolName: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.bodySmall,
  },
  toolNameFlex: { flex: 1, minWidth: 0 },
  toolInputActionText: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
});

/** 桌面同款紧凑 spinner：LoaderCircle 弧形图标、1 秒一圈。
 * 固定外框避免运行态/完成态切换时发生布局位移。 */
export function CompactActivityIndicator({ color, size }: { color: string; size: number;
}) {
  const [reduceMotionEnabled, setReduceMotionEnabled] = useState<boolean | null>(null);
  const rotation = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (active) setReduceMotionEnabled(enabled);
      })
      .catch(() => {
        if (active) setReduceMotionEnabled(false);
      });
    const subscription = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      setReduceMotionEnabled,
    );
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
  useEffect(() => {
    if (reduceMotionEnabled !== false) {
      rotation.stopAnimation();
      rotation.setValue(0);
      return;
    }
    const loop = Animated.loop(Animated.timing(rotation, {
      duration: 1000,
      easing: Easing.linear,
      isInteraction: false,
      toValue: 1,
      useNativeDriver: true,
    }));
    loop.start();
    return () => {
      loop.stop();
      rotation.setValue(0);
    };
  }, [reduceMotionEnabled, rotation]);
  const rotate = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  });
  return (
    <View style={[stylesStatic.compactActivityIndicator, { height: size, width: size }]}>
      <Animated.View style={reduceMotionEnabled === false ? { transform: [{ rotate }] } : undefined}>
        <LoaderCircle color={color} size={size} strokeWidth={iconStroke.regular} />
      </Animated.View>
    </View>
  );
}

/** 工具动作图标优先表达运行态；结束后再区分失败与成功。 */
export function ToolRowStatusIcon({
  hasError,
  status,
}: {
  hasError: boolean;
  status: ToolRowStatus;
}) {
  const { colors } = useTheme();
  return (
    <View style={stylesStatic.workActivityIconSlot}>
      {status === 'running'
        ? (
        <CompactActivityIndicator color={colors.textTertiary} size={iconSize.sm} />
      ) : hasError ? (
        <CircleAlert color={colors.errorText} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      ) : (
        <Check color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      )}
    </View>
  );
}

export function ToolActivityRow({ label, status, hasError, hasDetails, blockId, repeatCount, preview, children }: {
  label: string;
  status: ToolRowStatus;
  hasError: boolean;
  hasDetails: boolean;
  blockId?: string;
  repeatCount?: number;
  preview?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(toolActivityStyles);
  const [expanded, toggle] = useFoldableExpandedState(blockId, false);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return <View style={styles.toolRow} testID="message.toolRow">
    <Pressable accessibilityRole="button"
      accessibilityLabel={t(expanded ? 'message.renderer.collapseRow' : 'message.renderer.expandRow', { label })}
      accessibilityState={{ expanded }} disabled={!hasDetails} hitSlop={{ bottom: 10, top: 10 }}
      onPress={toggle} style={({ pressed }) => [styles.toolRowHeader, pressed && hasDetails && { opacity: 0.72 }]}
      testID="message.toolRowToggle">
      <ToolRowStatusIcon hasError={hasError} status={status} />
      <Text style={[styles.toolName, styles.toolNameFlex]} numberOfLines={1}>{label}</Text>
      {repeatCount && repeatCount > 1 ? <Text style={styles.toolInputActionText}>×{repeatCount}</Text> : null}
      {hasDetails && <Chevron color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
    </Pressable>
    {preview}
    {expanded && hasDetails && <View style={styles.toolRowDetails}>{children}</View>}
  </View>;
}
