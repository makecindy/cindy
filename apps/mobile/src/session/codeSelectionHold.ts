import { useEffect, useMemo, useState } from 'react';
import { useMessageHistoryActive } from './messageHistoryActivity';

const LONG_PRESS_MIN_MS = 350;
const MULTI_TAP_MAX_GAP_MS = 300;

interface NativeTouch {
  readonly nativeEvent: { readonly timestamp: number; readonly touches: readonly unknown[] };
}

function createSelectionTracker(setHeld: (held: boolean) => void) {
  let touching = false;
  let focused = false;
  let maySelect = false;
  let startedAt = 0;
  let tappedAt = -Infinity;
  const settle = () => {
    maySelect &&= touching || focused;
    setHeld(touching || maySelect);
  };
  const finishTouch = ({ nativeEvent: { timestamp, touches } }: NativeTouch) => {
    touching = touches.length > 0;
    maySelect ||= timestamp - startedAt >= LONG_PRESS_MIN_MS;
    settle();
  };
  return {
    release: () => {
      touching = focused = maySelect = false;
      settle();
    },
    handlers: {
      onTouchStart: ({ nativeEvent: { timestamp } }: NativeTouch) => {
        if (touching) return;
        touching = true;
        startedAt = timestamp;
        maySelect ||= timestamp - tappedAt <= MULTI_TAP_MAX_GAP_MS;
        settle();
      },
      onTouchEnd: (event: NativeTouch) => {
        tappedAt = event.nativeEvent.timestamp;
        finishTouch(event);
      },
      onTouchCancel: finishTouch,
      onFocus: () => {
        focused = true;
        maySelect ||= touching;
      },
      onBlur: () => {
        focused = false;
        settle();
      },
    },
  };
}

export function useSelectionHold() {
  const [held, setHeld] = useState(false);
  const { handlers, release } = useMemo(() => createSelectionTracker(setHeld), []);
  return { held, handlers, release };
}

export function SelectionHoldGuard({ onLost, selectable }: { onLost: () => void; selectable: boolean }) {
  const active = useMessageHistoryActive();
  const kept = active && selectable;
  useEffect(() => { if (!kept) onLost(); }, [kept, onLost]);
  return null;
}
