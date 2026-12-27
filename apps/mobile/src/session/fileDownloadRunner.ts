import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import type { AuthContextValue } from '@/auth/AuthContext';
import type { DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { waitForPeerFileDownload } from '@/device-link/peerFileRegistry';
import { deviceLinkMediaApiBaseUrl } from '@/device-link/selfHostedRelayRouting';
import type { FileDownloadRequest } from './fileDownloadStore';
import { mediaLoadFailureKey, resolveMobileRemoteMedia, type MobileRemoteMediaPresignResult } from './remoteMedia';

const DIRECT_ROUTE_WAIT_MS = 5_000;

export interface FileDownloadConnection {
  apiFetch: AuthContextValue['apiFetch'];
  invoke: DeviceLinkActionsValue['invoke'];
}

export async function downloadDeliveredFile(
  { apiFetch, invoke }: FileDownloadConnection,
  { deviceId, url, name }: FileDownloadRequest,
  signal: AbortSignal,
  onProgress: (loaded: number, total: number) => void,
) {
  const owner = getMobileAuthOwner();
  const assertCurrent = () => {
    if (signal.aborted || !isMobileAuthOwnerCurrent(owner)) throw new Error('FILE_PEER_CANCELLED');
  };
  const { stageDeliveredFile } = await import('./shareDeliveredFiles');
  await waitForPeerFileDownload(DIRECT_ROUTE_WAIT_MS, signal);
  assertCurrent();
  const maker = createMobileMakerTransport({ deviceId, invoke, isCurrent: () => !signal.aborted });
  const cloudKeys = new Set<string>();
  let viaCloud = false;
  try {
    return await stageDeliveredFile({ title: name }, () => resolveMobileRemoteMedia({ kind: 'file', url }, {
      fetchRemoteMedia: (source, options) => {
        assertCurrent();
        return maker.fetchRemoteMedia(source, options);
      },
      presignGet: key => apiFetch<MobileRemoteMediaPresignResult>('/api/device-link/media/presign-get', {
        baseUrl: deviceLinkMediaApiBaseUrl(key), method: 'POST', body: { key }, assertCurrent,
      }),
    }, {
      stream: false,
      latest: true,
      yieldsToReads: true,
      signal,
      onFileExportStart: () => { viaCloud = true; },
      onOssKey: key => { cloudKeys.add(key); },
      onProgress: (loaded, total) => onProgress(viaCloud ? loaded / 2 : loaded, total),
      onDownloadProgress: (loaded, total) => onProgress(viaCloud ? (total + loaded) / 2 : loaded, total),
    }), signal);
  } finally {
    if (isMobileAuthOwnerCurrent(owner)) for (const key of cloudKeys) {
      void apiFetch('/api/device-link/media', {
        baseUrl: deviceLinkMediaApiBaseUrl(key), method: 'DELETE', body: { key },
      }).catch(() => undefined);
    }
  }
}

export function isPermanentDownloadError(error: unknown) {
  return mediaLoadFailureKey(error) === 'message.lightbox.sourceMissing'
    || /\b(?:INVALID_FILE_NAME|SHARE_CANCELLED|ACCESS_REVOKED|REMOTE_FILE_TOO_LARGE)\b/.test(error instanceof Error ? error.message : String(error));
}
