import { memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import type { WorkTimelineNode } from '@cindy/maker-shared/work-activity-projection';
import { Text } from '@/components/AppText';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { fontWeight, iconSize, lineHeight, motionDuration, motionEasing, radius, typeScale, useTheme } from '@/theme';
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
  halo: { position: 'absolute' },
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

function LiveHalo({ color }: { color: string }) {
  const animate = useWorkMotion();
  const phase = useNativeCycle(animate, motionDuration.workStepHalo);
  if (!animate) return null;
  const inputRange = [0, 0.25, 0.65, 1];
  return <Animated.View style={[styles.node, styles.round, styles.halo, {
    backgroundColor: color,
    opacity: phase.interpolate({ inputRange, outputRange: [0.3, 0.1, 0, 0] }),
    transform: [{ scale: phase.interpolate({ inputRange, outputRange: [1, 2.1, 2.6, 2.6] }) }],
  }]} />;
}

/** This overlay includes the expanded detail height and leaves the whole row pressable. */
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
        {node.live && <LiveHalo color={color} />}
        <View style={[styles.node, node.state !== 'error' && styles.round,
          empty ? { borderColor: color, borderWidth: 1 } : { backgroundColor: color },
          node.state === 'completed' && !node.live && { opacity: 0.6 }]} />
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
  const sheen = useNativeCycle(animate && running, motionDuration.workGroupTitleSweep);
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
    <Animated.View style={[styles.titleBox, animate && running && {
      opacity: sheen.interpolate({ inputRange: [0, 0.275, 0.55, 1], outputRange: [0.72, 1, 0.72, 0.72] }),
    }]}>{label}</Animated.View>
  </>;
}

const RHYTHM_BEAT_HEIGHT = { 1: 4, 2: 7, 3: 10, 4: 13 } as const;

const rhythmStyles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 14, flexShrink: 1, minWidth: 0, overflow: 'hidden' },
  cluster: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  beat: { width: 2 },
});

/**
 * Rhythm bar after a work summary header (P4-2): one tick per step, its height by kind —
 * thinking, looking, acting, editing. Failed steps use the error color; while running, the newest
 * tick takes the primary ink. Static and decorative: the header text carries the meaning.
 * `rhythm` is serialised (`2341|13e2`) so the strip re-renders only when a tick changes.
 */
export const WorkRhythmBar = memo(function WorkRhythmBar({ rhythm, running }: { rhythm: string; running: boolean }) {
  const { colors } = useTheme();
  const clusters = rhythm.split('|').map((cluster) => [...cluster.matchAll(/([1-4])(e?)/g)].map((tick) => ({
    level: Number(tick[1]) as keyof typeof RHYTHM_BEAT_HEIGHT,
    error: tick[2] === 'e',
  })));
  if (clusters.reduce((sum, cluster) => sum + cluster.length, 0) < 2) return null;
  const lastCluster = clusters.length - 1;
  return (
    <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={rhythmStyles.bar} testID="message.workRhythm">
      {clusters.map((cluster, clusterIndex) => (
        <View key={clusterIndex} style={rhythmStyles.cluster}>
          {cluster.map((beat, beatIndex) => {
            const live = running && clusterIndex === lastCluster && beatIndex === cluster.length - 1;
            return <View key={beatIndex} testID={beat.error ? 'message.workRhythm.error' : undefined} style={[rhythmStyles.beat, {
              height: RHYTHM_BEAT_HEIGHT[beat.level],
              backgroundColor: beat.error ? colors.statusError : live ? colors.textPrimary : colors.textTertiary,
            }]} />;
          })}
        </View>
      ))}
    </View>
  );
});
