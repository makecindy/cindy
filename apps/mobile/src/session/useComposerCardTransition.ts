import { useRef } from 'react';
import { LayoutAnimation, Platform, UIManager } from 'react-native';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration } from '@/theme/tokens';
import type { MobileKeyboardState } from '@/session/useMobileKeyboardState';
import { isNativeModalMountInFlight } from '@/session/nativeModalPresentation';

// 旧架构 Android 需要显式开启 LayoutAnimation;新架构(Fabric)下该开关是 no-op。
if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

/**
 * Composer 简洁态 ↔ 聚焦卡片态切换的布局过渡动画。
 *
 * 检测 cardActive 翻转时注册一次 LayoutAnimation，让下一帧的布局变化
 * （输入行变全宽、工具排出现 / 消失、卡片高度与圆角变化、消息列表 padding 联动）
 * 整体平滑过渡，而不是硬切。
 *
 * 收到 iOS frame 的同一轮更新及键盘动画期间不配置另一条动画。焦点先于
 * 键盘事件到达、硬件键盘或语音切换时，保留普通尺寸过渡；后续键盘
 * 事件取得动画控制权。沿用已有的 render 阶段布局提交前挂点。
 *
 * 面板在场时也不配置：LayoutAnimation 对整次提交生效，面板内容的挂载 / 卸载一旦
 * 落进同一次提交，就会被当成「渐隐后再删」，原生面板里托管的 RN 视图先于子视图
 * 被拆掉（调试包直接断言退出）。所以撑住卡片态的面板（模型、权限等）开合的那一轮、
 * 任何原生面板展示 / 收起期间、以及刚收完内容还在卸载的片刻都跳过——面板自己有
 * 系统转场，卡片在它身后直接到位即可。典型场景：面板里点了搜索框或菜单让输入框
 * 失焦，关面板时卡片态随之翻转；焦点随后回到输入框又翻回来。
 *
 * 三段动画的分工：
 * - update：存活视图的位置 / 尺寸平滑（卡片长高、输入行变全宽、absolute 锚点的
 *   麦克风从行内滑到工具排——常驻按钮靠它保持连续，不闪不跳）；
 * - create / delete（opacity）：工具排按钮（加号 / 权限 / 模型 / 发送）只在
 *   卡片态挂载，出现时在最终位置原地渐显、收起时原地渐隐，没有位移感。
 */
export function useComposerCardTransition(
  cardActive: boolean,
  keyboard: MobileKeyboardState,
  /** 是否有面板正撑着卡片态；它开合的那一轮不配置布局动画。 */
  sheetOpen = false,
): void {
  const reduceMotion = useReduceMotionEnabled();
  const transition = keyboard.transition.current;
  const prevRef = useRef({ cardActive, transition, sheetOpen });
  const previous = prevRef.current;
  prevRef.current = { cardActive, transition, sheetOpen };
  const sheetOwnsTransition = previous.sheetOpen !== sheetOpen || isNativeModalMountInFlight();
  const keyboardOwnsTransition = Platform.OS === 'ios' && (
    previous.transition !== transition
    || (transition !== null && Date.now() - transition.startedAt < transition.event.duration)
  );
  if (previous.cardActive !== cardActive && !keyboardOwnsTransition && !sheetOwnsTransition && reduceMotion === false) {
    LayoutAnimation.configureNext({
      create: { property: 'opacity', type: 'easeInEaseOut' },
      delete: { property: 'opacity', type: 'easeInEaseOut' },
      duration: motionDuration.base,
      update: { type: 'easeInEaseOut' },
    });
  }
}
