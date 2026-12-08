export interface RightSidebarReadiness {
  windowLoaded: boolean;
  detached: boolean;
  taskSidebarAvailable: boolean;
  tabsRestored: boolean;
  globalViewAvailable: boolean;
}

export function rightSidebarExpansionReady(ready: RightSidebarReadiness): boolean {
  if (!ready.windowLoaded || ready.detached) return false;
  return ready.taskSidebarAvailable ? ready.tabsRestored : ready.globalViewAvailable;
}

export interface RightSidebarRetraction {
  settingsRoute: boolean;
  detached: boolean;
  collapsed: boolean;
  lastNamedGlobalPageClosed: boolean;
  taskSessionRoute: boolean;
}

export function rightSidebarRetractOnUnready(input: RightSidebarRetraction): boolean {
  if (input.detached || input.settingsRoute) return true;
  if (input.taskSessionRoute) return false;
  return !input.collapsed && !input.lastNamedGlobalPageClosed;
}
