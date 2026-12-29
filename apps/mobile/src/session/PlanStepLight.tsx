import { useContext } from 'react';
import { StyleSheet, View } from 'react-native';
import { LoopMotion } from '@/components/LoopMotion';
import type { LoopTrack } from '@/components/loopMotionTracks';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { iconSize, iconStroke, motionDuration } from '@/theme';
import { MessageListItemViewableContext } from './messageListVisibility';

const ICON_SCALE = iconSize.lg / 24;
const RING_WIDTH = iconStroke.thin * ICON_SCALE;
const RING_SIZE = 20 * ICON_SCALE + RING_WIDTH;
const LIGHT_SIZE = 6;
const LIGHT_MIN_OPACITY = 0.25;
const LIGHT_MIN_SCALE = 0.6;
const BRIGHT_PHASE = 0.5;
const BREATH_TIMES = [0, BRIGHT_PHASE, 1];
const BREATH_TRACKS: readonly LoopTrack[] = [
  { property: 'opacity', values: [LIGHT_MIN_OPACITY, 1, LIGHT_MIN_OPACITY], times: BREATH_TIMES },
  { property: 'scale', values: [LIGHT_MIN_SCALE, 1, LIGHT_MIN_SCALE], times: BREATH_TIMES },
];

export function PlanStepLight({ animated, color }: { animated: boolean; color: string }) {
  const viewable = useContext(MessageListItemViewableContext) !== false;
  const breathing = useLoopingAnimation(animated && viewable);
  return (
    <View style={styles.slot} testID="message.todoStepLight">
      <View style={[styles.ring, { borderColor: color }]}>
        <LoopMotion
          duration={motionDuration.planStepBreath}
          playing={breathing}
          style={[styles.light, { backgroundColor: color }]}
          tracks={BREATH_TRACKS}
          testID={breathing ? 'message.todoStepLight.breathing' : 'message.todoStepLight.steady'}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  light: {
    borderRadius: LIGHT_SIZE / 2,
    height: LIGHT_SIZE,
    width: LIGHT_SIZE,
  },
  ring: {
    alignItems: 'center',
    borderRadius: RING_SIZE / 2,
    borderWidth: RING_WIDTH,
    height: RING_SIZE,
    justifyContent: 'center',
    width: RING_SIZE,
  },
  slot: {
    alignItems: 'center',
    height: iconSize.lg,
    justifyContent: 'center',
    width: iconSize.lg,
  },
});
