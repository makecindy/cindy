import { memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, StyleSheet, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import type { WorkTimelineNode } from '@cindy/maker-shared/work-activity-projection';
import { Text } from '@/components/AppText';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { fontWeight, iconSize, lineHeight, motionDuration, motionEasing, radius, spacing, typeScale, useTheme } from '@/theme';
import { MessageListItemViewableContext } from './messageListVisibility';

const styles = StyleSheet.create({
  glyph: { width: iconSize.md, height: iconSize.md, alignItems: 'center', justifyContent: 'center' },
  ring: { position: 'absolute', width: 12, height: 12, borderRadius: radius.pill, borderWidth: 1.5 },
  dot: { width: 6, height: 6, borderRadius: radius.pill },
  titleBox: { minWidth: 0, flexShrink: 1 },
  title: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.regular },
  track: { position: 'absolute', top: 0, bottom: 0, left: 0, width: iconSize.md, alignItems: 'center' },
  rail: { width: 1 },
  railTop: { height: 8 },
  railBottom: { flex: 1 },
  // Center the 5pt marker on the 28pt row's first line, leaving a gap on either side.
  junction: { height: 12, alignItems: 'center', justifyContent: 'center' },
  node: { width: 5, height: 5 },
  round: { borderRadius: radius.pill },
  sweepWindow: { position: 'absolute', top: 0, bottom: 0, left: 0, overflow: 'hidden' },
});

export const workStepLayout = StyleSheet.create({
  header: { paddingLeft: 22 },
  label: { flexShrink: 1, minWidth: 0 },
  detail: { marginLeft: 22 },
});

function useWorkMotion() {
  return useLoopingAnimation(useContext(MessageListItemViewableContext) !== false);
}

/** The whole cycle, including its resting interval, stays on the UI thread. */
function useNativeCycle(enabled: boolean, duration: number) {
  const [progress] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!enabled) return;
    const loop = Animated.loop(Animated.timing(progress, {
      toValue: 1, duration, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }));
    loop.start();
    return () => { loop.stop(); progress.setValue(0); };
  }, [enabled, duration, progress]);
  return progress;
}

/**
 * Without a mask, three windows of decreasing width share one moving centre; their stacked
 * opacity (0.4, 0.7, 1) gives the beam soft edges. Each window shows a brighter copy of the
 * text and slides right while the copy slides left by the same distance, so the letters hold
 * still and only native transforms run.
 */
const SWEEP_BANDS = [{ share: 0.42, opacity: 0.4 }, { share: 0.28, opacity: 0.5 }, { share: 0.14, opacity: 1 }] as const;
/** The beam crosses in the first 60% of the cycle, then rests. */
const SWEEP_INPUT = [0, 0.6, 1];

/**
 * The live step's text. One beam crosses it, then rests, while unlit text sits at the soft
 * secondary tone. Without motion (reduced motion, off screen, background) the text stays one
 * notch brighter instead. Other steps render plain text.
 */
export function WorkStepText({ live, style, numberOfLines, boxStyle, children }: {
  live: boolean;
  style: StyleProp<TextStyle>;
  numberOfLines?: number;
  boxStyle?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { colors } = useTheme();
  const motion = useWorkMotion();
  const [width, setWidth] = useState(0);
  const tone = live && motion;
  const animate = live && motion && width > 0;
  const progress = useNativeCycle(animate, motionDuration.workStepSweep);
  const color = live ? (tone ? colors.textSecondary : colors.textPrimary) : undefined;
  const lead = width * SWEEP_BANDS[0].share / 2;
  return (
    // Measured on every step: a step that becomes live may not lay out again.
    <View style={boxStyle} onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}>
      <Text numberOfLines={numberOfLines} style={[style, color !== undefined && { color }]}>{children}</Text>
      {animate && (
        <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
          style={StyleSheet.absoluteFill}>
          {SWEEP_BANDS.map(({ share, opacity }) => {
            const band = width * share;
            const from = -lead - band / 2;
            const to = width + lead - band / 2;
            return (
              <Animated.View key={share} style={[styles.sweepWindow, { width: band, opacity, transform: [
                { translateX: progress.interpolate({ inputRange: SWEEP_INPUT, outputRange: [from, to, to] }) },
              ] }]}>
                <Animated.View style={{ width, transform: [
                  { translateX: progress.interpolate({ inputRange: SWEEP_INPUT, outputRange: [-from, -to, -to] }) },
                ] }}>
                  <Text numberOfLines={numberOfLines} style={[style, { color: colors.textPrimary }]}>{children}</Text>
                </Animated.View>
              </Animated.View>
            );
          })}
        </View>
      )}
    </View>
  );
}

/** This overlay includes the expanded detail height and leaves the whole row pressable.
 * The live dot is a still anchor; the motion is the beam on the step's text. */
export function WorkTimelineTrack({ node }: { node: WorkTimelineNode }) {
  const { colors, colorBlindFriendly } = useTheme();
  const color = node.state === 'error' ? colors.statusError
    : node.live ? (colorBlindFriendly ? colors.toolRunning : colors.textPrimary) : colors.toolDone;
  const empty = node.state === 'empty' && !node.live;
  const rail = [styles.rail, { backgroundColor: colors.chatCodeBorder }];
  return (
    <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={styles.track} testID={`message.workStep.${node.state}${node.live ? '.live' : ''}`}>
      <View style={[rail, styles.railTop]} />
      <View style={styles.junction}>
        <View style={[styles.node, node.state !== 'error' && styles.round,
          empty ? { borderColor: color, borderWidth: 1 } : { backgroundColor: color },
          (node.state === 'completed' || node.state === 'running') && !node.live && { opacity: 0.6 }]} />
      </View>
      {!node.last && <View style={[rail, styles.railBottom]} />}
    </View>
  );
}

export const workStepStatusKey = {
  running: 'message.renderer.statusRunning',
  completed: 'message.renderer.statusCompleted',
  empty: 'chat.agentActionRow.noContent',
  error: 'message.renderer.statusFailed',
} as const;

/** Mount animated values only for a run this header witnessed; historic summaries are static. */
export function WorkTimelineHeading({ title, running, elapsed }: { title: string; running: boolean; elapsed?: ReactNode }) {
  const { colors } = useTheme();
  const [wasRunning, setWasRunning] = useState(running);
  useLayoutEffect(() => { if (running) setWasRunning(true); }, [running]);
  const onRest = useCallback(() => setWasRunning(false), []);
  const label = <Text numberOfLines={1} style={[styles.title, { color: running ? colors.textPrimary : colors.textSecondary }]}>{title}</Text>;
  return <>
    {running || wasRunning
      ? <MovingHeading running={running} onRest={onRest} label={label} />
      : <>
          <View style={styles.glyph}><View style={[styles.dot, { backgroundColor: colors.textTertiary }]} /></View>
          <View style={styles.titleBox}>{label}</View>
        </>}
    {elapsed}
  </>;
}

function MovingHeading({ running, onRest, label }: { running: boolean; onRest(): void; label: ReactNode }) {
  const { colors } = useTheme();
  const animate = useWorkMotion();
  const spin = useNativeCycle(animate && running, motionDuration.workGroupOrbit);
  const [settle] = useState(() => new Animated.Value(0));
  const sawOrbit = useRef(false);
  useLayoutEffect(() => {
    const witnessed = sawOrbit.current;
    sawOrbit.current = running && animate;
    if (running) { settle.setValue(0); return; }
    if (!witnessed || !animate) { onRest(); return; }
    const landing = Animated.timing(settle, {
      toValue: 1, duration: motionDuration.enter, easing: Easing.bezier(...motionEasing.out),
      useNativeDriver: true, isInteraction: false,
    });
    landing.start(({ finished }) => { if (finished) onRest(); });
    return () => landing.stop();
  }, [running, animate, settle, onRest]);
  const range = [0, 1];
  return <>
    <View style={styles.glyph}>
      <Animated.View style={[styles.ring, {
        borderColor: running ? colors.chatCodeBorder : colors.textTertiary,
        borderTopColor: colors.textTertiary,
        opacity: settle.interpolate({ inputRange: range, outputRange: [1, 0] }),
        transform: [
          { rotate: spin.interpolate({ inputRange: range, outputRange: ['0deg', '360deg'] }) },
          { scale: settle.interpolate({ inputRange: range, outputRange: [1, 1.6] }) },
        ],
      }]} />
      <Animated.View style={[styles.dot, {
        backgroundColor: colors.textTertiary, opacity: settle,
        transform: [{ scale: settle.interpolate({ inputRange: range, outputRange: [0.6, 1] }) }],
      }]} />
    </View>
    <View style={styles.titleBox}>{label}</View>
  </>;
}

type RhythmLevel = 1 | 2 | 3 | 4;

/** Tick height by kind: thinking, looking, acting, editing. Shared with the desktop strip. */
const RHYTHM_BEAT_HEIGHT = { 1: 2, 2: 5, 3: 9, 4: 13 } as const;

const rhythmStyles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 14, flexShrink: 1, minWidth: 0, overflow: 'hidden' },
  cluster: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  beat: { width: 2 },
  overview: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: spacing.md, rowGap: 2, paddingBottom: spacing.xs },
  count: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  countText: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
});

/** A tick as the strip draws it: height by kind, ink by weight, error color for a failed step. */
function RhythmBeat({ level, error, testID }: { level: RhythmLevel; error: boolean; testID?: string }) {
  const { colors } = useTheme();
  const ink = level === 4 ? colors.textPrimary : level === 3 ? colors.textSecondary : colors.textTertiary;
  return <View testID={testID} style={[rhythmStyles.beat, {
    height: RHYTHM_BEAT_HEIGHT[level],
    backgroundColor: error ? colors.statusError : ink,
  }]} />;
}

/**
 * Rhythm bar after a work summary header (P4-2): one tick per step, one cluster per phase. Height
 * and ink grow with the weight of the step — thinking, looking, acting, editing — and a failed
 * step takes the error color at its own height. Decorative here: the header toggles the fold and
 * the overview line of the opened fold names the ticks.
 * `rhythm` is serialised (`2341|13e2`) so the strip re-renders only when a tick changes.
 */
export const WorkRhythmBar = memo(function WorkRhythmBar({ rhythm }: { rhythm: string }) {
  const clusters = rhythm.split('|').map((cluster) => [...cluster.matchAll(/([1-4])(e?)/g)].map((tick) => ({
    level: Number(tick[1]) as RhythmLevel,
    error: tick[2] === 'e',
  })));
  if (clusters.reduce((sum, cluster) => sum + cluster.length, 0) < 2) return null;
  return (
    <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={rhythmStyles.bar} testID="message.workRhythm">
      {clusters.map((cluster, clusterIndex) => (
        <View key={clusterIndex} style={rhythmStyles.cluster}>
          {cluster.map((beat, beatIndex) => (
            <RhythmBeat key={beatIndex} level={beat.level} error={beat.error}
              testID={beat.error ? 'message.workRhythm.error' : undefined} />
          ))}
        </View>
      ))}
    </View>
  );
});

/**
 * First line of an opened work summary: how many steps the turn took and how many of each kind,
 * each beside the tick that stands for it — the legend of the rhythm bar. `counts` lists
 * thinking, looking, acting, editing and failed steps; `labels` name them in the same order.
 */
export const WorkOverviewLine = memo(function WorkOverviewLine({ counts, total, labels }: {
  counts: readonly number[];
  total: string;
  labels: readonly string[];
}) {
  const { colors } = useTheme();
  const text = [rhythmStyles.countText, { color: colors.textTertiary }];
  return (
    <View style={rhythmStyles.overview} testID="message.workOverview">
      <Text style={text}>{total}</Text>
      {counts.map((count, index) => (count > 0 ? (
        <View key={index} style={rhythmStyles.count}>
          <RhythmBeat level={index < 4 ? (index + 1) as RhythmLevel : 3} error={index === 4} />
          <Text style={text}>{`${labels[index]} ${count}`}</Text>
        </View>
      ) : null))}
    </View>
  );
});
