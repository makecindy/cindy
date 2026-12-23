import type { DeviceFileResult, MediaFileExportProgress, MediaFileExportRequest } from '@cindy/device-link';
import type { MobileRemoteMediaFetchOptions } from '@/session/remoteMedia';
import { withTransientRemoteRetry } from './remoteRetry';

export async function exportAbsoluteMediaFile(
  invoke: <T>(request: { url?: string; fileExport: MediaFileExportRequest }) => Promise<T>,
  url: string,
  prepared: DeviceFileResult,
  isCurrent: () => boolean,
  options: MobileRemoteMediaFetchOptions,
): Promise<DeviceFileResult> {
  const assertActive = () => {
    if (!isCurrent() || options.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
  };
  await options.beforeFetch?.();
  assertActive();
  if (!prepared.version) throw new Error('FILE_PEER_CHANGED');
  options.onFileExportStart?.();
  const { transferId } = await invoke<MediaFileExportProgress>({
    url, fileExport: { action: 'start', version: prepared.version },
  });
  if (!transferId || typeof transferId !== 'string') throw new Error('FILE_EXPORT_FAILED');
  const request = <T>(action: 'status' | 'accept' | 'cancel') => invoke<T>({ fileExport: { action, transferId } });
  let cancelled = false;
  const cancel = () => {
    if (cancelled || !isCurrent()) return;
    cancelled = true;
    void request('cancel').catch(() => {});
  };
  options.signal?.addEventListener('abort', cancel, { once: true });
  const deadline = Date.now() + 30 * 60_000;
  let lastProgress = Date.now();
  let uploaded = 0;
  try {
    for (;;) {
      assertActive();
      const polledAt = Date.now();
      const result = await withTransientRemoteRetry(() => {
        assertActive();
        return request<MediaFileExportProgress | DeviceFileResult>('status');
      }, { shouldRetry: () => isCurrent() && !options.signal?.aborted && Date.now() < deadline });
      assertActive();
      if (!('transferId' in result)) {
        if (!result.ossKey || result.version !== prepared.version || result.size !== prepared.size)
          throw new Error('FILE_PEER_CHANGED');
        try { await request('accept'); }
        catch (error) {
          if (isCurrent()) options.onDiscardOssKey?.(result.ossKey);
          throw error;
        }
        return result;
      }
      if (result.transferId !== transferId || !Number.isSafeInteger(result.uploaded)
        || result.uploaded < 0 || result.uploaded > prepared.size) throw new Error('FILE_EXPORT_FAILED');
      if (result.uploaded > uploaded) {
        lastProgress = Date.now();
        uploaded = result.uploaded;
        options.onProgress?.(uploaded, prepared.size);
      }
      if (Date.now() >= deadline || Date.now() - lastProgress >= 90_000) throw new Error('FILE_EXPORT_TIMEOUT');
      const remaining = 700 - (Date.now() - polledAt);
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', cancel);
  }
}
