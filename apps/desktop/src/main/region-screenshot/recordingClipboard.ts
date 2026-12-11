import { integrationCachePut } from '../cindy-media/integrationCache';
import { removeRefsExceptHash } from '../cindy-media/ledger';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap';
import {
  copyFileToClipboardLinux,
  copyFileToClipboardMacOS,
  copyFileToClipboardWindows,
} from '../fileClipboard';
import { createLogger } from '../logger';
import { validRecordingBytes, type RegionRecordingFormat } from '../../shared/regionCapture';

const log = createLogger('region-screenshot:clipboard');
const REF = 'recording-clipboard:latest';

export async function copyRegionRecording(bytes: Uint8Array, format: RegionRecordingFormat, isCurrent: () => boolean): Promise<void> {
  if (process.platform !== 'win32' && process.platform !== 'darwin' && process.platform !== 'linux')
    throw new Error('Recording clipboard unavailable');
  const mimeType = sniffMediaMime(bytes);
  if (!validRecordingBytes(bytes, format) || mimeType !== (format === 'gif' ? 'image/gif' : 'video/mp4'))
    throw new Error('Invalid recording');
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot) throw new Error('Recording storage unavailable');
  const owner = captureDataOwnerBroadcastScope();
  const assertStillValid = () => {
    if (!isCurrent() || getCurrentDbClientSnapshot() !== snapshot || !isDataOwnerBroadcastScopeCurrent(owner))
      throw new Error('Recording clipboard cancelled');
  };
  assertStillValid();
  const db = snapshot.client.drizzle;
  const media = await integrationCachePut({
    buffer: bytes, mimeType, isCache: false,
    cacheKey: REF, integration: 'recording-clipboard', assertStillValid,
  }, db);
  try {
    assertStillValid();
    if (process.platform === 'win32') await copyFileToClipboardWindows(media.absPath);
    else if (process.platform === 'darwin') await copyFileToClipboardMacOS(media.absPath);
    else await copyFileToClipboardLinux(media.absPath);
  } catch (error) {
    await media.rollbackRef().catch(() => { log.warn('recording clipboard reference rollback failed'); });
    throw error;
  }
  await removeRefsExceptHash({ refKind: 'integration-cache', refId: REF, keepHash: media.hash }, db)
    .catch(() => { log.warn('old recording clipboard reference cleanup failed'); });
}
