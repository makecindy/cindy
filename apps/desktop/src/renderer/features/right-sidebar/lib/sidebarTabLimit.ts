import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { RsbWindowCommand } from '../../../../shared/rightSidebarWindow';

const SIDEBAR_TAB_LIMIT_MESSAGE_KEY = 'ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS';

export function sidebarTabLimitMessageKey(error: unknown): typeof SIDEBAR_TAB_LIMIT_MESSAGE_KEY | null {
  return extractIpcError(error)?.code === 'RIGHT_SIDEBAR_TOO_MANY_TABS' ? SIDEBAR_TAB_LIMIT_MESSAGE_KEY : null;
}

function isUserInitiatedSidebarCommand(command: RsbWindowCommand): boolean {
  switch (command.type) {
    case 'open-file-browser':
    case 'open-terminal':
    case 'toggle-review-tab':
    case 'open-web-browser':
    case 'open-mail-preview':
    case 'open-mail-card':
    case 'open-media-preview':
    case 'open-background-tasks-tab':
    case 'open-turn-review':
      return true;
    case 'open-plugin-task':
      return command.userInitiated === true || command.navigate === true;
    case 'open-subagents-tab':
      return command.focusTab !== false || command.revealSidebar !== false;
    case 'ensure-orca-workers-tab':
      return command.focusTab === true;
    default:
      return false;
  }
}

export async function settleUserSidebarOpen<T>(opening: Promise<T>): Promise<T | undefined> {
  try {
    return await opening;
  } catch (error) {
    const key = sidebarTabLimitMessageKey(error);
    if (!key) throw error;
    const { i18n } = await import('@/i18n');
    toast.error(i18n.t(key));
    return undefined;
  }
}

export function settleSidebarCommand(
  command: RsbWindowCommand,
  opening: Promise<void>,
): Promise<void | undefined> {
  return isUserInitiatedSidebarCommand(command) ? settleUserSidebarOpen(opening) : opening;
}

export async function settleBackgroundSidebarOpen<T>(opening: Promise<T>): Promise<T | undefined> {
  try {
    return await opening;
  } catch (error) {
    if (!sidebarTabLimitMessageKey(error)) throw error;
    return undefined;
  }
}
