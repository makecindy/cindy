import { useCallback, useRef } from 'react';

/**
 * 色相滑条的拖动手势。拖动时每一步都把色相换算成固定饱和度的颜色;取消(窗口失焦 / pointercancel)时
 * 共享 Slider 会先发 onValueCancel、再把按下前的色相回放给 onValueChange。回放只含色相,
 * 当作一次选色会把用户原来的灰色等低饱和颜色"洗"成鲜艳色,所以取消时要还原按下前的完整选择
 * (自定义色或预设),并忽略随后那次回放。
 */
export function useHueDrag(choice: string, pick: (next: string) => void, hueToColor: (hue: number) => string) {
  const startChoice = useRef(choice);
  const canceled = useRef(false);
  const onPointerDown = useCallback(() => {
    startChoice.current = choice;
  }, [choice]);
  const onValueCancel = useCallback(() => {
    canceled.current = true;
    pick(startChoice.current);
  }, [pick]);
  const onValueChange = useCallback(
    ([hue]: number[]) => {
      if (canceled.current) {
        canceled.current = false;
        return;
      }
      pick(hueToColor(hue));
    },
    [pick, hueToColor],
  );
  return { onPointerDown, onValueCancel, onValueChange };
}
