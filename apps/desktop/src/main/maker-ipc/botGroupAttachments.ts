import * as blobStore from '../cindy-media/blobStore.desktop.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { getDbClient } from '../localDb/client/current.js';
import { removeRemote } from '../device-link/mediaTransfer.desktop.js';
import { materializeRemoteAttachment, parseRemoteAttachmentRef } from '../device-link/remoteAttachment.js';
import { createBotGroupAttachmentStoreCore } from './botGroupAttachmentsCore.js';

export { safeAttachmentFileName, type BotGroupAttachmentStore } from './botGroupAttachmentsCore.js';

export function createBotGroupAttachmentStore(deps: Pick<Parameters<typeof createBotGroupAttachmentStoreCore>[0], 'ownerRoot' | 'log'>) {
  return createBotGroupAttachmentStoreCore({
    ...deps, db: () => getDbClient().drizzle, blobStore,
    remote: { parse: parseRemoteAttachmentRef, materialize: materializeRemoteAttachment, remove: removeRemote, ingest: ingestMedia },
  });
}
