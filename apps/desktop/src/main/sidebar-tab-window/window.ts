import type { BrowserWindow } from 'electron';

import { createSidebarHostWindow } from '../right-sidebar-window/window.js';

export function createSidebarTabWindow(cascadeIndex: number): BrowserWindow {
  return createSidebarHostWindow({
    query: { sidebarWindow: '1', sidebarTabWindow: '1' },
    stateFile: 'sidebar-tab-window-state.json',
    defaultWidth: 520,
    defaultHeight: 760,
    minWidth: 360,
    minHeight: 420,
    cascadeIndex,
    logLabel: 'sidebar tab window',
  });
}
