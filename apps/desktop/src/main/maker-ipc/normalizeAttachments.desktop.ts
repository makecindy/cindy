import { app } from 'electron';
import { getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import * as imageCacheStore from '../imageCacheStore.desktop.js';
import * as cindyMediaBlobStore from '../cindy-media/blobStore.desktop.js';
import * as cindyMediaLedger from '../cindy-media/ledger.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { recycleRolledBackBlob } from '../cindy-media/recycler.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef, materializeRemoteAttachment } from '../device-link/remoteAttachment.js';
import { removeRemote } from '../device-link/mediaTransfer.desktop.js';
import { createAttachmentNormalizer } from './normalizeAttachments.js';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { createImageCacheStore } from '../imageCacheStore.js';
import { createBlobStore } from '../cindy-media/blobStore.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import { captureQueuedPeerAttachment } from '../device-link/peerAttachmentStore.js';
export type { MaterializedAttachmentPart } from './normalizeAttachments.js';

export const {
  configureTempAttachmentOwner, tempAttachmentRootPath, writeTempFile, normalizeUserMessage,
  materializeQueuedOssAttachmentsDeferred, collectQueuedAttachmentRefs, materializeDirectSendOssAttachments,
  restoreQueuedAttachmentParts,
  cleanupSessionTempAttachments, cleanupOrphanedTempAttachments,
} = createAttachmentNormalizer({
  getTempDir: () => app.getPath('temp'),
  getTaskLocation: async id => {
    const row = await getSessionRowSnapshotStrict(id);
    if (row?.remoteHostId) return 'ssh';
    return row?.remoteHostId === null && row.agentDeviceId === null && !!row.workingDir &&
      row.source !== 'side-chat' && row.source !== 'review' ? 'local' : 'unknown';
  },
  imageCacheStore: {
    resolveSafe: (...args) => imageCacheStore.resolveSafe(...args),
    copyFromPath: (...args) => imageCacheStore.copyFromPath(...args),
    removeFile: (...args) => imageCacheStore.removeFile(...args),
  },
  cindyMediaBlobStore: {
    resolveSafe: (...args) => cindyMediaBlobStore.resolveSafe(...args),
    mimeForExt: (...args) => cindyMediaBlobStore.mimeForExt(...args),
    supportedMime: (...args) => cindyMediaBlobStore.supportedMime(...args),
  },
  cindyMediaLedger: {
    removeRefById: (...args) => cindyMediaLedger.removeRefById(...args),
  },
  ingestMedia: async params => {
    const db = getDbClient().drizzle;
    const written = await ingestMedia(params, db);
    return { ...written, releaseStagedRef: async (refId: string) => {
      await cindyMediaLedger.removeRefById(refId, db);
      await recycleRolledBackBlob(written.hash, db);
    } };
  },
  isRemoteAttachmentRef: (value): value is string => isRemoteAttachmentRef(value),
  parseRemoteAttachmentRef: (...args) => parseRemoteAttachmentRef(...args),
  materializeRemoteAttachment: (...args) => materializeRemoteAttachment(...args),
  removeRemote: (...args) => removeRemote(...args),
  captureQueuedPeerAttachment: (...args) => captureQueuedPeerAttachment(...args),
  captureQueuedPeerIO: assertCurrent => {
    const root = resolveBusinessUserDataDir(app.getPath('userData'));
    const owner = getCurrentDbClientSnapshot();
    const check = () => {
      assertCurrent();
      if (!owner || owner !== getCurrentDbClientSnapshot()
        || root !== resolveBusinessUserDataDir(app.getPath('userData'))) {
        throw new Error('FILE_PEER_DENIED');
      }
    };
    return {
      imageCacheStore: createImageCacheStore(() => root),
      cindyMediaBlobStore: createBlobStore({ getUserDataDir: () => root }),
      cindyMediaLedger: {
        removeRefById: id => {
          if (!owner) throw new Error('FILE_PEER_DENIED');
          return cindyMediaLedger.removeRefById(id, owner.client.drizzle);
        },
      },
      ingestMedia: async params => {
        check();
        const db = owner!.client.drizzle;
        const written = await ingestMedia({
          ...params,
          assertStillValid: check,
          refCompensationScope: captureMediaRefCompensationScope(),
        }, db);
        return {
          ...written,
          releaseStagedRef: async (refId: string) => {
            await cindyMediaLedger.removeRefById(refId, db);
            if (owner === getCurrentDbClientSnapshot()
              && root === resolveBusinessUserDataDir(app.getPath('userData'))) {
              await recycleRolledBackBlob(written.hash, db);
            }
          },
        };
      },
      materializeRemoteAttachment: (...args) => materializeRemoteAttachment(...args),
      removeRemote: (...args) => removeRemote(...args),
    };
  },
});
