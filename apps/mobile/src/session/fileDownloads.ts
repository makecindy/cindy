import { useCallback, useSyncExternalStore } from 'react';
import {
  createFileDownloadStore, fileDownloadKey,
  type FileDownloadActivity, type FileDownloadStoreDeps,
} from './fileDownloadStore';

export { FILE_DOWNLOAD_CANCELLED, fileDownloadKey, type FileDownloadClaim, type FileDownloadState } from './fileDownloadStore';

export interface FileDownloadHost extends Pick<FileDownloadStoreDeps, 'download' | 'isPermanent'> {
  onActivity(activity: FileDownloadActivity | null): void;
}

let host: FileDownloadHost | null = null;

export const fileDownloads = createFileDownloadStore({
  download: (...args) => host ? host.download(...args) : Promise.reject(new Error('NOT_CONNECTED')),
  isPermanent: error => host?.isPermanent(error) ?? false,
  onActivity: activity => host?.onActivity(activity),
});

export function installFileDownloadHost(value: FileDownloadHost) {
  host = value;
  return () => { if (host === value) host = null; };
}

export function useFileDownloadState(deviceId: string | undefined, url: string) {
  const read = useCallback(() => deviceId ? fileDownloads.getState(fileDownloadKey(deviceId, url)) : undefined, [deviceId, url]);
  return useSyncExternalStore(fileDownloads.subscribe, read, read);
}
