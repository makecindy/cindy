export interface RailChromeActionsOwnerInput {
  hasRailChromeActions: boolean;
  rightSidebarSide: 'left' | 'right';
  rightSidebarAvailable: boolean;
  rightSidebarLoaded: boolean;
  isRightSidebarCollapsed: boolean;
  isRightSidebarMaximized: boolean;
  rsbDetached: boolean;
}

export function rightSidebarOwnsRailChromeActions({
  hasRailChromeActions,
  rightSidebarSide,
  rightSidebarAvailable,
  rightSidebarLoaded,
  isRightSidebarCollapsed,
  isRightSidebarMaximized,
  rsbDetached,
}: RailChromeActionsOwnerInput): boolean {
  const isRendered = rightSidebarAvailable && rightSidebarLoaded && !isRightSidebarCollapsed && !rsbDetached;

  return (
    hasRailChromeActions &&
    isRendered &&
    (rightSidebarSide === 'left' || isRightSidebarMaximized)
  );
}
