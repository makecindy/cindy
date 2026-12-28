import { useCallback, useContext, useEffect, useRef, type ReactNode } from 'react';
import { Animated, Easing, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { Check, ChevronDown, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react-native';
import type { WorkTimelineNode } from '@cindy/maker-shared/work-activity-projection';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { LoopMotion } from '@/components/LoopMotion';
import { SPIN_TRACKS } from '@/components/loopMotionTracks';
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

export function CompactActivityIndicator({ color, size }: { color: string; size: number;
}) {
  const animate = useLoopingAnimation(useContext(MessageListItemViewableContext) !== false);
  return (
    <View style={[stylesStatic.compactActivityIndicator, { height: size, width: size }]}>
      <LoopMotion duration={motionDuration.spinnerCycle} playing={animate} tracks={SPIN_TRACKS}>
        <LoaderCircle color={color} size={size} strokeWidth={iconStroke.regular} />
      </LoopMotion>
    </View>
  );
}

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

export function ToolActivityRow({ label, status, hasError, hasDetails, blockId, repeatCount, node, resultUnconfirmed = false, preview, children }: {
  label: string;
  status: ToolRowStatus;
  hasError: boolean;
  hasDetails: boolean;
  blockId?: string;
  repeatCount?: number;
  node?: WorkTimelineNode;
  resultUnconfirmed?: boolean;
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
  const state = node?.state ?? (status === 'running' ? 'running' : hasError ? 'error' : 'completed');
  const displayNode = resultUnconfirmed && node ? { ...node, state: 'empty' as const, live: false } : node;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return <View style={styles.toolRow} testID="message.toolRow">
    <Pressable accessibilityRole="button"
      accessibilityLabel={t(expanded ? 'message.renderer.collapseRow' : 'message.renderer.expandRow', { label })}
      accessibilityValue={{ text: t(resultUnconfirmed ? 'message.renderer.statusResultUnknown' : workStepStatusKey[state]) }}
      accessibilityState={{ expanded, selected: displayNode?.live || undefined }} disabled={!hasDetails} hitSlop={{ bottom: 10, top: 10 }}
      onPress={handleToggle} style={({ pressed }) => [styles.toolRowHeader, node && workStepLayout.header, pressed && hasDetails && { opacity: 0.72 }]}
      testID="message.toolRowToggle">
      {!node && (resultUnconfirmed ? <View style={stylesStatic.workActivityIconSlot} /> : <ToolRowStatusIcon hasError={hasError} status={status} />)}
      {node
        ? <WorkStepText live={displayNode?.live === true} style={styles.toolName} boxStyle={workStepLayout.label} numberOfLines={1}>{label}</WorkStepText>
        : <Text style={[styles.toolName, styles.toolNameFlex]} numberOfLines={1}>{label}</Text>}
      {resultUnconfirmed && <Text style={styles.toolInputActionText}>{t('message.renderer.statusResultUnknown')}</Text>}
      {repeatCount && repeatCount > 1 ? <Text style={styles.toolInputActionText}>×{repeatCount}</Text> : null}
      {hasDetails && <Chevron color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
    </Pressable>
    {preview && (node ? <View style={workStepLayout.detail}>{preview}</View> : preview)}
    {expanded && hasDetails && <ToolRowDetailsReveal style={[styles.toolRowDetails, node && workStepLayout.detail]}>{children}</ToolRowDetailsReveal>}
    {displayNode && <WorkTimelineTrack node={displayNode} />}
  </View>;
}
