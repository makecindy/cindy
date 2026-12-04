import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { Check, ChevronDown, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react-native';
import type { WorkTimelineNode } from '@cindy/maker-shared/work-activity-projection';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { playHaptic } from '@/platform/haptics';
import { fontWeight, radius, iconSize, iconStroke, lineHeight, motionDuration, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useFoldableExpandedState } from './expandedBlockMemory';
import { MessageListItemViewableContext } from './messageListVisibility';
import type { ToolRowStatus } from './messagePresentation';
import { WorkStepText, WorkTimelineTrack, workStepLayout, workStepStatusKey } from './WorkTimeline';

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
  const animate = useLoopingAnimation(useContext(MessageListItemViewableContext) !== false);
  const [rotation] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(Animated.timing(rotation, {
      duration: motionDuration.spinnerCycle,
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
  }, [animate, rotation]);
  const rotate = rotation.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  });
  return (
    <View style={[stylesStatic.compactActivityIndicator, { height: size, width: size }]}>
      <Animated.View style={animate ? { transform: [{ rotate }] } : undefined}>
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
        <CompactActivityIndicator color={colors.toolRunning} size={iconSize.sm} />
      ) : hasError ? (
        <CircleAlert color={colors.toolError} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      ) : (
        <Check color={colors.toolDone} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      )}
    </View>
  );
}

function ToolRowDetailsReveal({ children, style }: { children: ReactNode; style: StyleProp<ViewStyle> }) {
  const reduceMotion = useReduceMotionEnabled();
  const canAnimate = reduceMotion === false && typeof Animated?.Value === 'function' && !!Animated?.View;
  const opacity = useRef(canAnimate ? new Animated.Value(0) : null).current;
  useEffect(() => {
    if (!canAnimate || !opacity) return;
    const anim = Animated.timing(opacity, {
      duration: motionDuration.fast,
      easing: Easing.out(Easing.quad),
      toValue: 1,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [canAnimate, opacity]);
  if (!canAnimate || !opacity) return <View style={style}>{children}</View>;
  return <Animated.View style={[style, { opacity }]}>{children}</Animated.View>;
}

export function ToolActivityRow({ label, status, hasError, hasDetails, blockId, repeatCount, node, preview, children }: {
  label: string;
  status: ToolRowStatus;
  hasError: boolean;
  hasDetails: boolean;
  blockId?: string;
  repeatCount?: number;
  node?: WorkTimelineNode;
  preview?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(toolActivityStyles);
  const [expanded, toggle] = useFoldableExpandedState(blockId, false);
  const handleToggle = useCallback(() => {
    playHaptic('selection');
    toggle();
  }, [toggle]);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return <View style={styles.toolRow} testID="message.toolRow">
    <Pressable accessibilityRole="button"
      accessibilityLabel={t(expanded ? 'message.renderer.collapseRow' : 'message.renderer.expandRow', { label })}
      accessibilityValue={node && { text: t(workStepStatusKey[node.state]) }}
      accessibilityState={{ expanded, selected: node?.live || undefined }} disabled={!hasDetails} hitSlop={{ bottom: 10, top: 10 }}
      onPress={handleToggle} style={({ pressed }) => [styles.toolRowHeader, node && workStepLayout.header, pressed && hasDetails && { opacity: 0.72 }]}
      testID="message.toolRowToggle">
      {!node && <ToolRowStatusIcon hasError={hasError} status={status} />}
      {node
        ? <WorkStepText live={node.live} style={styles.toolName} boxStyle={workStepLayout.label} numberOfLines={1}>{label}</WorkStepText>
        : <Text style={[styles.toolName, styles.toolNameFlex]} numberOfLines={1}>{label}</Text>}
      {repeatCount && repeatCount > 1 ? <Text style={styles.toolInputActionText}>×{repeatCount}</Text> : null}
      {hasDetails && <Chevron color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
    </Pressable>
    {preview && (node ? <View style={workStepLayout.detail}>{preview}</View> : preview)}
    {expanded && hasDetails && <ToolRowDetailsReveal style={[styles.toolRowDetails, node && workStepLayout.detail]}>{children}</ToolRowDetailsReveal>}
    {node && <WorkTimelineTrack node={node} />}
  </View>;
}
