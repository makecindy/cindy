import type { CSSProperties } from 'react';
import { usePaneAtWindowLeft, usePaneAtWindowTop } from '@/layout/panePlacement';

/** The Mac navigation buttons can extend past the docked task list into the first pane. */
export function DockedSidebarChromeSpacer({ maximized = false }: { maximized?: boolean }) {
  const atLeft = usePaneAtWindowLeft();
  const atTop = usePaneAtWindowTop();
  if (!maximized && !(atLeft && atTop)) return null;
  return (
    <div
      aria-hidden
      className="h-full shrink-0"
      style={{
        width: 'var(--docked-sidebar-chrome-overlap, 0px)',
        // Offset the header's 8px padding to cover the full native drag region.
        transform: 'translateX(-8px)',
        WebkitAppRegion: 'no-drag',
      } as CSSProperties}
    />
  );
}
