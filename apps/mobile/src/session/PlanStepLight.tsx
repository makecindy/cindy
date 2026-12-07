import { useContext, useEffect, useMemo, useState } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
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

export function PlanStepLight({ animated, color }: { animated: boolean; color: string }) {
  const viewable = useContext(MessageListItemViewableContext) !== false;
  const breathing = useLoopingAnimation(animated && viewable);
  const [phase] = useState(() => new Animated.Value(BRIGHT_PHASE));
  useEffect(() => {
    if (!breathing) return;
    phase.setValue(0);
    const loop = Animated.loop(Animated.timing(phase, {
      duration: motionDuration.planStepBreath,
      easing: Easing.linear,
      isInteraction: false,
      toValue: 1,
      useNativeDriver: true,
    }));
    loop.start();
    return () => {
      loop.stop();
      phase.setValue(BRIGHT_PHASE);
    };
  }, [breathing, phase]);
  const breath = useMemo(() => ({
    opacity: phase.interpolate({ inputRange: [0, BRIGHT_PHASE, 1], outputRange: [LIGHT_MIN_OPACITY, 1, LIGHT_MIN_OPACITY] }),
    transform: [{ scale: phase.interpolate({ inputRange: [0, BRIGHT_PHASE, 1], outputRange: [LIGHT_MIN_SCALE, 1, LIGHT_MIN_SCALE] }) }],
  }), [phase]);
  return (
    <View style={styles.slot} testID="message.todoStepLight">
      <View style={[styles.ring, { borderColor: color }]}>
        <Animated.View
          style={[styles.light, { backgroundColor: color }, breath]}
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
