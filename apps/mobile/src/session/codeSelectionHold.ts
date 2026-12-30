import { useEffect, useMemo, useState } from 'react';
import { useMessageHistoryActive } from './messageHistoryActivity';

const FOCUS_AFTER_TOUCH_MS = 300;

interface NativeTouch {
  readonly nativeEvent: { readonly touches: readonly unknown[] };
}

function createSelectionTracker(setHeld: (held: boolean) => void) {
  let touching = false;
  let focused = false;
  let focusWait: ReturnType<typeof setTimeout> | undefined;
  const cancelFocusWait = () => {
    clearTimeout(focusWait);
    focusWait = undefined;
  };
  const settle = () => {
    cancelFocusWait();
    setHeld(touching || focused);
  };
  return {
    cancelFocusWait,
    release: () => {
      touching = focused = false;
      settle();
    },
    handlers: {
      onTouchStart: () => {
        touching = true;
        settle();
      },
      onTouchEnd: ({ nativeEvent: { touches } }: NativeTouch) => {
        touching = touches.length > 0;
        cancelFocusWait();
        focusWait = setTimeout(settle, FOCUS_AFTER_TOUCH_MS);
      },
      onTouchCancel: ({ nativeEvent: { touches } }: NativeTouch) => {
        touching = touches.length > 0;
        settle();
      },
      onFocus: () => {
        focused = true;
        settle();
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
  const { cancelFocusWait, handlers, release } = useMemo(() => createSelectionTracker(setHeld), []);
  useEffect(() => cancelFocusWait, [cancelFocusWait]);
  return { held, handlers, release };
}

export function SelectionHoldGuard({ onLost, selectable }: { onLost: () => void; selectable: boolean }) {
  const active = useMessageHistoryActive();
  const kept = active && selectable;
  useEffect(() => { if (!kept) onLost(); }, [kept, onLost]);
  return null;
}
