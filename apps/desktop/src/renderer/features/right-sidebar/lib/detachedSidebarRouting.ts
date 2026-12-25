import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import type {
  RsbWindowCommand,
  RsbWindowCommandRouteResult,
} from '../../../../shared/rightSidebarWindow';

export interface DetachedSidebarRouteOptions {
  allowOpen?: boolean;
  userInitiated?: boolean;
}

export async function routeSidebarCommand(
  command: RsbWindowCommand,
  opts: DetachedSidebarRouteOptions = {},
): Promise<RsbWindowCommandRouteResult> {
  if (typeof window === 'undefined' || isSecondaryWindow() || isSidebarWindow()) return 'attached';
  const api = window.electronAPI?.rightSidebarWindow;
  if (!api) return 'attached';
  return api.sendCommand({
    command,
    allowOpen: opts.allowOpen !== false,
    userInitiated: opts.userInitiated !== false,
  });
}
