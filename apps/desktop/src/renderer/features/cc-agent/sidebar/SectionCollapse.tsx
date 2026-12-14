import { useEffect, useState } from 'react';

import { cn } from '@/lib/utils';
import { SidebarScrollAnchorProbe } from './SidebarScrollAnchor';

export const SECTION_COLLAPSE_DURATION_MS = 200;

export function sectionCollapseDurationMs(): number {
  if (typeof document === 'undefined') return SECTION_COLLAPSE_DURATION_MS;
  const token = getComputedStyle(document.documentElement).getPropertyValue('--motion-base').trim();
  const value = parseFloat(token);
  if (!Number.isFinite(value) || value < 0) return SECTION_COLLAPSE_DURATION_MS;
  return token.endsWith('ms') || !token.endsWith('s') ? value : value * 1000;
}

interface SectionCollapseProps extends React.HTMLAttributes<HTMLDivElement> {
  collapsed: boolean;
  innerClassName?: string;
  children: React.ReactNode;
}

export function SectionCollapse({
  collapsed,
  className,
  innerClassName,
  children,
  ...rest
}: SectionCollapseProps) {
  const [keepChildren, setKeepChildren] = useState(!collapsed);

  useEffect(() => {
    if (!collapsed) {
      setKeepChildren(true);
      return undefined;
    }
    const timeoutId = window.setTimeout(() => {
      setKeepChildren(false);
    }, sectionCollapseDurationMs());
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [collapsed]);

  const mounted = !collapsed || keepChildren;

  return (
    <div
      {...rest}
      className={cn(
        'grid transition-[grid-template-rows] duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:duration-0',
        collapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
        className,
      )}
    >
      <SidebarScrollAnchorProbe layoutKey={`${collapsed ? '1' : '0'}|${mounted ? '1' : '0'}`} />
      <div
        aria-hidden={collapsed || undefined}
        data-sidebar-section-clip=""
        data-sidebar-section-collapsed={collapsed ? 'true' : undefined}
        className={cn(
          'min-h-0 overflow-hidden',
          'transition-[opacity,visibility] duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:duration-0',
          collapsed ? 'invisible opacity-0' : 'visible opacity-100',
          innerClassName,
        )}
      >
        {mounted ? children : null}
      </div>
    </div>
  );
}
