import { useMemo, useRef } from 'react';
import type { GestureResponderEvent } from 'react-native';

/**
 * 听写期间「点输入区 = 想打字 → 停止听写」只认真正的轻点。
 *
 * 听写时用户常会边说边划动屏幕翻看对话,手指落点经常就在(随文字长高的)输入区上。
 * 按下即停会把这种划动误判成「想打字」,听写说到一半就被掐断。因此改为松手才停,
 * 且这次触摸里手指明显移动过就视为划动、不停止。
 *
 * 划动判定跟随原始触摸(touchstart → touchend / touchcancel),不跟 onPressIn:
 * 手指移出按压区再移回会再次派发 onPressIn,按它重置会把划动误当轻点。
 * 触摸结束时延后一拍清掉状态:正常松手的 onPress 与 touchend 在同一次事件分发里
 * 先到,仍能读到划动标记;手势被滚动或系统接走时不会再有 onPress,清掉后
 * 之后的无障碍激活(TalkBack 只派发 onPress、没有触摸)不会读到上次的残留。
 */
export const VOICE_DRAFT_TAP_MAX_DRIFT_PT = 10;

export interface VoiceDraftTapTracker {
  touchStart(x: number, y: number): void;
  touchMove(x: number, y: number): void;
  touchEnd(): void;
  press(): void;
}

export function createVoiceDraftTapTracker(
  onTap: () => void,
  options: { maxDriftPt?: number; defer?: (run: () => void) => void } = {},
): VoiceDraftTapTracker {
  const maxDriftPt = options.maxDriftPt ?? VOICE_DRAFT_TAP_MAX_DRIFT_PT;
  const defer = options.defer ?? ((run: () => void) => { setTimeout(run, 0); });
  let origin: { x: number; y: number } | null = null;
  let dragged = false;
  let touchGeneration = 0;
  const reset = () => {
    origin = null;
    dragged = false;
  };
  return {
    touchStart(x, y) {
      touchGeneration += 1;
      origin = { x, y };
      dragged = false;
    },
    touchMove(x, y) {
      if (!origin || dragged) return;
      if (Math.hypot(x - origin.x, y - origin.y) > maxDriftPt) dragged = true;
    },
    touchEnd() {
      const generation = touchGeneration;
      defer(() => {
        if (generation === touchGeneration) reset();
      });
    },
    press() {
      const wasDrag = dragged;
      reset();
      if (!wasDrag) onTap();
    },
  };
}

export interface VoiceDraftTapHandlers {
  onTouchStart: (event: GestureResponderEvent) => void;
  onTouchMove: (event: GestureResponderEvent) => void;
  onTouchEnd: (event: GestureResponderEvent) => void;
  onTouchCancel: () => void;
  onPress: () => void;
}

export function useVoiceDraftTapToStop(onTap: () => void): VoiceDraftTapHandlers {
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  return useMemo(() => {
    const tracker = createVoiceDraftTapTracker(() => onTapRef.current());
    return {
      onTouchStart: (event) => {
        // 追加的手指不重新起算这次触摸。
        if ((event.nativeEvent.touches?.length ?? 1) > 1) return;
        tracker.touchStart(event.nativeEvent.pageX, event.nativeEvent.pageY);
      },
      onTouchMove: (event) => tracker.touchMove(event.nativeEvent.pageX, event.nativeEvent.pageY),
      onTouchEnd: (event) => {
        if ((event.nativeEvent.touches?.length ?? 0) > 0) return;
        tracker.touchEnd();
      },
      onTouchCancel: () => tracker.touchEnd(),
      onPress: () => tracker.press(),
    };
  }, []);
}
