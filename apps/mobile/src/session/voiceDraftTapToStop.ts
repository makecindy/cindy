import { useMemo, useRef } from 'react';
import type { GestureResponderEvent } from 'react-native';

/**
 * 听写期间「点输入区 = 想打字 → 停止听写」只认真正的轻点。
 *
 * 听写时用户常会边说边划动屏幕翻看对话,手指落点经常就在(随文字长高的)输入区上。
 * 按下即停会把这种划动误判成「想打字」,听写说到一半就被掐断。因此改为松手才停,
 * 且按下后手指明显移动过就视为划动、不停止;手势被滚动/系统接管时 Pressable 本就
 * 不会派发 onPress。无障碍激活(VoiceOver / TalkBack)只走 onPress、没有按下坐标,
 * 按轻点处理。
 */
export const VOICE_DRAFT_TAP_MAX_DRIFT_PT = 10;

export interface VoiceDraftTapTracker {
  pressIn(x: number, y: number): void;
  move(x: number, y: number): void;
  press(): void;
}

export function createVoiceDraftTapTracker(
  onTap: () => void,
  maxDriftPt: number = VOICE_DRAFT_TAP_MAX_DRIFT_PT,
): VoiceDraftTapTracker {
  let origin: { x: number; y: number } | null = null;
  let dragged = false;
  return {
    pressIn(x, y) {
      origin = { x, y };
      dragged = false;
    },
    move(x, y) {
      if (!origin || dragged) return;
      if (Math.hypot(x - origin.x, y - origin.y) > maxDriftPt) dragged = true;
    },
    press() {
      const wasDrag = dragged;
      origin = null;
      dragged = false;
      if (!wasDrag) onTap();
    },
  };
}

export interface VoiceDraftTapHandlers {
  onPressIn: (event: GestureResponderEvent) => void;
  onPressMove: (event: GestureResponderEvent) => void;
  onPress: () => void;
}

export function useVoiceDraftTapToStop(onTap: () => void): VoiceDraftTapHandlers {
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  return useMemo(() => {
    const tracker = createVoiceDraftTapTracker(() => onTapRef.current());
    return {
      onPressIn: (event) => tracker.pressIn(event.nativeEvent.pageX, event.nativeEvent.pageY),
      onPressMove: (event) => tracker.move(event.nativeEvent.pageX, event.nativeEvent.pageY),
      onPress: () => tracker.press(),
    };
  }, []);
}
