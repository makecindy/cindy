import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { cn } from '@/lib/utils';

export const RAIL_PANEL_KEEPALIVE_SELECTOR =
  '[data-rail-panel],[data-rail-panel-trigger],[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"]';

export const RAIL_PROJECT_KEEPALIVE_SELECTOR =
  '[data-rail-panel-level="2"],[data-radix-popper-content-wrapper],[role="dialog"],[role="alertdialog"]';

export function RailPanelShell({
  anchorRight,
  anchorTop,
  level,
  onEnter,
  onLeave,
  children,
}: {
  anchorRight: number;
  anchorTop: number;
  level: 1 | 2;
  onEnter: () => void;
  onLeave: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const desired = anchorTop - 6;
    setTop(Math.max(8, Math.min(desired, window.innerHeight - el.offsetHeight - 8)));
  }, [anchorTop, children]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      data-rail-panel="true"
      data-rail-panel-level={level}
      onMouseEnter={onEnter}
      onMouseLeave={(e) => {
        const next = e.relatedTarget instanceof Element ? e.relatedTarget : null;
        const keepalive =
          level === 1 ? RAIL_PANEL_KEEPALIVE_SELECTOR : RAIL_PROJECT_KEEPALIVE_SELECTOR;
        if (next?.closest(keepalive)) return;
        onLeave();
      }}
      className={cn(
        'fixed w-[264px] rounded-xl border border-sidebar-border bg-[var(--surface-elevated)] p-1.5',
        'shadow-[shadow:var(--shadow-menu)]',
        level === 1 ? 'z-[48]' : 'z-[49]',
      )}
      style={{
        left: anchorRight + (level === 1 ? 12 : 8),
        top: top ?? anchorTop - 6,
        visibility: top === null ? 'hidden' : undefined,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function RailPanelHead({
  title,
  count,
  action,
}: {
  title: string;
  count: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-1.5 px-2.5 pb-1 pt-1.5">
      <span className="min-w-0 flex-1 truncate text-12 font-semibold text-foreground">{title}</span>
      <span className="shrink-0 text-10 text-[var(--text-tertiary)]">{count}</span>
      {action}
    </div>
  );
}

export function RailPanelBody({ children }: { children: ReactNode }) {
  return (
    <div className="flex max-h-[420px] flex-col gap-0.5 overflow-y-auto [scrollbar-width:thin]">
      {children}
    </div>
  );
}
