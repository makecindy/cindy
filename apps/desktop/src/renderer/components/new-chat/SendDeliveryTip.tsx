import { ArrowUpDown } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type CSSProperties,
  type ReactElement,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import type { ComposerFollowUpBehavior } from '@/hooks/useComposerFollowUpPreference';
import { hasComposerModifier } from '@/voice-input/composerShortcut';

import './SendDeliveryTip.css';

const HOVER_OPEN_MS = 500;
const HOVER_CLOSE_MS = 150;
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;
const NOW_DEFAULT_NOTE_MS = 1600;

type Row = 'default' | 'alternate' | 'third';
type OpenReason = 'hover' | 'focus' | 'pinned';

export interface SendDeliveryTipProps {
  enabled: boolean;
  defaultMode: ComposerFollowUpBehavior;
  disabledMode?: ComposerFollowUpBehavior;
  modifierSendsAlternate: boolean;
  defaultSendsWithEnter?: boolean;
  platform: string | undefined;
  onSend: (mode: ComposerFollowUpBehavior) => void;
  onDefaultChange: (mode: ComposerFollowUpBehavior) => void;
  onAlternatePreviewChange: (active: boolean) => void;
  children: ReactElement;
}

function isFocusVisible(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  try {
    return target.matches(':focus-visible');
  } catch {
    return true;
  }
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function SendDeliveryTip({
  enabled,
  defaultMode,
  disabledMode,
  modifierSendsAlternate,
  defaultSendsWithEnter = modifierSendsAlternate,
  platform,
  onSend,
  onDefaultChange,
  onAlternatePreviewChange,
  children,
}: SendDeliveryTipProps) {
  const { t } = useTranslation();
  const deliveryModes: readonly ComposerFollowUpBehavior[] = ['auto', 'queue', 'steer'];
  const quickAlternate = (mode: ComposerFollowUpBehavior): ComposerFollowUpBehavior =>
    mode === 'queue' ? 'steer' : 'queue';
  const alternateMode: ComposerFollowUpBehavior = quickAlternate(defaultMode);
  const thirdMode: ComposerFollowUpBehavior =
    deliveryModes.find((mode) => mode !== defaultMode && mode !== alternateMode) ?? 'auto';
  const cycleNextDefault = (mode: ComposerFollowUpBehavior): ComposerFollowUpBehavior =>
    mode === 'auto' ? 'queue' : mode === 'queue' ? 'steer' : 'auto';
  const nextDefaultMode = cycleNextDefault(defaultMode);

  const focusMode = defaultMode === disabledMode ? alternateMode : defaultMode;

  const [openReason, setOpenReason] = useState<OpenReason | null>(null);
  const [touch, setTouch] = useState(false);
  const [anchorHovered, setAnchorHovered] = useState(false);
  const [pointerRow, setPointerRow] = useState<Row | null>(null);
  const [focusRow, setFocusRow] = useState<Row | null>(null);
  const [modifierHeld, setModifierHeld] = useState(false);
  const [swapHot, setSwapHot] = useState(false);
  const [nowDefault, setNowDefault] = useState(false);
  const [swapTurns, setSwapTurns] = useState(0);

  const anchorRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const swapRef = useRef<HTMLButtonElement | null>(null);
  const rowRefs = useRef<Partial<Record<ComposerFollowUpBehavior, HTMLButtonElement | null>>>({});
  const timers = useRef<{ hover?: number; close?: number; press?: number; note?: number }>({});
  const suppressClickRef = useRef(false);
  const pressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const lastPointerTypeRef = useRef('mouse');
  const pendingFocusRef = useRef<ComposerFollowUpBehavior | null>(null);
  const layoutRef = useRef<{ mode: ComposerFollowUpBehavior; tops: Partial<Record<ComposerFollowUpBehavior, number>> } | null>(null);

  const open = enabled && openReason !== null;
  const active: Row = pointerRow ?? focusRow ?? (modifierHeld && modifierSendsAlternate ? 'alternate' : 'default');
  const previewAlternate = open && active === 'alternate';
  const swapPreview = swapHot && !nowDefault;

  const close = useCallback(() => {
    window.clearTimeout(timers.current.hover);
    window.clearTimeout(timers.current.close);
    window.clearTimeout(timers.current.note);
    setOpenReason(null);
    setAnchorHovered(false);
    setTouch(false);
    setPointerRow(null);
    setFocusRow(null);
    setModifierHeld(false);
    setSwapHot(false);
    setNowDefault(false);
  }, []);

  const openAs = useCallback((reason: OpenReason, viaTouch = false) => {
    window.clearTimeout(timers.current.hover);
    window.clearTimeout(timers.current.close);
    setOpenReason(reason);
    setTouch(viaTouch);
  }, []);

  const focusTrigger = useCallback(() => {
    anchorRef.current?.querySelector('button')?.focus();
  }, []);

  useEffect(() => {
    if (enabled) return;
    window.clearTimeout(timers.current.press);
    close();
  }, [enabled, close]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      window.clearTimeout(pending.hover);
      window.clearTimeout(pending.close);
      window.clearTimeout(pending.press);
      window.clearTimeout(pending.note);
    };
  }, []);

  useEffect(() => {
    if (!enabled || (!anchorHovered && !open)) return undefined;
    const syncModifier = (event: globalThis.KeyboardEvent) => setModifierHeld(hasComposerModifier(event, platform));
    window.addEventListener('keydown', syncModifier, true);
    window.addEventListener('keyup', syncModifier, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('keydown', syncModifier, true);
      window.removeEventListener('keyup', syncModifier, true);
      window.removeEventListener('blur', close);
    };
  }, [enabled, anchorHovered, open, platform, close]);

  useEffect(() => {
    onAlternatePreviewChange(previewAlternate);
  }, [previewAlternate, onAlternatePreviewChange]);
  useEffect(() => () => onAlternatePreviewChange(false), [onAlternatePreviewChange]);

  useEffect(() => {
    if (!open || !pendingFocusRef.current) return;
    rowRefs.current[pendingFocusRef.current]?.focus();
    pendingFocusRef.current = null;
  });

  useLayoutEffect(() => {
    const tops: Partial<Record<ComposerFollowUpBehavior, number>> = {};
    for (const mode of ['auto', 'queue', 'steer'] as const) {
      const row = rowRefs.current[mode];
      if (row) tops[mode] = row.offsetTop;
    }
    const previous = layoutRef.current;
    if (open && previous && previous.mode !== defaultMode && !prefersReducedMotion()) {
      for (const mode of ['auto', 'queue', 'steer'] as const) {
        const row = rowRefs.current[mode];
        const from = previous.tops[mode];
        const to = tops[mode];
        if (!row || from === undefined || to === undefined || from === to || typeof row.animate !== 'function') continue;
        const motionStyle = getComputedStyle(row);
        const durationToken = motionStyle.getPropertyValue('--motion-enter').trim();
        const duration = parseFloat(durationToken) * (durationToken.endsWith('ms') ? 1 : 1000);
        row.animate([{ transform: `translateY(${from - to}px)` }, { transform: 'none' }], {
          duration: Number.isFinite(duration) ? duration : 0,
          easing: motionStyle.getPropertyValue('--motion-ease-out').trim() || 'linear',
        });
      }
    }
    layoutRef.current = open ? { mode: defaultMode, tops } : null;
  });

  const scheduleHoverClose = () => {
    if (openReason !== 'hover') return;
    window.clearTimeout(timers.current.close);
    timers.current.close = window.setTimeout(close, HOVER_CLOSE_MS);
  };

  const endNowDefaultNote = () => {
    window.clearTimeout(timers.current.note);
    setNowDefault(false);
  };

  const onAnchorPointerEnter = (event: PointerEvent<HTMLElement>) => {
    window.clearTimeout(timers.current.close);
    if (!enabled || openReason || event.pointerType !== 'mouse' || event.buttons !== 0) return;
    setAnchorHovered(true);
    setModifierHeld(hasComposerModifier(event, platform));
    window.clearTimeout(timers.current.hover);
    timers.current.hover = window.setTimeout(() => openAs('hover'), HOVER_OPEN_MS);
  };
  const onAnchorPointerLeave = (event: PointerEvent<HTMLElement>) => {
    setAnchorHovered(false);
    window.clearTimeout(timers.current.hover);
    if (event.pointerType === 'mouse') scheduleHoverClose();
  };
  const onAnchorPointerDown = (event: PointerEvent<HTMLElement>) => {
    lastPointerTypeRef.current = event.pointerType;
    suppressClickRef.current = false;
    window.clearTimeout(timers.current.hover);
    window.clearTimeout(timers.current.press);
    if (!enabled || event.pointerType === 'mouse') return;
    pressOriginRef.current = { x: event.clientX, y: event.clientY };
    timers.current.press = window.setTimeout(() => {
      suppressClickRef.current = true;
      openAs('pinned', true);
    }, LONG_PRESS_MS);
  };
  const onAnchorPointerMove = (event: PointerEvent<HTMLElement>) => {
    const origin = pressOriginRef.current;
    if (!origin) return;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > LONG_PRESS_SLOP_PX) {
      window.clearTimeout(timers.current.press);
      pressOriginRef.current = null;
    }
  };
  const onAnchorPointerEnd = () => {
    window.clearTimeout(timers.current.press);
    pressOriginRef.current = null;
  };
  const onAnchorContextMenu = (event: MouseEvent<HTMLElement>) => {
    if (!enabled) return;
    event.preventDefault();
    window.clearTimeout(timers.current.press);
    const viaTouch = lastPointerTypeRef.current !== 'mouse';
    if (viaTouch) suppressClickRef.current = true;
    openAs('pinned', viaTouch);
  };
  const onAnchorClickCapture = (event: MouseEvent<HTMLElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };
  const onAnchorClick = () => {
    if (openReason) close();
  };
  const onAnchorFocus = (event: FocusEvent<HTMLElement>) => {
    if (enabled && !openReason && isFocusVisible(event.target)) openAs('focus');
  };
  const onAnchorBlur = (event: FocusEvent<HTMLElement>) => {
    if (openReason !== 'focus') return;
    if (event.relatedTarget instanceof Node && contentRef.current?.contains(event.relatedTarget)) return;
    close();
  };
  const onAnchorKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!enabled || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const row = rowRefs.current[focusMode];
    if (open && row) row.focus();
    else {
      pendingFocusRef.current = focusMode;
      openAs(openReason === 'pinned' ? 'pinned' : 'focus');
    }
  };

  const onContentKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const focused = document.activeElement;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const order: ComposerFollowUpBehavior[] =
        thirdMode === 'auto' ? [thirdMode, alternateMode, defaultMode] : [alternateMode, thirdMode, defaultMode];
      const currentIndex = order.findIndex((mode) => rowRefs.current[mode] === focused);
      if (currentIndex < 0) return;
      const step = event.key === 'ArrowUp' ? -1 : 1;
      const next = order[(currentIndex + step + order.length) % order.length];
      rowRefs.current[next]?.focus();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      swapRef.current?.focus();
    } else if (event.key === 'ArrowRight' && focused === swapRef.current) {
      event.preventDefault();
      rowRefs.current[focusMode]?.focus();
    } else if (event.key === 'Tab') {
      focusTrigger();
      close();
    } else if (event.key === 'Escape') {
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
    }
  };
  const onContentBlur = (event: FocusEvent<HTMLElement>) => {
    if (openReason !== 'focus') return;
    const next = event.relatedTarget;
    if (next instanceof Node && (contentRef.current?.contains(next) || anchorRef.current?.contains(next))) return;
    close();
  };

  const sendAs = (mode: ComposerFollowUpBehavior) => {
    close();
    onSend(mode);
  };
  const swapDefault = () => {
    setPointerRow(null);
    setNowDefault(true);
    setSwapTurns((turns) => turns + 1);
    window.clearTimeout(timers.current.note);
    timers.current.note = window.setTimeout(() => setNowDefault(false), NOW_DEFAULT_NOTE_MS);
    onDefaultChange(cycleNextDefault(defaultMode));
  };

  const renderedRows: { mode: ComposerFollowUpBehavior; row: Row }[] = [];
  if (thirdMode === 'auto') renderedRows.push({ mode: thirdMode, row: 'third' });
  renderedRows.push({ mode: alternateMode, row: 'alternate' });
  if (thirdMode === 'steer') renderedRows.push({ mode: thirdMode, row: 'third' });
  renderedRows.push({ mode: defaultMode, row: 'default' });

  const modifierKey = platform === 'darwin' ? '⌘' : 'Ctrl';
  const modifierAria = platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter';
  const keysOf = (row: Row): { caps: string[]; aria: string } | null => {
    const sendsWithEnter = row === 'default' ? defaultSendsWithEnter : false;
    if (sendsWithEnter) return { caps: ['↵'], aria: 'Enter' };
    if (row === 'default' || (modifierSendsAlternate && row === 'alternate')) return { caps: [modifierKey, '↵'], aria: modifierAria };
    return null;
  };

  const renderRow = (mode: ComposerFollowUpBehavior, row: Row) => {
    const swapTarget = swapPreview && mode === nextDefaultMode;
    const noteShown = swapTarget || (row === 'default' && nowDefault);
    const keys = keysOf(row);
    return (
      <button
        key={mode}
        ref={(element) => {
          rowRefs.current[mode] = element;
        }}
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="send-delivery-row"
        data-row={row}
        disabled={mode === disabledMode}
        data-mode={mode}
        data-active={active === row ? '' : undefined}
        data-note={noteShown ? '' : undefined}
        aria-keyshortcuts={keys?.aria}
        onClick={() => sendAs(mode)}
        onPointerMove={(event) => {
          if (event.pointerType === 'mouse' && pointerRow !== row) setPointerRow(row);
        }}
        onFocus={() => setFocusRow(row)}
        onBlur={() => setFocusRow(null)}
      >
        <span className="send-delivery-label">{t(`settings.composer.followUp.options.${mode}`)}</span>
        <span className="send-delivery-hint">
          <span data-layer="hint" title={t(`newChat.sendDelivery.${mode}Hint`)}>
            {t(`newChat.sendDelivery.${mode}Hint`)}
          </span>
          <span data-layer="note" aria-hidden>
            {t(swapTarget ? 'newChat.sendDelivery.setDefault' : 'newChat.sendDelivery.nowDefault')}
          </span>
        </span>
        {keys && (
          <span className="send-delivery-keys" aria-hidden>
            {keys.caps.map((cap) => (
              <kbd key={cap}>{cap}</kbd>
            ))}
          </span>
        )}
      </button>
    );
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <PopoverAnchor
        asChild
        ref={anchorRef as Ref<HTMLDivElement>}
        onPointerEnter={onAnchorPointerEnter}
        onPointerLeave={onAnchorPointerLeave}
        onPointerDown={onAnchorPointerDown}
        onPointerMove={onAnchorPointerMove}
        onPointerUp={onAnchorPointerEnd}
        onPointerCancel={onAnchorPointerEnd}
        onContextMenu={onAnchorContextMenu}
        onClickCapture={onAnchorClickCapture}
        onClick={onAnchorClick}
        onFocus={onAnchorFocus}
        onBlur={onAnchorBlur}
        onKeyDown={onAnchorKeyDown}
      >
        {children}
      </PopoverAnchor>
      <PopoverContent
        ref={contentRef}
        role="menu"
        aria-label={t('newChat.sendDelivery.menuAria')}
        side="top"
        align="end"
        sideOffset={6}
        alignOffset={-4}
        collisionPadding={8}
        data-touch={touch ? '' : undefined}
        data-preview={swapPreview ? '' : undefined}
        className="send-delivery-tip z-tooltip w-max border-0 bg-[var(--tooltip-bg)] p-1 text-13 text-[var(--tooltip-text)]"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={() => {
          if (contentRef.current?.contains(document.activeElement)) focusTrigger();
        }}
        onMouseDown={(event) => event.preventDefault()}
        onPointerEnter={() => window.clearTimeout(timers.current.close)}
        onPointerLeave={() => {
          setPointerRow(null);
          setSwapHot(false);
          endNowDefaultNote();
          scheduleHoverClose();
        }}
        onKeyDown={onContentKeyDown}
        onBlur={onContentBlur}
      >
        <button
          ref={swapRef}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="send-delivery-swap"
          data-hot={swapPreview ? '' : undefined}
          aria-label={t(
            nextDefaultMode === 'steer'
              ? 'newChat.sendDelivery.switchToSteer'
              : nextDefaultMode === 'auto'
                ? 'newChat.sendDelivery.switchToAuto'
                : 'newChat.sendDelivery.switchToQueue',
          )}
          onClick={swapDefault}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'mouse') return;
            setPointerRow(null);
            setSwapHot(true);
          }}
          onPointerLeave={() => {
            setSwapHot(false);
            endNowDefaultNote();
          }}
          onFocus={(event) => {
            if (isFocusVisible(event.target)) setSwapHot(true);
          }}
          onBlur={() => setSwapHot(false)}
        >
          <ArrowUpDown aria-hidden size={13} strokeWidth={2} style={{ transform: `rotate(${swapTurns * 180}deg)` }} />
        </button>
        <div className="send-delivery-rows">
          <span
            aria-hidden
            className="send-delivery-glide"
            data-on={active}
            style={{
              '--send-delivery-glide-index': Math.max(0, renderedRows.findIndex((entry) => entry.row === active)),
            } as CSSProperties}
          />
          {renderedRows.map(({ mode, row }) => renderRow(mode, row))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
