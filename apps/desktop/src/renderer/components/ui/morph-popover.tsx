import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

export const MORPH_CONTENT_RESIZE_EVENT = 'cindy:morph-content-resize';

export const MORPH_MENU_SURFACE = 'var(--menu-panel-surface)';

const MORPH_MS = 220;
const MORPH_EASE = 'cubic-bezier(0.3, 0.9, 0.25, 1)';
const SIDE_GAP = 6;
const VIEWPORT_PADDING = 8;

const MORPH_TRANSITION = [
  `width ${MORPH_MS}ms ${MORPH_EASE}`,
  `height ${MORPH_MS}ms ${MORPH_EASE}`,
  `top ${MORPH_MS}ms ${MORPH_EASE}`,
  `bottom ${MORPH_MS}ms ${MORPH_EASE}`,
  `border-radius ${MORPH_MS}ms ${MORPH_EASE}`,
  `background-color ${MORPH_MS}ms ease`,
  `border-color ${MORPH_MS}ms ease`,
  `box-shadow ${MORPH_MS}ms ease`,
  `opacity ${MORPH_MS}ms ease`,
].join(', ');

interface MorphPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  children: ReactNode;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  panelWidth?: number;
  maxContentHeight?: number;
  panelWidthMode?: 'content' | 'trigger';
  motion?: 'morph' | 'fade';
  stickyWidth?: boolean;
  stickyWidthKey?: unknown;
  startBg?: string;
  startBorderColor?: string;
  endBg?: string;
  endBorderColor?: string;
  startRadius?: number;
  panelClassName?: string;
  wrapperClassName?: string;
  panelAriaLabel?: string;
  autoFocusTarget?: () => HTMLElement | null;
  restoreFocusTarget?: () => HTMLElement | null;
}

function isFocusClaimedElsewhere(
  active: Element | null,
  panel: HTMLElement,
  wrap: HTMLElement,
): boolean {
  return (
    active instanceof Node &&
    active !== document.body &&
    !panel.contains(active) &&
    !wrap.contains(active)
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  );
}

function contentLocksShellScroll(content: HTMLElement): boolean {
  return content.querySelector('[data-morph-scroll="inner"]') !== null;
}

function pinInnerScrollHeight(content: HTMLDivElement, shellHeightPx: number | null): void {
  const pinned = content.querySelectorAll<HTMLElement>('[data-morph-scroll="inner"]');
  if (pinned.length === 0) return;
  const height = shellHeightPx === null ? '' : `${Math.max(0, Math.round(shellHeightPx))}px`;
  for (const node of pinned) node.style.height = height;
}

function releaseInnerScrollHeights(root: HTMLElement): Array<[HTMLElement, number]> {
  const nodes = root.querySelectorAll<HTMLElement>('[data-morph-scroll="inner"]');
  const offsets: Array<[HTMLElement, number]> = [];
  for (const node of nodes) {
    const top = node.scrollTop;
    if (top > 0) offsets.push([node, top]);
  }
  for (const node of nodes) node.style.height = '';
  return offsets;
}

function restoreInnerScrollOffsets(offsets: Array<[HTMLElement, number]>): void {
  for (const [node, top] of offsets) node.scrollTop = top;
}

function panelBorderY(panel: HTMLElement): number {
  const style = getComputedStyle(panel);
  return (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
}

function setContentOverflowY(
  content: HTMLDivElement | null,
  overflowY: 'auto' | 'hidden',
  shellHeightPx?: number,
): void {
  if (!content) return;
  const locked = overflowY === 'auto' && contentLocksShellScroll(content);
  content.style.overflowY = locked ? 'hidden' : overflowY;
  content.style.overflowX = 'hidden';
  if (shellHeightPx !== undefined) pinInnerScrollHeight(content, shellHeightPx);
  else if (!locked) pinInnerScrollHeight(content, null);
}

export function MorphPopover({
  open,
  onOpenChange,
  trigger,
  children,
  side = 'top',
  align = 'start',
  panelWidth,
  maxContentHeight,
  panelWidthMode = 'content',
  motion = 'morph',
  stickyWidth = false,
  stickyWidthKey,
  startBg = 'var(--composer-pill-bg)',
  startBorderColor = 'var(--border-default)',
  endBg = MORPH_MENU_SURFACE,
  endBorderColor = 'var(--cmd-palette-border)',
  startRadius,
  panelClassName,
  wrapperClassName,
  panelAriaLabel,
  autoFocusTarget,
  restoreFocusTarget,
}: MorphPopoverProps) {
  const [mounted, setMounted] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusSnapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openRafRef = useRef<number | null>(null);
  const chipRectRef = useRef<DOMRect | null>(null);
  const settledRef = useRef(false);
  const pendingResyncRef = useRef(false);
  const stickyWidthRef = useRef(0);
  const stickyWidthKeyRef = useRef(stickyWidthKey);
  if (stickyWidthKeyRef.current !== stickyWidthKey) {
    stickyWidthKeyRef.current = stickyWidthKey;
    stickyWidthRef.current = 0;
  }
  const pointerInteractionRef = useRef(false);

  const requestClose = useCallback(() => onOpenChange(false), [onOpenChange]);

  if (open && !mounted) setMounted(true);

  const measure = useCallback(
    (panel: HTMLDivElement, chipRect: DOMRect) => {
      const prevW = panel.style.width;
      const prevH = panel.style.height;
      const prevContain = panel.style.contain;
      const content = contentRef.current;
      const prevContentTransform = content ? content.style.transform : '';
      const prevContentTransition = content ? content.style.transition : '';
      panel.style.contain = 'layout style';
      if (content) {
        content.style.transition = 'none';
        content.style.transform = 'none';
      }
      const scrollOffsets = releaseInnerScrollHeights(panel);
      panel.style.height = 'auto';
      let desiredW: number;
      if (panelWidthMode === 'trigger') {
        desiredW = chipRect.width;
      } else if (panelWidth) {
        desiredW = Math.max(panelWidth, chipRect.width);
      } else {
        panel.style.width = 'max-content';
        desiredW = Math.max(panel.offsetWidth, chipRect.width);
      }
      const viewportMaxW = Math.max(0, window.innerWidth - VIEWPORT_PADDING * 2);
      const sideAvailW =
        align === 'end'
          ? chipRect.right - VIEWPORT_PADDING
          : window.innerWidth - chipRect.left - VIEWPORT_PADDING;
      const stickyFloor = stickyWidth ? stickyWidthRef.current : 0;
      const targetW = Math.min(
        Math.max(desiredW, stickyFloor),
        viewportMaxW,
        Math.max(chipRect.width, sideAvailW),
      );
      if (stickyWidth && targetW > stickyWidthRef.current) stickyWidthRef.current = targetW;
      panel.style.width = `${targetW}px`;
      const borderY = panelBorderY(panel);
      const avail =
        side === 'top'
          ? chipRect.top - SIDE_GAP - VIEWPORT_PADDING
          : window.innerHeight - chipRect.bottom - SIDE_GAP - VIEWPORT_PADDING;
      const contentCap =
        maxContentHeight !== undefined && Number.isFinite(maxContentHeight)
          ? Math.max(0, maxContentHeight)
          : Number.POSITIVE_INFINITY;
      const targetH = Math.min(panel.scrollHeight + borderY, Math.max(0, avail), contentCap);
      restoreInnerScrollOffsets(scrollOffsets);
      panel.style.width = prevW;
      panel.style.height = prevH;
      panel.style.contain = prevContain || 'size layout style';
      if (content) {
        content.style.transform = prevContentTransform;
        void content.offsetHeight;
        content.style.transition = prevContentTransition;
      }
      return { w: targetW, h: targetH, borderY };
    },
    [align, maxContentHeight, panelWidth, panelWidthMode, side, stickyWidth],
  );

  const syncPanelToContent = useCallback(() => {
    const panel = panelRef.current;
    const rect = chipRectRef.current;
    if (!panel || !rect) return;
    if (settledRef.current) setContentOverflowY(contentRef.current, 'auto');
    const prevT = panel.style.transition;
    panel.style.transition = 'none';
    const m = measure(panel, rect);
    const curW = Number.parseFloat(panel.style.width);
    const curH = Number.parseFloat(panel.style.height);
    const unchanged = Math.abs(m.w - curW) <= 1 && Math.abs(m.h - curH) <= 1;
    if (!unchanged) void panel.offsetHeight;
    panel.style.transition = prevT;
    if (!unchanged) {
      panel.style.width = `${m.w}px`;
      panel.style.height = `${m.h}px`;
    }
    if (settledRef.current && contentRef.current) {
      pinInnerScrollHeight(contentRef.current, m.h - m.borderY);
    }
  }, [measure]);

  const cancelPendingResync = useCallback(() => {
    pendingResyncRef.current = false;
  }, []);

  const requestContentResync = useCallback(() => {
    if (!settledRef.current) {
      pendingResyncRef.current = true;
      return;
    }
    syncPanelToContent();
  }, [syncPanelToContent]);

  const bindContent = useCallback(
    (node: HTMLDivElement | null) => {
      const previous = contentRef.current;
      if (previous && previous !== node) {
        previous.removeEventListener(MORPH_CONTENT_RESIZE_EVENT, requestContentResync);
      }
      contentRef.current = node;
      if (node && node !== previous) {
        node.addEventListener(MORPH_CONTENT_RESIZE_EVENT, requestContentResync);
      }
    },
    [requestContentResync],
  );

  const applyChipGeometry = useCallback(
    (panel: HTMLDivElement, rect: DOMRect) => {
      panel.style.left = align === 'start' ? `${rect.left}px` : 'auto';
      panel.style.right = align === 'end' ? `${window.innerWidth - rect.right}px` : 'auto';
      panel.style.top = side === 'bottom' ? `${rect.top}px` : 'auto';
      panel.style.bottom = side === 'top' ? `${window.innerHeight - rect.bottom}px` : 'auto';
      panel.style.width = `${rect.width}px`;
      panel.style.height = `${rect.height}px`;
      panel.style.borderRadius = `${startRadius ?? rect.height / 2}px`;
      panel.style.backgroundColor = startBg;
      panel.style.borderColor = startBorderColor;
      panel.style.boxShadow = '0 0 0 rgba(0,0,0,0)';
    },
    [align, side, startBg, startBorderColor, startRadius],
  );

  const dockedAnchor = useCallback(
    (rect: DOMRect) =>
      side === 'top'
        ? { prop: 'bottom' as const, value: window.innerHeight - rect.top + SIDE_GAP }
        : { prop: 'top' as const, value: rect.bottom + SIDE_GAP },
    [side],
  );

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const wrap = wrapRef.current;
    if (!mounted || !panel || !wrap) return;
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);

    const reduced = prefersReducedMotion();

    if (open) {
      settledRef.current = false;
      cancelPendingResync();
      pointerInteractionRef.current = false;
      stickyWidthRef.current = 0;
      const rect = wrap.getBoundingClientRect();
      chipRectRef.current = rect;
      panel.style.transition = 'none';
      applyChipGeometry(panel, rect);
      panel.style.opacity = '0';
      setContentOverflowY(contentRef.current, 'hidden');
      panel.dataset.state = 'closed';
      panel.inert = false;
      const m = measure(panel, rect);
      panel.style.width = `${rect.width}px`;
      panel.style.height = `${rect.height}px`;
      if (!reduced) void panel.offsetHeight;
      const transition = motion === 'fade' ? `opacity ${MORPH_MS}ms ease` : MORPH_TRANSITION;
      panel.style.transition = reduced ? 'none' : transition;
      const reveal = () => {
        openRafRef.current = null;
        if (!panelRef.current) return;
        const dock = dockedAnchor(rect);
        panel.dataset.state = 'open';
        panel.style.width = `${m.w}px`;
        panel.style.height = `${m.h}px`;
        panel.style[dock.prop] = `${dock.value}px`;
        panel.style.borderRadius = 'var(--radius-xl)';
        panel.style.backgroundColor = endBg;
        panel.style.borderColor = endBorderColor;
        panel.style.boxShadow = 'var(--shadow-menu)';
        panel.style.opacity = '1';
      };
      if (reduced) reveal();
      else openRafRef.current = requestAnimationFrame(reveal);
      const focusDelay = reduced ? 0 : MORPH_MS;
      closeTimerRef.current = setTimeout(() => {
        settledRef.current = true;
        setContentOverflowY(contentRef.current, 'auto', m.h - panelBorderY(panel));
        pendingResyncRef.current = false;
        syncPanelToContent();
        const target =
          autoFocusTarget?.() ??
          panel.querySelector<HTMLElement>('[data-morph-autofocus]:not([disabled])') ??
          panel.querySelector<HTMLElement>('input, textarea') ??
          panel.querySelector<HTMLElement>(
            'button:not([disabled]), [role="option"], [role="menuitem"], [role="menuitemcheckbox"], [tabindex]:not([tabindex="-1"])',
          ) ??
          panel;
        target.focus({ preventScroll: true });
      }, focusDelay);
    } else {
      if (openRafRef.current !== null) cancelAnimationFrame(openRafRef.current);
      openRafRef.current = null;
      settledRef.current = false;
      cancelPendingResync();
      const liveRect = wrap.getBoundingClientRect();
      const rect = liveRect.width > 0 ? liveRect : chipRectRef.current;
      if (rect) chipRectRef.current = rect;
      const reducedClose = reduced || !rect;
      panel.dataset.state = 'closed';
      setContentOverflowY(contentRef.current, 'hidden');
      if (rect && motion === 'morph') applyChipGeometry(panel, rect);
      panel.style.opacity = '0';
      let ownedFocusAtClose = false;
      focusSnapTimerRef.current = setTimeout(() => {
        focusSnapTimerRef.current = null;
        const active = document.activeElement;
        ownedFocusAtClose =
          !pointerInteractionRef.current &&
          active instanceof Node && (panel.contains(active) || wrap.contains(active));
        panel.inert = true;
        if (ownedFocusAtClose) return;
        if (isFocusClaimedElsewhere(document.activeElement, panel, wrap)) return;
        const preferredHome = restoreFocusTarget?.();
        if (preferredHome instanceof HTMLElement && preferredHome.isConnected) {
          preferredHome.focus({ preventScroll: true });
        }
      }, 0);
      closeTimerRef.current = setTimeout(
        () => {
          setMounted(false);
          if (!ownedFocusAtClose) return;
          if (isFocusClaimedElsewhere(document.activeElement, panel, wrap)) return;
          wrap.querySelector<HTMLElement>('button, [tabindex]')?.focus({
            preventScroll: true,
          });
        },
        reducedClose ? 0 : MORPH_MS + 20,
      );
    }
    return () => {
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      if (focusSnapTimerRef.current) clearTimeout(focusSnapTimerRef.current);
      if (openRafRef.current !== null) cancelAnimationFrame(openRafRef.current);
    };
  }, [
    mounted,
    open,
    motion,
    measure,
    applyChipGeometry,
    dockedAnchor,
    endBg,
    endBorderColor,
    syncPanelToContent,
    cancelPendingResync,
    autoFocusTarget,
    restoreFocusTarget,
  ]);

  useEffect(() => {
    const panel = panelRef.current;
    const content = contentRef.current;
    if (!mounted || !open || !panel || !content || typeof ResizeObserver === 'undefined') return;
    let roRaf = 0;
    const syncAfterFrame = () => {
      if (roRaf) return;
      roRaf = requestAnimationFrame(() => {
        roRaf = 0;
        if (!settledRef.current) return;
        syncPanelToContent();
      });
    };
    const ro = new ResizeObserver(() => {
      syncAfterFrame();
    });
    ro.observe(content);
    return () => {
      if (roRaf) cancelAnimationFrame(roRaf);
      ro.disconnect();
    };
  }, [mounted, open, syncPanelToContent]);

  useEffect(() => {
    if (!mounted || !open) return;
    const isWithinExternalFocusTarget = (target: Node): boolean => {
      const externalFocusTarget = autoFocusTarget?.();
      return Boolean(
        externalFocusTarget &&
          (externalFocusTarget === target || externalFocusTarget.contains(target)),
      );
    };
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || wrapRef.current?.contains(t)) return;
      if ((t as Element).closest?.('[data-radix-popper-content-wrapper]')) return;
      if (isWithinExternalFocusTarget(t)) return;
      pointerInteractionRef.current = true;
      requestClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        pointerInteractionRef.current = false;
      }
      if (e.key !== 'Escape') return;
      pointerInteractionRef.current = false;
      if (e.defaultPrevented || document.querySelector('[data-radix-popper-content-wrapper] [role="dialog"]')) return;
      if (e.target instanceof Element &&
          e.target.closest('[data-radix-popper-content-wrapper] [role="menu"][data-state="open"]')) return;
      requestClose();
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof Node) || target === document.body) return;
      if (panelRef.current?.contains(target) || wrapRef.current?.contains(target)) return;
      if ((target as Element).closest?.('[data-radix-popper-content-wrapper]')) return;
      if (isWithinExternalFocusTarget(target)) return;
      requestClose();
    };
    const onResize = () => requestClose();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('resize', onResize);
    };
  }, [autoFocusTarget, mounted, open, requestClose]);

  return (
    <>
      <span
        ref={wrapRef}
        className={cn('relative inline-flex', wrapperClassName)}
        onPointerDownCapture={() => {
          pointerInteractionRef.current = true;
        }}
      >
        {trigger}
      </span>
      {mounted &&
        createPortal(
          <div
            ref={panelRef}
            data-state="closed"
            data-morph-side={side}
            data-menu-surface={endBg === MORPH_MENU_SURFACE ? '' : undefined}
            role="group"
            aria-label={panelAriaLabel}
            tabIndex={-1}
            onPointerDownCapture={() => {
              pointerInteractionRef.current = true;
            }}
            className="group fixed z-dropdown overflow-hidden border outline-none data-[state=closed]:pointer-events-none"
            style={{ left: -9999, bottom: -9999, contain: 'size layout style', ...WINDOW_NO_DRAG_STYLE }}
          >
            <div
              ref={bindContent}
              className={cn(
                'flex h-auto min-h-0 max-h-full flex-col overflow-x-hidden overflow-y-hidden',
                motion === 'morph' && [
                  side === 'top' ? 'translate-y-[5px]' : 'translate-y-[-5px]',
                  'opacity-0 transition-[opacity,transform] delay-[50ms] duration-[140ms] ease-out',
                  'group-data-[state=open]:translate-y-0 group-data-[state=open]:opacity-100',
                  'motion-reduce:transition-none',
                ],
                panelClassName,
              )}
            >
              {children}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
