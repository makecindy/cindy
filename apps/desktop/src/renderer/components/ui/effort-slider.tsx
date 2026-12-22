import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
import { useTranslation } from 'react-i18next';

import './slider.css';

import { cn } from '@/lib/utils';
import type { Effort } from '@/lib/userPreferences.types';
import { effortTierColor, effortTierColorAt } from '@/themes/effortTierColors';

export function EffortSlider({
  stops: suppliedStops,
  value,
  recommended,
  unselectedLabel = null,
  canCommitCurrent = false,
  labelOf,
  onChange,
  disabled = false,
  showBubble = true,
  endLabels = 'dragging',
  onPreviewChange,
  externalDragPos = null,
  className,
}: {
  stops: readonly Effort[];
  value: Effort | null;
  recommended?: Effort | null;
  unselectedLabel?: string | null;
  canCommitCurrent?: boolean;
  labelOf: (effort: Effort) => string;
  onChange: (effort: Effort) => void;
  disabled?: boolean;
  showBubble?: boolean;
  endLabels?: 'dragging' | 'always';
  onPreviewChange?: (effort: Effort | null) => void;
  externalDragPos?: number | null;
  className?: string;
}) {
  const { t } = useTranslation();
  const stops = useMemo(() => orderEffortsForDisplay(suppliedStops), [suppliedStops]);
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const pointerIdRef = useRef<number | null>(null);

  const stopsKey = stops.join(',');
  useEffect(() => {
    setDragging(false);
    draggingRef.current = false;
    pointerIdRef.current = null;
    setDragPos(null);
  }, [stopsKey]);

  const lastIndex = Math.max(0, stops.length - 1);
  const resolvedValueIndex = value ? stops.indexOf(value) : -1;
  const hasSelectedValue = resolvedValueIndex >= 0;
  const fallbackIndex =
    recommended && stops.includes(recommended) ? stops.indexOf(recommended) : Math.floor(lastIndex / 2);
  const valueIndex = hasSelectedValue ? resolvedValueIndex : fallbackIndex;
  const externalActive = !disabled && externalDragPos !== null && externalDragPos !== undefined;
  const clampedExternalPos = externalActive
    ? Math.min(lastIndex, Math.max(0, externalDragPos))
    : null;
  const effectiveDragPos = dragPos ?? clampedExternalPos;
  const effectiveDragging = dragging || externalActive;
  const isUnselected = !hasSelectedValue && effectiveDragPos === null;
  const activeIndex = effectiveDragPos === null ? valueIndex : Math.round(effectiveDragPos);
  const activeStop = stops[Math.min(lastIndex, Math.max(0, activeIndex))] ?? stops[0];
  const position = effectiveDragPos ?? valueIndex;
  const percent = lastIndex > 0 ? (position / lastIndex) * 100 : 0;
  const color =
    effectiveDragPos === null ? effortTierColor(activeStop) : effortTierColorAt(stops, effectiveDragPos);
  const previewStop = effectiveDragPos === null ? null : (activeStop ?? null);
  const previewRef = useRef(onPreviewChange);
  previewRef.current = onPreviewChange;
  useEffect(() => {
    previewRef.current?.(previewStop);
  }, [previewStop]);

  const positionFromEvent = useCallback(
    (clientX: number): number => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return valueIndex;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      return ratio * lastIndex;
    },
    [lastIndex, valueIndex],
  );

  const commit = useCallback(
    (index: number, explicitlyConfirmed = false) => {
      const next = stops[Math.min(lastIndex, Math.max(0, index))];
      if (next && (next !== value || (explicitlyConfirmed && canCommitCurrent))) onChange(next);
    },
    [canCommitCurrent, lastIndex, onChange, stops, value],
  );

  useEffect(() => {
    if (!dragging) return;
    const savedCursor = document.body.style.cursor;
    const savedUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerIdRef.current || disabled) return;
      draggingRef.current = true;
      setDragPos(positionFromEvent(event.clientX));
    };
    const onUp = (event: PointerEvent) => {
      if (event.pointerId !== pointerIdRef.current) return;
      const index = Math.round(positionFromEvent(event.clientX));
      setDragging(false);
      draggingRef.current = false;
      if (!disabled) commit(index, true);
      setDragPos(null);
    };
    const onCancel = (event?: PointerEvent | Event) => {
      if (event && 'pointerId' in event && event.pointerId !== pointerIdRef.current) return;
      setDragging(false);
      draggingRef.current = false;
      setDragPos(null);
    };
    const onKeyDownCancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      onCancel();
    };
    if (disabled) onCancel();
    window.addEventListener('blur', onCancel);
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    document.addEventListener('keydown', onKeyDownCancel, true);
    return () => {
      document.body.style.cursor = savedCursor;
      document.body.style.userSelect = savedUserSelect;
      window.removeEventListener('blur', onCancel);
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      document.removeEventListener('keydown', onKeyDownCancel, true);
    };
  }, [commit, disabled, dragging, positionFromEvent]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0 || event.isPrimary === false) return;
    pointerIdRef.current = event.pointerId;
    event.currentTarget.focus();
    event.preventDefault();
    setDragging(true);
    draggingRef.current = false;
    setDragPos(Math.round(positionFromEvent(event.clientX)));
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    if ((!hasSelectedValue || canCommitCurrent) && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
      commit(valueIndex, true);
      return;
    }
    const delta =
      event.key === 'ArrowRight' || event.key === 'ArrowUp'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowDown'
          ? -1
          : event.key === 'Home'
            ? -lastIndex
            : event.key === 'End'
              ? lastIndex
              : 0;
    if (delta === 0) return;
    event.preventDefault();
    event.stopPropagation();
    commit(Math.min(lastIndex, Math.max(0, valueIndex + delta)));
  };

  const live = (dragging && draggingRef.current) || externalActive;
  const transition = live
    ? 'none'
    : 'left var(--motion-base) var(--motion-ease-out), width var(--motion-fast) var(--motion-ease-out), background-color var(--motion-base) var(--motion-ease-out)';

  const bubbleContent = (
    <>
      <span
        aria-hidden
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: effortTierColor(activeStop) }}
      />
      <span>{activeStop ? labelOf(activeStop) : ''}</span>
      {recommended && activeStop === recommended && (
        <span className="opacity-70">· {t('newChat.modelSelector.unified.recommended')}</span>
      )}
    </>
  );

  return (
    <div
      className={cn('group/effort relative min-w-0 flex-1 pl-1.5 pr-2.5', disabled && 'opacity-50', className)}
    >
      <div
        ref={trackRef}
        role="slider"
        data-dragging={effectiveDragging || undefined}
        tabIndex={disabled ? -1 : 0}
        aria-label={t('newChat.modelSelector.effortLabel')}
        aria-valuemin={0}
        aria-valuemax={lastIndex}
        aria-valuenow={isUnselected ? undefined : activeIndex}
        aria-valuetext={isUnselected ? (unselectedLabel ?? undefined) : (activeStop ? labelOf(activeStop) : undefined)}
        aria-disabled={disabled}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        className={cn(
          'cindy-effort-slider relative flex h-[38px] touch-none items-center',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        )}
      >
        <div className="absolute inset-x-0 h-3 rounded-full bg-[var(--slider-track)]" />
        <div
          data-effort-fill
          className="absolute left-0 z-[1] h-3 rounded-full"
          style={{ width: isUnselected ? '0%' : `${percent}%`, backgroundColor: color, transition }}
        />
        {stops.map((stop, index) =>
          index === 0 || index === lastIndex ? null : (
            <div
              key={stop}
              aria-hidden
              className="absolute z-[2] h-[5px] w-[5px] -translate-x-1/2 rounded-full"
              style={{
                left: `${(index / lastIndex) * 100}%`,
                backgroundColor: 'color-mix(in srgb, var(--model-dropdown-bg) 65%, transparent)',
              }}
            />
          ),
        )}
        <div
          data-effort-thumb
          data-unselected={isUnselected ? 'true' : undefined}
          className={cn(
            'absolute z-[3] -translate-x-1/2 rounded-full border-[2.5px]',
            isUnselected ? 'border-[var(--text-tertiary)]' : 'border-[var(--model-dropdown-bg)]',
          )}
          style={{
            left: `${percent}%`,
            backgroundColor: isUnselected ? 'var(--model-dropdown-bg)' : color,
            boxShadow: isUnselected ? 'none' : `0 0 0 4px color-mix(in srgb, ${color} 22%, transparent)`,
            transition: `${live ? '' : 'left var(--motion-base) var(--motion-ease-out), background-color var(--motion-base) var(--motion-ease-out), '}width var(--motion-fast) var(--motion-ease-out), height var(--motion-fast) var(--motion-ease-out), box-shadow var(--motion-fast) var(--motion-ease-out)`,
          }}
        >
          {showBubble && (
            <div
              className={cn(
                'pointer-events-none absolute bottom-[calc(100%-2px)] left-1/2 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 py-1',
                'bg-[var(--tooltip-bg)] text-11 text-[var(--tooltip-text)] opacity-0 transition-opacity duration-100',
                'group-hover/effort:opacity-100',
                effectiveDragging && 'opacity-100',
              )}
            >
              {bubbleContent}
            </div>
          )}
        </div>
      </div>
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-x-1 -bottom-0.5 flex justify-between text-10 text-[var(--text-tertiary)]',
          'transition-opacity duration-150',
          effectiveDragging || endLabels === 'always' ? 'opacity-100' : 'opacity-0',
        )}
      >
        <span>{t('newChat.modelSelector.unified.effortEndFast')}</span>
        <span>{t('newChat.modelSelector.unified.effortEndSmart')}</span>
      </div>
    </div>
  );
}
