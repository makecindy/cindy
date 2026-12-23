import { useCallback, useEffect, useRef, useState } from 'react';
import type * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { handOffTabFromCard } from '@/lib/focusTraversal';
import {
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
  registerStatusBarCard,
  type StatusBarCardHandle,
} from '@/lib/statusBarCards';
import { cn } from '@/lib/utils';

export interface ContextRingPopoverProps {
  children: React.ReactNode;
  details?: React.ReactNode;
  renderFooter?: (closeCard: () => void) => React.ReactNode;
  onInspect?: () => void;
  onCompact?: () => void;
  ariaLabel: string;
  disabled?: boolean;
  triggerDataAttribute?: 'budget-chip' | 'capacity-ring';
}

export function ContextRingPopover({
  children,
  details,
  renderFooter,
  onInspect,
  onCompact,
  ariaLabel,
  disabled = false,
  triggerDataAttribute = 'capacity-ring',
}: ContextRingPopoverProps) {
  const { t } = useTranslation();
  const [cardOpen, setCardOpen] = useState(false);
  const [cardPortalHost, setCardPortalHost] = useState<HTMLDivElement | null>(null);
  const cardOpenTimerRef = useRef<number | null>(null);
  const cardCloseTimerRef = useRef<number | null>(null);
  const openedByPointerRef = useRef(false);
  const cardPointerInsideRef = useRef(false);
  const cardOpenSourceRef = useRef<'hover' | 'focus'>('hover');
  const cardHandleRef = useRef<StatusBarCardHandle | null>(null);

  const clearCardTimers = useCallback(() => {
    if (cardOpenTimerRef.current !== null) {
      window.clearTimeout(cardOpenTimerRef.current);
      cardOpenTimerRef.current = null;
    }
    if (cardCloseTimerRef.current !== null) {
      window.clearTimeout(cardCloseTimerRef.current);
      cardCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearCardTimers, [clearCardTimers]);

  const openCard = useCallback((source: 'hover' | 'focus') => {
    clearCardTimers();
    cardOpenSourceRef.current = source;
    onInspect?.();
    cardHandleRef.current?.request();
    setCardOpen(true);
  }, [clearCardTimers, onInspect]);

  const closeCard = useCallback(() => {
    clearCardTimers();
    cardHandleRef.current?.release();
    setCardOpen(false);
  }, [clearCardTimers]);

  const scheduleCardOpen = useCallback(() => {
    clearCardTimers();
    cardOpenTimerRef.current = window.setTimeout(() => {
      cardOpenTimerRef.current = null;
      openCard('hover');
    }, STATUS_CARD_HOVER_OPEN_DELAY_MS);
  }, [clearCardTimers, openCard]);

  const scheduleCardClose = useCallback(() => {
    clearCardTimers();
    cardCloseTimerRef.current = window.setTimeout(() => {
      cardCloseTimerRef.current = null;
      closeCard();
    }, STATUS_CARD_HOVER_CLOSE_GRACE_MS);
  }, [clearCardTimers, closeCard]);

  const cancelCardClose = useCallback(() => {
    if (cardCloseTimerRef.current !== null) {
      window.clearTimeout(cardCloseTimerRef.current);
      cardCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    const handle = registerStatusBarCard('context-window', () => {
      clearCardTimers();
      setCardOpen(false);
    });
    cardHandleRef.current = handle;
    return () => {
      cardHandleRef.current = null;
      handle.unregister();
    };
  }, [clearCardTimers]);

  return (
    <Popover
      modal={false}
      open={cardOpen}
      onOpenChange={(open) => {
        if (open) {
          if (!cardPointerInsideRef.current) cardOpenSourceRef.current = 'focus';
          onInspect?.();
          cardHandleRef.current?.request();
          setCardOpen(true);
          return;
        }
        closeCard();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-disabled={disabled || undefined}
          {...(triggerDataAttribute === 'budget-chip'
            ? { 'data-context-window-budget-chip': '' }
            : { 'data-testid': 'context-capacity-ring-trigger' })}
          onPointerDown={() => { openedByPointerRef.current = true; }}
          onKeyDown={() => { openedByPointerRef.current = false; }}
          onClick={(event) => {
            event.preventDefault();
            openCard(openedByPointerRef.current ? 'hover' : 'focus');
          }}
          onPointerEnter={() => {
            cardPointerInsideRef.current = true;
            scheduleCardOpen();
          }}
          onPointerLeave={() => {
            cardPointerInsideRef.current = false;
            scheduleCardClose();
          }}
          aria-label={ariaLabel}
          className={cn(
            'inline-flex h-6 shrink-0 items-center gap-1 rounded-full text-12 font-medium leading-none tabular-nums',
            'text-[var(--msg-tool-card-chevron)] transition-colors hover:text-foreground',
            'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            disabled && 'cursor-default opacity-50',
          )}
        >
          {children}
        </button>
      </PopoverTrigger>
      <div ref={setCardPortalHost} className="contents" />
      <PopoverContent
        align="end"
        side="top"
        sideOffset={8}
        portalContainer={cardPortalHost}
        className="max-h-[var(--radix-popover-content-available-height)] w-[340px] max-w-[calc(100vw-24px)] overflow-y-auto p-4"
        onKeyDownCapture={(event) => {
          if (event.key !== 'Tab') return;
          const cardRoot = event.currentTarget;
          if (!(cardRoot instanceof HTMLElement)) return;
          if (handOffTabFromCard(cardRoot, event)) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onOpenAutoFocus={(event) => {
          if (cardOpenSourceRef.current === 'hover') event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (cardOpenSourceRef.current === 'hover' || openedByPointerRef.current) {
            event.preventDefault();
          }
        }}
        onPointerEnter={() => {
          cardPointerInsideRef.current = true;
          cancelCardClose();
        }}
        onPointerLeave={() => {
          cardPointerInsideRef.current = false;
          scheduleCardClose();
        }}
      >
        {details && (
          <div className="text-12 leading-[1.5] text-[var(--text-secondary)]">
            {details}
          </div>
        )}
        {onCompact && (
          <div className="mt-4 border-t border-[var(--border-default)] pt-3">
            <button
              type="button"
              className="rounded-full border border-[var(--border-default)] px-3 py-1.5 text-12 font-medium text-[var(--text-primary)] hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              onClick={() => { closeCard(); onCompact(); }}
            >
              {t('ccAgent.contextRingPanel.compact')}
            </button>
            <p className="mt-2 text-12 leading-relaxed text-[var(--text-secondary)]">{t('ccAgent.contextRingPanel.compactHelp')}</p>
          </div>
        )}
        {renderFooter?.(closeCard)}
      </PopoverContent>
    </Popover>
  );
}
