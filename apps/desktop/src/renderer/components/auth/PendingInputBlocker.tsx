import { useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

import { useExclusiveLayer } from './exclusiveLayer';

export function PendingInputBlocker({ testId }: { testId: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useExclusiveLayer(containerRef);

  const keepFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      containerRef.current?.focus();
    }
  };

  return createPortal(
    <div
      data-testid={testId}
      aria-busy
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={keepFocus}
      onMouseDown={(event) => event.currentTarget.focus()}
      className="fixed inset-0 outline-none"
      style={{ background: 'transparent', zIndex: Z_INDEX_LAYERS['blocking-gate'], pointerEvents: 'auto' }}
    />,
    document.body,
  );
}
