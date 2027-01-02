import { isSharedTaskPeer } from '@cindy/device-link';

import { toLocalFileUrl } from '@/lib/localPathResolver';
import { rewriteToRemoteMedia } from '../../../../../shared/remoteMediaUrl';
import { joinPath } from './fileMeta';
import { isVideoPath } from './videoExt';

export function canStreamRemoteVideo(
  relPath: string,
  remoteHostId: string | null | undefined,
  deviceId: string | null | undefined,
): boolean {
  return Boolean(deviceId) && !remoteHostId && !isSharedTaskPeer(deviceId!) && isVideoPath(relPath);
}

export function remoteVideoStreamUrl(
  workdir: string,
  deviceId: string,
  stat: { relPath: string; size: number; mtimeMs: number },
): string {
  const file = toLocalFileUrl(joinPath(workdir, stat.relPath), `${stat.mtimeMs}-${stat.size}`);
  return rewriteToRemoteMedia(`${file}&baseDir=${encodeURIComponent(workdir)}`, deviceId);
}
