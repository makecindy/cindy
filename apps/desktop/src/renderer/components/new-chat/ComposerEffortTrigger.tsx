import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';

import {
  EffortQuickMenu,
  EFFORT_QUICK_MENU_SURFACE_CLASS,
  EFFORT_QUICK_MENU_WIDTH_CLASS,
  type EffortQuickMenuSpeed,
} from './EffortQuickMenu';
import { ModelHarnessPicker } from './ModelHarnessPicker';
import { SpeedIcon } from './SpeedIcon';
import {
  createEffortScrubPosChannel,
  EFFORT_DRAG_START_PX,
  EFFORT_LONG_PRESS_MS,
  EFFORT_SCRUB_COMMIT_MOVE_PX,
  effortScrubStepPx,
  useEffortScrubGesture,
  type EffortScrubOutcome,
  type EffortScrubPosChannel,
} from './useEffortScrubGesture';

export {
  EFFORT_DRAG_START_PX,
  EFFORT_LONG_PRESS_MS,
  EFFORT_SCRUB_COMMIT_MOVE_PX,
  effortScrubStepPx,
};

export interface ComposerEffortShortcut {
  kind: 'model' | 'engine' | 'route';
  label: string;
  title: string;
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended: Effort | null;
  recommendedLabel?: string;
  unselectedLabel?: string | null;
  canCommitCurrent?: boolean;
  labelOf: (effort: Effort) => string;
  compactLabelOf?: (effort: Effort) => string;
  onEffortChange: (effort: Effort) => void | boolean | Promise<void | boolean>;
  speed: EffortQuickMenuSpeed | null;
  harness?: ComponentProps<typeof ModelHarnessPicker>;
  hint?: string | null;
  resetAction?: { label: string; onClick: () => void } | null;
  action?: { label: string; onClick: () => void } | null;
}

export function ComposerEffortTrigger({
  shortcut: rawShortcut,
  ariaLabel,
  menuLabel,
  popoverSide = 'top',
  dense = false,
  disabled = false,
  engineMarkNode,
  triggerFastOn,
  onOpenPopover,
}: {
  shortcut: ComposerEffortShortcut;
  ariaLabel: string;
  menuLabel: string;
  popoverSide?: 'top' | 'bottom' | 'left' | 'right';
  dense?: boolean;
  disabled?: boolean;
  engineMarkNode?: ReactNode;
  triggerFastOn?: boolean | 'ultrafast';
  onOpenPopover?: () => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const dragChannelRef = useRef<EffortScrubPosChannel | null>(null);
  if (dragChannelRef.current === null) {
    dragChannelRef.current = createEffortScrubPosChannel();
  }
  const dragChannel = dragChannelRef.current;

  const onOpenPopoverRef = useRef(onOpenPopover);
  onOpenPopoverRef.current = onOpenPopover;

  const handleScrubStart = useCallback(
    (_anchor: HTMLElement, initialPos: number) => {
      dragChannel.set(initialPos);
      setPopoverOpen(true);
      onOpenPopoverRef.current?.();
    },
    [dragChannel],
  );

  const handleScrubMove = useCallback(
    (pos: number) => {
      dragChannel.set(pos);
    },
    [dragChannel],
  );

  const handleScrubEnd = useCallback(
    (outcome: EffortScrubOutcome) => {
      dragChannel.set(null);
      if (outcome !== 'idle') setPopoverOpen(false);
    },
    [dragChannel],
  );

  const {
    orderedEfforts,
    isScrubbing,
    scrubbingRef,
    shownEffort,
    displayEffort,
    handlePointerDown,
    consumeSuppressedClick,
    resetPendingEffort,
  } = useEffortScrubGesture({
    efforts: rawShortcut.efforts,
    effort: rawShortcut.effort,
    recommended: rawShortcut.recommended,
    canCommitCurrent: rawShortcut.canCommitCurrent,
    disabled,
    onEffortChange: rawShortcut.onEffortChange,
    onScrubStart: handleScrubStart,
    onScrubMove: handleScrubMove,
    onScrubEnd: handleScrubEnd,
  });

  useEffect(() => {
    if (disabled) setPopoverOpen(false);
  }, [disabled]);

  const handlePopoverOpenChange = useCallback(
    (next: boolean) => {
      if (!next && scrubbingRef.current) return;
      setPopoverOpen(next);
      if (next) onOpenPopover?.();
    },
    [onOpenPopover, scrubbingRef],
  );

  const displayLabel =
    displayEffort !== null && displayEffort !== rawShortcut.effort
      ? (rawShortcut.compactLabelOf ? rawShortcut.compactLabelOf(displayEffort) : rawShortcut.labelOf(displayEffort))
      : rawShortcut.label;

  return (
    <Popover
      modal={false}
      open={popoverOpen}
      onOpenChange={handlePopoverOpenChange}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          title={ariaLabel}
          data-composer-effort-trigger
          data-scrubbing={isScrubbing ? 'true' : undefined}
          onPointerDown={handlePointerDown}
          onClick={(event) => {
            consumeSuppressedClick(event);
          }}
          className={cn(
            'flex h-full shrink-0 touch-none select-none items-center gap-1 rounded-full pr-2.5 pl-1',
            'text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)] data-[state=open]:bg-[var(--surface-hover-soft)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)] disabled:opacity-50',
            isScrubbing && 'cursor-ew-resize bg-[var(--surface-hover-soft)]',
            dense ? 'text-12' : 'text-13',
          )}
        >
          {rawShortcut.kind === 'model' ? engineMarkNode : (
            <span aria-hidden="true" className="font-normal text-[var(--model-trigger-meta)]">·</span>
          )}
          {displayLabel}
          {rawShortcut.kind === 'model' && triggerFastOn && (
            <SpeedIcon
              mode={triggerFastOn}
              size={dense ? 12 : 13}
              className="ml-0.5 shrink-0 text-[var(--composer-pill-icon)]"
            />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side={popoverSide}
        align="end"
        sideOffset={8}
        aria-label={menuLabel}
        className={EFFORT_QUICK_MENU_SURFACE_CLASS}
        onOpenAutoFocus={(event) => {
          if (scrubbingRef.current) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (scrubbingRef.current) event.preventDefault();
        }}
      >
        <EffortQuickMenu
          key={rawShortcut.harness?.value ?? rawShortcut.kind}
          efforts={orderedEfforts}
          effort={shownEffort}
          recommended={rawShortcut.recommended}
          recommendedLabel={rawShortcut.recommendedLabel}
          unselectedLabel={rawShortcut.unselectedLabel ?? null}
          canCommitCurrent={rawShortcut.canCommitCurrent}
          labelOf={rawShortcut.labelOf}
          onEffortChange={rawShortcut.onEffortChange}
          speed={rawShortcut.speed}
          hint={rawShortcut.hint ?? null}
          resetAction={rawShortcut.resetAction ?? null}
          action={rawShortcut.action ? {
            label: rawShortcut.action.label,
            onClick: () => {
              setPopoverOpen(false);
              rawShortcut.action?.onClick();
            },
          } : null}
          disabled={disabled}
          externalDragChannel={dragChannel}
        />
        {rawShortcut.harness && (
          <div className={cn(EFFORT_QUICK_MENU_WIDTH_CLASS, 'max-w-full',
            (orderedEfforts.length > 1 || rawShortcut.speed) && 'mt-2.5 border-t border-[var(--model-dropdown-border)]')}>
            <ModelHarnessPicker
              {...rawShortcut.harness}
              disabled={disabled}
              onChange={(engine) => {
                resetPendingEffort();
                rawShortcut.harness?.onChange(engine);
              }}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
