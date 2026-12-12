import type { CSSProperties } from 'react';
import { usePaneAtWindowLeft, usePaneAtWindowTop } from '@/layout/panePlacement';

export function DockedSidebarChromeSpacer({ maximized = false }: { maximized?: boolean }) {
  const atLeft = usePaneAtWindowLeft();
  const atTop = usePaneAtWindowTop();
  if (!maximized && !(atLeft && atTop)) return null;
  return (
    <div
      aria-hidden
      className="min-h-[45px] shrink-0 self-stretch"
      style={{
        width: 'var(--docked-sidebar-chrome-overlap, 0px)',
        transform: 'translateX(-8px)',
        WebkitAppRegion: 'no-drag',
      } as CSSProperties}
    />
  );
}
