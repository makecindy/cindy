import { isSharedTaskPeer } from '@cindy/device-link';
import { DEVICE_LINK_MEDIA_FETCH_CHANNEL } from '@cindy/maker-shared/device-link-contract';

import { extractIpcError } from '@/utils/ipcError';
import type { IpcErrorCode } from '../../shared/ipc-errors';
import { parseRemoteMediaUrl } from '../../shared/remoteMediaUrl';

export type MediaFailureReason = 'unreachable' | 'missing' | 'unknown';

export const MEDIA_FAILURE_PROBE_TIMEOUT_MS = 5000;

const UNREACHABLE_CODES: ReadonlySet<IpcErrorCode> = new Set<IpcErrorCode>([
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_UNAVAILABLE',
]);

function readFailure(error: unknown): MediaFailureReason {
  const ipc = extractIpcError(error);
  if (!ipc) return 'unknown';
  if (UNREACHABLE_CODES.has(ipc.code)) return 'unreachable';
  return ipc.message.includes('MEDIA_SOURCE_MISSING') ? 'missing' : 'unknown';
}

export async function explainMediaFailure(url: string): Promise<MediaFailureReason> {
  const remote = parseRemoteMediaUrl(url);
  if (remote?.origin.kind !== 'device') return 'unknown';
  const { deviceId } = remote.origin;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      window.electronAPI.deviceLink
        .invoke(deviceId, DEVICE_LINK_MEDIA_FETCH_CHANNEL, [{
          url: remote.origUrl,
          prepareOnly: true,
          ...(isSharedTaskPeer(deviceId) ? {} : { metadataOnly: true }),
        }])
        .then((): MediaFailureReason => 'unknown'),
      new Promise<MediaFailureReason>((resolve) => {
        timer = setTimeout(() => resolve('unreachable'), MEDIA_FAILURE_PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    return readFailure(error);
  } finally {
    clearTimeout(timer);
  }
}
