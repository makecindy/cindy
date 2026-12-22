import {
  forwardRef,
  useCallback,
  useEffect,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { VoiceInputState } from '@cindy/voice-input-core';

import { VoiceInputPointerHint } from './VoiceInputPointerHint';

interface VoiceInputPointerHintLayerProps {
  active: boolean;
  state: VoiceInputState;
  className?: string;
  children: ReactNode;
}

export const VoiceInputPointerHintLayer = forwardRef<
  HTMLDivElement,
  VoiceInputPointerHintLayerProps
>(function VoiceInputPointerHintLayer(
  { active, state, className, children },
  ref,
) {
  const [hint, setHint] = useState<{ visible: boolean; x: number; y: number }>(
    { visible: false, x: 0, y: 0 },
  );

  const update = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!active) return;
      setHint({ visible: true, x: event.clientX, y: event.clientY });
    },
    [active],
  );

  const hide = useCallback(() => {
    setHint((current) => (current.visible ? { ...current, visible: false } : current));
  }, []);

  useEffect(() => {
    if (!active) hide();
  }, [active, hide]);

  return (
    <div
      ref={ref}
      className={className}
      onPointerEnter={update}
      onPointerMove={update}
      onPointerLeave={hide}
    >
      {children}
      <VoiceInputPointerHint
        visible={hint.visible && active}
        x={hint.x}
        y={hint.y}
        state={state}
      />
    </div>
  );
});
