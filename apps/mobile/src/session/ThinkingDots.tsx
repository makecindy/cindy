import { useContext } from 'react';
import { StyleSheet, View } from 'react-native';
import { LoopMotion } from '@/components/LoopMotion';
import { breatheTrack } from '@/components/loopMotionTracks';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { radius, spacing, useThemedStyles, type ThemeColors } from '@/theme';
import { MessageListItemViewableContext } from './messageListVisibility';

const CYCLE_MS = 1200;
const STAGGER_MS = 200;
const DIM = 0.25;
const REDUCED_OPACITY = 0.6;
const DOT_SIZE = 4;
const DOT_TRACKS = [breatheTrack(DIM, 1, 0.4)];

export function ThinkingDots() {
  const styles = useThemedStyles(makeStyles);
  const viewable = useContext(MessageListItemViewableContext) !== false;
  const animate = useLoopingAnimation(viewable);
  return <View style={styles.row} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="companion.thinkingDots">
    {[0, 1, 2].map((index) => <LoopMotion key={index} delay={index * STAGGER_MS} duration={CYCLE_MS} playing={animate}
      restStyle={styles.steady} style={styles.dot} tracks={DOT_TRACKS} />)}
  </View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs - 1 },
  dot: { width: DOT_SIZE, height: DOT_SIZE, borderRadius: radius.pill, backgroundColor: colors.textTertiary },
  steady: { opacity: REDUCED_OPACITY },
});
