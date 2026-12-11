import type { BrowserWindow } from 'electron';

import { isResourceUsageWebContentsId } from '../resource-usage-window/registry.js';
import { isPrewarmedSecondaryWindow } from '../secondaryWindowRegistry.js';
import { isAppContentWindow } from '../windowFocusClassifier.js';

export interface MakerBroadcastTargetDeps {
  isAppContentWindow?: (win: BrowserWindow) => boolean;
  isResourceUsageWebContentsId?: (webContentsId: number) => boolean;
  isPrewarmedSecondaryWindow?: (win: BrowserWindow) => boolean;
}

export function shouldReceiveMakerBroadcast(
  win: BrowserWindow | null | undefined,
  deps: MakerBroadcastTargetDeps = {},
): win is BrowserWindow {
  if (!win || win.isDestroyed()) return false;
  const wc = win.webContents;
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return false;
  const checkAppContent = deps.isAppContentWindow ?? isAppContentWindow;
  if (!checkAppContent(win)) return false;
  const checkPrewarmedSecondary = deps.isPrewarmedSecondaryWindow ?? isPrewarmedSecondaryWindow;
  if (checkPrewarmedSecondary(win)) return false;
  const checkResourceUsage = deps.isResourceUsageWebContentsId ?? isResourceUsageWebContentsId;
  if (typeof wc.id === 'number' && checkResourceUsage(wc.id)) return false;
  return true;
}

export function selectMakerBroadcastTargets(
  windows: readonly BrowserWindow[],
  deps: MakerBroadcastTargetDeps = {},
): BrowserWindow[] {
  const targets: BrowserWindow[] = [];
  for (const win of windows) {
    if (shouldReceiveMakerBroadcast(win, deps)) {
      targets.push(win);
    }
  }
  return targets;
}
