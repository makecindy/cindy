import { useEffect, useRef } from 'react';

import { cn } from '@/lib/utils';
import { setSlotElement } from './store';

export interface InteractionPromptSlotProps {
  className?: string;
}

export function InteractionPromptSlot({ className }: InteractionPromptSlotProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSlotElement(ref.current);
    return () => {
      setSlotElement(null);
    };
  }, []);

  return (
    <div
      ref={ref}
      className={cn(
        'mx-auto w-full max-w-[914px] px-4',
        className,
      )}
    />
  );
}
