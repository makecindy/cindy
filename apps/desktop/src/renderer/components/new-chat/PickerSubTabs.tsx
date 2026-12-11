import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const EDGE_FADE_PX = 24;

export interface PickerSubTab {
  key: string;
  label: string;
  tip?: string;
  icon: ReactNode;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function PickerSubTabs({ tabs, active, onSelect, disabled = false, label, className }: {
  tabs: readonly PickerSubTab[];
  active: string;
  onSelect: (key: string) => void;
  disabled?: boolean;
  label: string;
  className?: string;
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);
  const [overflow, setOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const tabsKey = tabs.map((tab) => tab.key).join('\0');

  const syncOverflow = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setOverflow((previous) => (previous.left === left && previous.right === right ? previous : { left, right }));
  }, []);

  const scrollButtonIntoView = useCallback((button: HTMLElement | null, smooth: boolean) => {
    const el = scrollerRef.current;
    if (!el || !button || el.scrollWidth <= el.clientWidth + 1) return;
    const pad = EDGE_FADE_PX + 4;
    const left = button.offsetLeft;
    const right = left + button.offsetWidth;
    let target: number | null = null;
    if (left - pad < el.scrollLeft) {
      target = Math.max(0, left - pad);
    } else if (right + pad > el.scrollLeft + el.clientWidth) {
      target = Math.min(el.scrollWidth - el.clientWidth, right + pad - el.clientWidth);
    }
    if (target === null || Math.abs(target - el.scrollLeft) <= 1) return;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ left: target, behavior: smooth && !prefersReducedMotion() ? 'smooth' : 'auto' });
    } else {
      el.scrollLeft = target;
    }
  }, []);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const activeButton = Array.from(el.querySelectorAll<HTMLElement>('[data-picker-sub-tab]'))
      .find((node) => node.dataset.pickerSubTab === active) ?? null;
    scrollButtonIntoView(activeButton, mountedRef.current);
    mountedRef.current = true;
    syncOverflow();
  }, [active, tabsKey, scrollButtonIntoView, syncOverflow]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    syncOverflow();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncOverflow);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [syncOverflow]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
        event.preventDefault();
        el.scrollLeft += event.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const stepScroll = (direction: -1 | 1) => {
    const el = scrollerRef.current;
    if (!el) return;
    const delta = Math.max(120, Math.round(el.clientWidth * 0.55)) * direction;
    if (typeof el.scrollBy === 'function') {
      el.scrollBy({ left: delta, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    } else {
      el.scrollLeft += delta;
    }
  };

  const maskImage = overflow.left || overflow.right
    ? `linear-gradient(to right, ${
      overflow.left ? `transparent 0, black ${EDGE_FADE_PX}px` : 'black 0'
    }, ${
      overflow.right ? `black calc(100% - ${EDGE_FADE_PX}px), transparent 100%` : 'black 100%'
    })`
    : undefined;

  return (
    <div className="group/subtabs relative w-0 min-w-full">
      <div
        ref={scrollerRef}
        role="toolbar"
        aria-label={label}
        data-picker-sub-tabs
        onScroll={syncOverflow}
        style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
        className={cn(
          'relative flex flex-nowrap items-center gap-0.5 overflow-x-auto overflow-y-hidden overscroll-x-contain scrollbar-hide px-1 pb-1 pt-2',
          className,
        )}
      >
        {tabs.map((tab) => {
          const selected = tab.key === active;
          return (
            <Tip key={tab.key} text={tab.tip ?? tab.label} side="bottom" disabled={disabled || (selected && !tab.tip)}>
              <button
                type="button"
                aria-pressed={selected}
                aria-label={tab.tip ?? tab.label}
                data-picker-sub-tab={tab.key}
                disabled={disabled}
                onClick={() => onSelect(tab.key)}
                onFocus={(event) => scrollButtonIntoView(event.currentTarget, true)}
                className={cn(
                  'inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-full text-12 transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  selected
                    ? 'bg-[var(--model-item-hover)] pl-2 pr-2.5 font-medium text-[var(--text-primary)]'
                    : 'px-1.5 text-[var(--text-tertiary)] hover:bg-[var(--model-item-hover)] hover:text-[var(--text-primary)]',
                  disabled && 'cursor-not-allowed opacity-50',
                )}
              >
                <span aria-hidden className="flex h-4 w-4 shrink-0 items-center justify-center [&_svg]:max-h-[14px] [&_svg]:max-w-[14px]">{tab.icon}</span>
                {selected && <span className="max-w-[160px] truncate">{tab.label}</span>}
              </button>
            </Tip>
          );
        })}
      </div>
      {overflow.left && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-picker-sub-tabs-step="left"
          disabled={disabled}
          onClick={() => stepScroll(-1)}
          className={cn(
            'absolute top-1/2 left-1 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full',
            'border border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)] text-[var(--text-secondary)] shadow-[shadow:var(--shadow-menu)]',
            'opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover/subtabs:opacity-100',
            disabled && 'pointer-events-none',
          )}
        >
          <ChevronLeft size={13} />
        </button>
      )}
      {overflow.right && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-picker-sub-tabs-step="right"
          disabled={disabled}
          onClick={() => stepScroll(1)}
          className={cn(
            'absolute top-1/2 right-1 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full',
            'border border-[var(--model-dropdown-border)] bg-[var(--model-dropdown-bg)] text-[var(--text-secondary)] shadow-[shadow:var(--shadow-menu)]',
            'opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover/subtabs:opacity-100',
            disabled && 'pointer-events-none',
          )}
        >
          <ChevronRight size={13} />
        </button>
      )}
    </div>
  );
}
