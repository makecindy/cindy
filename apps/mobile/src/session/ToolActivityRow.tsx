import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Check, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react-native';
import type { WorkTimelineNode } from '@cindy/maker-shared/work-activity-projection';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { LoopMotion } from '@/components/LoopMotion';
import { SPIN_TRACKS } from '@/components/loopMotionTracks';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { playHaptic } from '@/platform/haptics';
import { fontWeight, radius, iconSize, iconStroke, lineHeight, motionDuration, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { DisclosureReveal, DisclosureTurn, TurnTopAnchorReleaseContext } from './disclosureMotion';
import { useFoldableExpandedState } from './expandedBlockMemory';
import { MessageListItemViewableContext } from './messageListVisibility';
import type { ToolRowStatus } from './messagePresentation';
import { ProcessDisclosureViewport } from './useProcessDisclosureViewport';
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
  const toggled = useRef(false);
  const visibleHeight = useRef(0);
  const inspectViewport = useContext(ProcessDisclosureViewport);
  const releaseTurnTopAnchor = useContext(TurnTopAnchorReleaseContext);
  const instanceKey = useId();
  const disclosureKey = `tool-row:${blockId ?? instanceKey}`;
  useEffect(() => () => releaseTurnTopAnchor?.(null, disclosureKey), [disclosureKey, releaseTurnTopAnchor]);
  useLayoutEffect(() => {
    if (!hasDetails) releaseTurnTopAnchor?.(null, disclosureKey);
  }, [disclosureKey, hasDetails, releaseTurnTopAnchor]);
  const handleToggle = useCallback(() => {
    playHaptic('selection');
    toggled.current = true;
    if (releaseTurnTopAnchor) releaseTurnTopAnchor(!expanded, disclosureKey);
    else inspectViewport?.(expanded ? visibleHeight.current : 0);
    toggle();
  }, [disclosureKey, expanded, inspectViewport, releaseTurnTopAnchor, toggle]);
  const chevron = <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />;
  const state = node?.state ?? (status === 'running' ? 'running' : hasError ? 'error' : 'completed');
  return <View style={styles.toolRow} testID="message.toolRow">
    <Pressable accessibilityRole="button"
      accessibilityLabel={t(expanded ? 'message.renderer.collapseRow' : 'message.renderer.expandRow', { label })}
      accessibilityValue={{ text: t(workStepStatusKey[state]) }}
      accessibilityState={{ expanded, selected: node?.live || undefined }} disabled={!hasDetails} hitSlop={{ bottom: 10, top: 10 }}
      onPress={handleToggle} style={({ pressed }) => [styles.toolRowHeader, node && workStepLayout.header, pressed && hasDetails && { opacity: 0.72 }]}
      testID="message.toolRowToggle">
      {!node && <ToolRowStatusIcon hasError={hasError} status={status} />}
      {node
        ? <WorkStepText live={node.live} style={styles.toolName} boxStyle={workStepLayout.label} numberOfLines={1}>{label}</WorkStepText>
        : <Text style={[styles.toolName, styles.toolNameFlex]} numberOfLines={1}>{label}</Text>}
      {repeatCount && repeatCount > 1 ? <Text style={styles.toolInputActionText}>×{repeatCount}</Text> : null}
      {hasDetails && (expanded || toggled.current ? <DisclosureTurn expanded={expanded} startsClosed={toggled.current}>{chevron}</DisclosureTurn> : chevron)}
    </Pressable>
    {preview && (node ? <View style={workStepLayout.detail}>{preview}</View> : preview)}
    {expanded && hasDetails && <DisclosureReveal fresh={toggled.current} style={[styles.toolRowDetails, node && workStepLayout.detail]}
      onLayout={event => { visibleHeight.current = event.nativeEvent.layout.height; }}>{children}</DisclosureReveal>}
    {node && <WorkTimelineTrack node={node} />}
  </View>;
}
