import { extractIpcError } from '@/utils/ipcError';

export function isDeviceLinkPermissionDeniedError(error: unknown): boolean {
  return extractIpcError(error)?.code === 'PERMISSION_DENIED';
}

export async function isDeviceLinkDirectoryStopped(): Promise<boolean> {
  const getState =
    typeof window !== 'undefined' ? window.electronAPI?.deviceLink?.getState : undefined;
  if (typeof getState !== 'function') return false;
  try {
    const state = await getState();
    return state?.linkStatus === 'stopped';
  } catch (error) {
    return isDeviceLinkPermissionDeniedError(error);
  }
}
