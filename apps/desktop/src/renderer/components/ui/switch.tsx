import * as React from 'react';
import * as SwitchPrimitives from '@radix-ui/react-switch';

import { cn } from '@/lib/utils';
import './switch.css';

const THUMB_SIZE = 16;
const HOVER_WIDTH = 17;
const PRESS_WIDTH = 18;
const PRESS_HEIGHT = 14;
const DRAG_THRESHOLD = 5;
const OUTWARD_DRAG_THRESHOLD = 12;

type SuppressClickState = {
  clear: () => void;
  shouldSuppress: (event: React.MouseEvent<HTMLButtonElement>) => boolean;
};

type Gesture = {
  id: number;
  button: HTMLButtonElement;
  startX: number;
  originX: number;
  scale: number;
  maxX: number;
  x: number;
  dragging: boolean;
};

const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(
  (
    {
      className,
      disabled,
      onClick,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onPointerEnter,
      onPointerLeave,
      onKeyDown,
      onKeyUp,
      onBlur,
      ...props
    },
    ref,
  ) => {
    const thumbRef = React.useRef<HTMLSpanElement>(null);
    const gesture = React.useRef<Gesture | null>(null);
    const suppressPointerClick = React.useRef<SuppressClickState | null>(null);
    const lostCaptureRecovery = React.useRef<(() => void) | null>(null);
    const committingDragClick = React.useRef(false);
    const disabledRef = React.useRef(Boolean(disabled));
    disabledRef.current = Boolean(disabled);
    const [hovered, setHovered] = React.useState(false);
    const [pressed, setPressed] = React.useState(false);
    const [dragX, setDragX] = React.useState<number | null>(null);

    const clearLostCaptureRecovery = () => {
      lostCaptureRecovery.current?.();
      lostCaptureRecovery.current = null;
    };
    const clearClickSuppression = () => {
      const current = suppressPointerClick.current;
      suppressPointerClick.current = null;
      current?.clear();
    };
    const suppressGestureClick = (
      button: HTMLButtonElement,
      options: { pointerId?: number; expireAfterTurn?: boolean; maxWaitMs?: number } = {},
    ) => {
      clearClickSuppression();
      const doc = button.ownerDocument;
      const win = doc.defaultView;
      const { pointerId, expireAfterTurn = false, maxWaitMs } = options;
      let released = expireAfterTurn || maxWaitMs !== undefined;
      let turnTimer: number | null = null;
      let maxTimer: number | null = null;
      const scheduleTurnClear = () => {
        if (turnTimer === null && win) {
          turnTimer = win.setTimeout(clearClickSuppression, 0);
        }
      };
      const onPointerEnd = (event: PointerEvent) => {
        if (pointerId !== undefined && event.pointerId !== pointerId) return;
        released = true;
        scheduleTurnClear();
      };
      const onWindowBlur = () => {
        scheduleTurnClear();
      };
      doc.addEventListener('pointerdown', clearClickSuppression, {
        capture: true,
        once: true,
      });
      if (expireAfterTurn) {
        scheduleTurnClear();
      } else {
        doc.addEventListener('pointerup', onPointerEnd, true);
        doc.addEventListener('pointercancel', onPointerEnd, true);
        win?.addEventListener('blur', onWindowBlur);
        if (maxWaitMs !== undefined && win) {
          maxTimer = win.setTimeout(clearClickSuppression, maxWaitMs);
        }
      }
      suppressPointerClick.current = {
        clear: () => {
          doc.removeEventListener('pointerdown', clearClickSuppression, true);
          doc.removeEventListener('pointerup', onPointerEnd, true);
          doc.removeEventListener('pointercancel', onPointerEnd, true);
          win?.removeEventListener('blur', onWindowBlur);
          if (turnTimer !== null && win) win.clearTimeout(turnTimer);
          if (maxTimer !== null && win) win.clearTimeout(maxTimer);
        },
        shouldSuppress: (event) => released || event.detail > 0,
      };
    };
    const commitDragTarget = (button: HTMLButtonElement, x: number, maxX: number) => {
      suppressGestureClick(button, { expireAfterTurn: true });
      const next = x > maxX / 2;
      if (!disabledRef.current && next !== (button.dataset.state === 'checked')) {
        committingDragClick.current = true;
        try {
          button.click();
        } finally {
          committingDragClick.current = false;
        }
      }
    };
    const armLostCaptureReleaseRecovery = (active: Gesture) => {
      clearLostCaptureRecovery();
      const doc = active.button.ownerDocument;
      const win = doc.defaultView;
      const onRelease = (releaseEvent: PointerEvent) => {
        if (releaseEvent.pointerId !== active.id) return;
        clearLostCaptureRecovery();
        if (!releaseEvent.defaultPrevented) {
          commitDragTarget(active.button, active.x, active.maxX);
        }
      };
      const onAbort = () => clearLostCaptureRecovery();
      doc.addEventListener('pointerup', onRelease, true);
      doc.addEventListener('pointerdown', onAbort, { capture: true, once: true });
      doc.addEventListener('pointercancel', onAbort, { capture: true, once: true });
      const timer = win ? win.setTimeout(clearLostCaptureRecovery, 50) : null;
      lostCaptureRecovery.current = () => {
        doc.removeEventListener('pointerup', onRelease, true);
        doc.removeEventListener('pointerdown', onAbort, true);
        doc.removeEventListener('pointercancel', onAbort, true);
        if (timer !== null && win) win.clearTimeout(timer);
      };
    };
    const releaseCapture = () => {
      const active = gesture.current;
      gesture.current = null;
      if (active?.button.hasPointerCapture(active.id)) {
        active.button.releasePointerCapture(active.id);
      }
    };
    const cancel = (
      suppressPendingClick = true,
      options?: { expireAfterTurn?: boolean; maxWaitMs?: number },
    ) => {
      clearLostCaptureRecovery();
      const active = gesture.current;
      if (active && (suppressPendingClick || active.dragging)) {
        suppressGestureClick(active.button, {
          pointerId: active.id,
          ...options,
        });
      }
      releaseCapture();
      setPressed(false);
      setDragX(null);
    };
    React.useEffect(() => {
      if (disabled) {
        cancel();
        setHovered(false);
      }
    }, [disabled]);
    React.useEffect(
      () => () => {
        clearLostCaptureRecovery();
        releaseCapture();
        clearClickSuppression();
      },
      [],
    );

    const thumbWidth =
      !disabled && pressed ? PRESS_WIDTH : !disabled && hovered ? HOVER_WIDTH : THUMB_SIZE;
    const thumbHeight = !disabled && pressed ? PRESS_HEIGHT : THUMB_SIZE;
    const thumbStyle = {
      '--switch-thumb-width': `${thumbWidth / THUMB_SIZE}rem`,
      '--switch-thumb-height': `${thumbHeight / THUMB_SIZE}rem`,
      ...(dragX !== null && !disabled ? { '--switch-drag-x': `${dragX}px` } : {}),
    } as React.CSSProperties;

    return (
      <SwitchPrimitives.Root
        {...props}
        ref={ref}
        disabled={disabled}
        className={cn(
          'cindy-switch peer relative inline-flex h-5 w-9 shrink-0 cursor-pointer touch-pan-y select-none items-center rounded-full border-2 border-transparent transition-colors',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
          'disabled:cursor-not-allowed disabled:opacity-[var(--switch-disabled-opacity)]',
          'data-[state=checked]:bg-[var(--switch-track-on)] data-[state=unchecked]:bg-[var(--switch-track-off)]',
          className,
        )}
        onClick={(event) => {
          const suppression = suppressPointerClick.current;
          if (suppression && !committingDragClick.current) {
            clearLostCaptureRecovery();
            clearClickSuppression();
            if (suppression.shouldSuppress(event)) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
          }
          onClick?.(event);
        }}
        onPointerEnter={(event) => {
          onPointerEnter?.(event);
          if (!event.defaultPrevented && !disabled && event.pointerType === 'mouse')
            setHovered(true);
        }}
        onPointerLeave={(event) => {
          onPointerLeave?.(event);
          setHovered(false);
        }}
        onPointerDown={(event) => {
          onPointerDown?.(event);
          if (
            event.defaultPrevented ||
            disabled ||
            event.button !== 0 ||
            !event.isPrimary ||
            gesture.current
          )
            return;
          const button = event.currentTarget;
          const thumb = thumbRef.current;
          if (!thumb) return;
          const bounds = button.getBoundingClientRect();
          const scale = bounds.width / button.offsetWidth || 1;
          const rem = parseFloat(getComputedStyle(button.ownerDocument.documentElement).fontSize);
          const maxX = Math.max(0, button.clientWidth - (PRESS_WIDTH / THUMB_SIZE) * rem);
          const originX = Math.max(
            0,
            Math.min(
              maxX,
              (thumb.getBoundingClientRect().left - bounds.left) / scale - button.clientLeft,
            ),
          );
          clearLostCaptureRecovery();
          clearClickSuppression();
          gesture.current = {
            id: event.pointerId,
            button,
            startX: event.clientX,
            originX,
            scale,
            maxX,
            x: originX,
            dragging: false,
          };
          button.setPointerCapture(event.pointerId);
          setPressed(true);
        }}
        onPointerMove={(event) => {
          onPointerMove?.(event);
          const active = gesture.current;
          if (event.defaultPrevented || !active || active.id !== event.pointerId) return;
          const delta = (event.clientX - active.startX) / active.scale;
          const nextX = Math.max(0, Math.min(active.maxX, active.originX + delta));
          if (
            !active.dragging &&
            Math.abs(nextX - active.originX) < DRAG_THRESHOLD &&
            Math.abs(delta) < OUTWARD_DRAG_THRESHOLD
          )
            return;
          active.dragging = true;
          active.x = nextX;
          setDragX(active.x);
        }}
        onPointerUp={(event) => {
          onPointerUp?.(event);
          const active = gesture.current;
          if (!active || active.id !== event.pointerId) return;
          clearLostCaptureRecovery();
          releaseCapture();
          setPressed(false);
          setDragX(null);
          if (event.pointerType !== 'mouse') setHovered(false);
          if (active.dragging) {
            if (!event.defaultPrevented) {
              commitDragTarget(active.button, active.x, active.maxX);
            } else {
              suppressGestureClick(active.button, { expireAfterTurn: true });
            }
          }
        }}
        onPointerCancel={(event) => {
          onPointerCancel?.(event);
          if (gesture.current?.id === event.pointerId) {
            cancel(true, { expireAfterTurn: true });
            setHovered(false);
          }
        }}
        onLostPointerCapture={(event) => {
          onLostPointerCapture?.(event);
          const active = gesture.current;
          if (!active || active.id !== event.pointerId) return;
          if (!active.dragging) {
            cancel(false);
            return;
          }
          const recoverOnRelease = event.buttons === 0;
          cancel(true, recoverOnRelease ? { maxWaitMs: 50 } : undefined);
          if (recoverOnRelease) armLostCaptureReleaseRecovery(active);
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented || disabled) return;
          if (event.key === ' ' || event.key === 'Enter') {
            if (!event.repeat) clearClickSuppression();
            setPressed(true);
          }
          if (event.key === 'Escape') cancel();
        }}
        onKeyUp={(event) => {
          onKeyUp?.(event);
          if (event.key === ' ' || event.key === 'Enter') setPressed(false);
        }}
        onBlur={(event) => {
          onBlur?.(event);
          cancel(false);
        }}
      >
        <SwitchPrimitives.Thumb
          ref={thumbRef}
          style={thumbStyle}
          data-dragging={dragX !== null && !disabled ? '' : undefined}
          className={cn(
            'cindy-switch-thumb pointer-events-none block shrink-0 rounded-full ring-0',
            'data-[disabled]:opacity-[var(--switch-disabled-thumb-opacity)]',
            'data-[state=checked]:bg-[var(--switch-thumb-on)] data-[state=unchecked]:bg-[var(--switch-thumb-off)]',
          )}
        />
      </SwitchPrimitives.Root>
    );
  },
);
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
