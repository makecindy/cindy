import { useContext, useEffect, useMemo, useState } from 'react';
import { Animated, Easing, StyleSheet, View } from 'react-native';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { iconSize, iconStroke, motionDuration } from '@/theme';
import { MessageListItemViewableContext } from './messageListVisibility';

// 与同列 lucide Circle / CircleCheck(24 网格 r=10、iconStroke.thin)等径等粗:RN 边框画在盒内,
// 盒子取描边外沿直径。
const ICON_SCALE = iconSize.lg / 24;
const RING_WIDTH = iconStroke.thin * ICON_SCALE;
const RING_SIZE = 20 * ICON_SCALE + RING_WIDTH;
const LIGHT_SIZE = 6;
const LIGHT_MIN_OPACITY = 0.25;
const LIGHT_MIN_SCALE = 0.6;

/**
 * 计划卡片里进行中的那一步：圆环内一颗光点，替代旋转 spinner（对齐桌面 InlinePlanCard）。
 * Agent 工作中光点原地柔和呼吸（2.4s，透明度 + 缩放，native driver）；停下后常亮静止，
 * 不谎报还在执行。系统「减弱动态效果」、消息不在可视区或 App 在后台时同样静止
 * （useLoopingAnimation）。光点是实心圆，圆环与旁边空心圆同径同色。
 */
export function PlanStepLight({ animated, color }: { animated: boolean; color: string }) {
  const viewable = useContext(MessageListItemViewableContext) !== false;
  const breathing = useLoopingAnimation(animated && viewable);
  const [phase] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (!breathing) {
      phase.setValue(1);
      return;
    }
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
      phase.setValue(1);
    };
  }, [breathing, phase]);
  const breath = useMemo(() => ({
    opacity: phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [LIGHT_MIN_OPACITY, 1, LIGHT_MIN_OPACITY] }),
    transform: [{ scale: phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [LIGHT_MIN_SCALE, 1, LIGHT_MIN_SCALE] }) }],
  }), [phase]);
  const breathStyle = breathing ? breath : null;
  return (
    <View style={styles.slot} testID="message.todoStepLight">
      <View style={[styles.ring, { borderColor: color }]}>
        <Animated.View
          style={[styles.light, { backgroundColor: color }, breathStyle]}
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
