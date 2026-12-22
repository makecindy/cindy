import { useCallback, useRef } from 'react';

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
