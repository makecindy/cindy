import * as React from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';

import type { SwipeIndicatorState } from '../../../shared/navigationGestures';
import { cn } from '@/lib/utils';

export interface SwipeNavigationIndicatorProps {
  state: SwipeIndicatorState | null;
  scope?: 'window' | 'local';
}

const SLIDE_OFFSET_PX = 32;

export function SwipeNavigationIndicator({
  state,
  scope = 'window',
}: SwipeNavigationIndicatorProps): React.ReactElement | null {
  if (!state || state.progress <= 0) return null;

  const isBack = state.direction === 'back';
  const progress = Math.max(0, Math.min(1, state.progress));
  const translateX = isBack
    ? -(1 - progress) * SLIDE_OFFSET_PX
    : (1 - progress) * SLIDE_OFFSET_PX;
  const opacity = Math.max(0.2, Math.min(1, progress * 1.15));
  const scale = state.ready ? 1.06 : 0.92 + progress * 0.08;

  return (
    <div
      aria-hidden="true"
      data-testid={
        scope === 'window'
          ? 'swipe-navigation-indicator'
          : 'browser-swipe-navigation-indicator'
      }
      data-direction={state.direction}
      data-ready={state.ready ? 'true' : 'false'}
      className={cn(
        'pointer-events-none select-none top-1/2 -translate-y-1/2',
        scope === 'window' ? 'fixed z-float' : 'absolute z-raised',
        isBack ? 'left-3' : 'right-3',
      )}
    >
      <div
        className={cn(
          'flex h-9 w-9 items-center justify-center rounded-full border transition-colors',
          'shadow-[shadow:var(--shadow-menu)]',
          state.ready
            ? 'border-transparent bg-[var(--tooltip-bg)] text-[var(--tooltip-text)]'
            : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)]',
        )}
        style={{
          transform: `translate3d(${translateX.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`,
          opacity,
        }}
      >
        {isBack ? (
          <ArrowLeft size={16} strokeWidth={2} />
        ) : (
          <ArrowRight size={16} strokeWidth={2} />
        )}
      </div>
    </div>
  );
}
