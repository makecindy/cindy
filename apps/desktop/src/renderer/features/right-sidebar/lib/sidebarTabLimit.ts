import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';

const SIDEBAR_TAB_LIMIT_MESSAGE_KEY = 'ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS';

export function sidebarTabLimitMessageKey(error: unknown): typeof SIDEBAR_TAB_LIMIT_MESSAGE_KEY | null {
  return extractIpcError(error)?.code === 'RIGHT_SIDEBAR_TOO_MANY_TABS' ? SIDEBAR_TAB_LIMIT_MESSAGE_KEY : null;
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

export async function settleBackgroundSidebarOpen<T>(opening: Promise<T>): Promise<T | undefined> {
  try {
    return await opening;
  } catch (error) {
    if (!sidebarTabLimitMessageKey(error)) throw error;
    return undefined;
  }
}
