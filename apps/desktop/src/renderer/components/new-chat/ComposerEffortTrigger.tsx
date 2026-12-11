import { afterComposerChoice } from './composerChoice';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';

import {
  EffortQuickMenu,
  EFFORT_QUICK_MENU_SURFACE_CLASS,
  type EffortQuickMenuSpeed,
} from './EffortQuickMenu';
import { SpeedIcon } from './SpeedIcon';

export const EFFORT_LONG_PRESS_MS = 200;
export const EFFORT_DRAG_START_PX = 8;
export const EFFORT_SCRUB_COMMIT_MOVE_PX = 4;

export function effortScrubStepPx(stopCount: number): number {
  const lastIndex = Math.max(1, stopCount - 1);
  return Math.max(32, Math.min(48, 160 / lastIndex));
}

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
  hint?: string | null;
  resetAction?: { label: string; onClick: () => void } | null;
  action?: { label: string; onClick: () => void } | null;
}

interface ScrubGesture {
  pointerId: number;
  downX: number;
  downY: number;
  lastX: number;
  active: boolean;
  moved: boolean;
  anchorX: number;
  startIndex: number;
  stepPx: number;
  currentPos: number;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup: (() => void) | null;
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
  confirmedChoice = false,
  onConfirmCurrent,
  onEffortConfirmed,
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
  confirmedChoice?: boolean;
  onConfirmCurrent?: (effort: Effort) => void;
  onEffortConfirmed?: (effort: Effort) => void;
  onOpenPopover?: () => void;
}) {
  const efforts = useMemo(() => orderEffortsForDisplay(rawShortcut.efforts), [rawShortcut.efforts]);
  const shortcut = { ...rawShortcut, efforts };
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [scrubPos, setScrubPos] = useState<number | null>(null);
  const [pendingEffort, setPendingEffort] = useState<{ next: Effort } | null>(null);

  const scrubbingRef = useRef(false);
  const gestureRef = useRef<ScrubGesture | null>(null);
  const suppressNextClickRef = useRef(false);
  const savedBodyStyleRef = useRef<{ cursor: string; userSelect: string } | null>(null);

  const shortcutRef = useRef(shortcut);
  shortcutRef.current = shortcut;
  const onOpenPopoverRef = useRef(onOpenPopover);
  onOpenPopoverRef.current = onOpenPopover;

  const shownEffort = pendingEffort?.next ?? shortcut.effort;

  const restoreBodyStyle = useCallback(() => {
    const saved = savedBodyStyleRef.current;
    if (!saved) return;
    document.body.style.cursor = saved.cursor;
    document.body.style.userSelect = saved.userSelect;
    savedBodyStyleRef.current = null;
  }, []);

  const endGesture = useCallback(() => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    if (gesture.timer !== null) {
      clearTimeout(gesture.timer);
      gesture.timer = null;
    }
    if (gesture.cleanup) {
      const fn = gesture.cleanup;
      gesture.cleanup = null;
      fn();
    }
    gestureRef.current = null;
    scrubbingRef.current = false;
    restoreBodyStyle();
    setScrubPos(null);
  }, [restoreBodyStyle]);

  useEffect(() => {
    if (disabled || shortcut.efforts.length < 2) {
      endGesture();
      if (disabled) setPopoverOpen(false);
    }
  }, [disabled, endGesture, shortcut.efforts.length]);

  useEffect(() => endGesture, [endGesture]);

  const commitEffort = useCallback((next: Effort) => {
    const pending = { next };
    setPendingEffort(pending);
    const drop = () => setPendingEffort((cur) => (cur === pending ? null : cur));
    void Promise.resolve(shortcutRef.current.onEffortChange(next)).then(drop, drop);
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (disabled || event.button !== 0 || event.isPrimary === false) return;
      suppressNextClickRef.current = false;
      const current = shortcutRef.current;
      if (current.efforts.length < 2) return;

      endGesture();

      const lastIndex = current.efforts.length - 1;
      const startIndex = shownEffort !== null
        ? Math.max(0, current.efforts.indexOf(shownEffort))
        : (current.recommended && current.efforts.includes(current.recommended)
            ? current.efforts.indexOf(current.recommended)
            : Math.floor(lastIndex / 2));
      const stepPx = effortScrubStepPx(current.efforts.length);

      const gesture: ScrubGesture = {
        pointerId: event.pointerId,
        downX: event.clientX,
        downY: event.clientY,
        lastX: event.clientX,
        active: false,
        moved: false,
        anchorX: event.clientX,
        startIndex,
        stepPx,
        currentPos: startIndex,
        timer: null,
        cleanup: null,
      };
      gestureRef.current = gesture;

      const clampPos = (clientX: number) => {
        const delta = clientX - gesture.anchorX;
        return Math.min(lastIndex, Math.max(0, gesture.startIndex + delta / gesture.stepPx));
      };

      const activateScrub = (anchorX: number, moved: boolean) => {
        if (gestureRef.current !== gesture || gesture.active) return;
        if (gesture.timer !== null) {
          clearTimeout(gesture.timer);
          gesture.timer = null;
        }
        gesture.active = true;
        gesture.moved = moved;
        gesture.anchorX = anchorX;
        gesture.currentPos = gesture.startIndex;
        scrubbingRef.current = true;
        if (!savedBodyStyleRef.current) {
          savedBodyStyleRef.current = {
            cursor: document.body.style.cursor,
            userSelect: document.body.style.userSelect,
          };
        }
        document.body.style.cursor = 'ew-resize';
        document.body.style.userSelect = 'none';
        setPopoverOpen(true);
        onOpenPopoverRef.current?.();
        setScrubPos(gesture.startIndex);
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (gestureRef.current !== gesture || moveEvent.pointerId !== gesture.pointerId) return;
        gesture.lastX = moveEvent.clientX;

        if (!gesture.active) {
          const dx = moveEvent.clientX - gesture.downX;
          const dy = moveEvent.clientY - gesture.downY;
          if (Math.abs(dx) >= EFFORT_DRAG_START_PX && Math.abs(dx) >= Math.abs(dy)) {
            const compensatedAnchor = gesture.downX + Math.sign(dx) * EFFORT_DRAG_START_PX;
            activateScrub(compensatedAnchor, true);
            moveEvent.preventDefault();
            const nextPos = clampPos(moveEvent.clientX);
            gesture.currentPos = nextPos;
            setScrubPos(nextPos);
          } else if (Math.abs(dy) >= EFFORT_DRAG_START_PX && Math.abs(dy) > Math.abs(dx)) {
            endGesture();
          }
          return;
        }

        moveEvent.preventDefault();
        const delta = moveEvent.clientX - gesture.anchorX;
        if (Math.abs(delta) >= EFFORT_SCRUB_COMMIT_MOVE_PX) {
          gesture.moved = true;
        }
        const nextPos = clampPos(moveEvent.clientX);
        gesture.currentPos = nextPos;
        setScrubPos(nextPos);
      };

      const onUp = (upEvent: PointerEvent) => {
        if (gestureRef.current !== gesture || upEvent.pointerId !== gesture.pointerId) return;
        if (!gesture.active) {
          endGesture();
          return;
        }
        const delta = upEvent.clientX - gesture.anchorX;
        const finalPos = clampPos(upEvent.clientX);
        const finalIndex = Math.round(finalPos);
        const moved = gesture.moved || Math.abs(delta) >= EFFORT_SCRUB_COMMIT_MOVE_PX;
        const targetEffort = shortcutRef.current.efforts[finalIndex];

        suppressNextClickRef.current = true;
        endGesture();

        if (moved) {
          if (targetEffort && (targetEffort !== shownEffort || shortcutRef.current.canCommitCurrent)) {
            commitEffort(targetEffort);
          }
          setPopoverOpen(false);
        }
      };

      const cancelScrub = () => {
        if (gestureRef.current !== gesture) return;
        const wasActive = gesture.active;
        if (wasActive) suppressNextClickRef.current = true;
        endGesture();
        if (wasActive) setPopoverOpen(false);
      };

      const onPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== gesture.pointerId) return;
        cancelScrub();
      };

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== 'Escape' || !gesture.active) return;
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        cancelScrub();
      };

      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onPointerCancel);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('blur', cancelScrub);

      gesture.cleanup = () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onPointerCancel);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', cancelScrub);
      };

      gesture.timer = setTimeout(() => {
        gesture.timer = null;
        activateScrub(gesture.lastX, false);
      }, EFFORT_LONG_PRESS_MS);
    },
    [commitEffort, disabled, endGesture, shownEffort],
  );

  const handlePopoverOpenChange = useCallback(
    (next: boolean) => {
      if (!next && scrubbingRef.current) return;
      setPopoverOpen(next);
      if (next) onOpenPopover?.();
    },
    [onOpenPopover],
  );

  const isScrubbing = scrubPos !== null;
  const previewEffort =
    isScrubbing && shortcut.efforts.length > 0
      ? shortcut.efforts[Math.min(shortcut.efforts.length - 1, Math.max(0, Math.round(scrubPos)))] ?? null
      : null;

  const displayEffort = previewEffort ?? shownEffort;
  const displayLabel =
    displayEffort !== null && displayEffort !== shortcut.effort
      ? (shortcut.compactLabelOf ? shortcut.compactLabelOf(displayEffort) : shortcut.labelOf(displayEffort))
      : shortcut.label;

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
          data-composer-mark="frame"
          data-composer-choice={confirmedChoice && (popoverOpen || isScrubbing) ? '' : undefined}
          data-composer-effort-trigger
          data-scrubbing={isScrubbing ? 'true' : undefined}
          onPointerDown={handlePointerDown}
          onClick={(event) => {
            if (suppressNextClickRef.current && event.detail > 0) {
              suppressNextClickRef.current = false;
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          className={cn(
            'flex h-full shrink-0 touch-none select-none items-center gap-1 rounded-full pr-2.5 pl-1',
            'text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)] data-[state=open]:bg-[var(--surface-hover-soft)]',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)] disabled:opacity-50',
            isScrubbing && 'cursor-ew-resize bg-[var(--surface-hover-soft)]',
            dense ? 'text-12' : 'text-13',
          )}
        >
          {shortcut.kind === 'model' ? engineMarkNode : (
            <span
              aria-hidden="true"
              data-composer-effort-dot=""
              className="font-normal text-[var(--model-trigger-meta)]"
            >·</span>
          )}
          {displayLabel}
          {shortcut.kind === 'model' && triggerFastOn && (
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
          efforts={shortcut.efforts}
          effort={shownEffort}
          recommended={shortcut.recommended}
          recommendedLabel={shortcut.recommendedLabel}
          unselectedLabel={shortcut.unselectedLabel ?? null}
          canCommitCurrent={shortcut.canCommitCurrent}
          labelOf={shortcut.labelOf}
          onConfirmCurrent={onConfirmCurrent}
          onEffortChange={(next) => {
            return afterComposerChoice(shortcut.onEffortChange(next), () => onEffortConfirmed?.(next));
          }}
          speed={shortcut.speed}
          hint={shortcut.hint ?? null}
          resetAction={shortcut.resetAction ?? null}
          action={shortcut.action ? {
            label: shortcut.action.label,
            onClick: () => {
              setPopoverOpen(false);
              shortcut.action?.onClick();
            },
          } : null}
          disabled={disabled}
          externalDragPos={scrubPos}
        />
      </PopoverContent>
    </Popover>
  );
}
