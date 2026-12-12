import { app } from 'electron';
import { getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import * as imageCacheStore from '../imageCacheStore.desktop.js';
import * as cindyMediaBlobStore from '../cindy-media/blobStore.desktop.js';
import * as cindyMediaLedger from '../cindy-media/ledger.js';
import { getDbClient } from '../localDb/client/current.js';
import { recycleRolledBackBlob } from '../cindy-media/recycler.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef, materializeRemoteAttachment } from '../device-link/remoteAttachment.js';
import { removeRemote } from '../device-link/mediaTransfer.desktop.js';
import { createAttachmentNormalizer } from './normalizeAttachments.js';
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
});
