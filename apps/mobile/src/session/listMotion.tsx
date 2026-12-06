/**
 * listMotion —— 任务列表里两类「状态变化」的轻量过渡。
 * ---------------------------------------------------------------------------
 * 都只动 transform / opacity,跑在 UI 线程;减弱动态效果(含首帧未知)下直接落到终态。
 *
 *  - DisclosureChevron:分组标题的展开箭头,随列表展开 / 收起同步旋转。时长与曲线取
 *    listDisclosureMotion,箭头和下面拉开的行是同一个动作,不再是「箭头先跳、行再动」。
 *  - StatusSwap:行尾状态位(转圈 / 状态点 / 时间)在状态切换时轻微缩放淡入。只在
 *    挂载之后的真实变化上播放:滚动带出的新行直接落在终态,不会一路闪进来。
 */

import { useEffect, useRef, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import Reanimated, { cubicBezier, Easing, withTiming } from 'react-native-reanimated';
import { ChevronRight } from 'lucide-react-native';
import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { iconStroke, listDisclosureMotion, motionDuration, motionEasing } from '@/theme/tokens';

/** Easing.out(Easing.quad) 的三次贝塞尔等价式,与 listDisclosureTransition 的位移曲线一致。 */
const DISCLOSURE_EASING = cubicBezier(1 / 3, 2 / 3, 2 / 3, 1);

export function DisclosureChevron({
  open,
  color,
  size,
  strokeWidth = iconStroke.regular,
}: {
  open: boolean;
  color: string;
  size: number;
  strokeWidth?: number;
}) {
  // 读缓存而不是订阅:标题每次切换都会重渲染,届时拿到的就是最新偏好。
  const animate = getCachedReduceMotionEnabled() === false;
  return (
    <Reanimated.View
      style={{
        transform: [{ rotate: open ? '90deg' : '0deg' }],
        transitionProperty: 'transform',
        transitionDuration: animate ? listDisclosureMotion.duration : 0,
        transitionTimingFunction: DISCLOSURE_EASING,
      }}
    >
      <ChevronRight color={color} size={size} strokeWidth={strokeWidth} />
    </Reanimated.View>
  );
}

const STATUS_ENTER_DURATION = motionDuration.base;
const statusEnterEasing = Easing.bezier(...motionEasing.out);
/** 入场起点:不从 0 缩放(没有东西凭空出现),只做一小段「落定」。 */
const STATUS_ENTER_SCALE = 0.6;

// 常量 worklet:登记时序列化结果可复用(同 listDisclosureTransition 的做法)。
function statusEnter() {
  'worklet';
  const config = { duration: STATUS_ENTER_DURATION, easing: statusEnterEasing };
  return {
    initialValues: { opacity: 0, transform: [{ scale: STATUS_ENTER_SCALE }] },
    animations: {
      opacity: withTiming(1, config),
      transform: [{ scale: withTiming(1, config) }],
    },
  };
}

export function StatusSwap({
  statusKey,
  children,
  style,
}: {
  /** 状态变化时换 key,新内容带入场;为 null 时不渲染任何内容。 */
  statusKey: string | null;
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
  }, []);
  if (statusKey === null) return null;
  const animate = mounted.current && getCachedReduceMotionEnabled() === false;
  return (
    <Reanimated.View key={statusKey} entering={animate ? statusEnter : undefined} style={style}>
      {children}
    </Reanimated.View>
  );
}
