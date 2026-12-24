import { createBlobStore } from "../../desktop/src/main/cindy-media/blobStore.js";
import { createChatAttachments } from "../../desktop/src/main/cindy-media/chatAttachmentsCore.js";
import { createMediaIngest } from "../../desktop/src/main/cindy-media/ingestCore.js";
import { createLocalMediaPublisher } from "../../desktop/src/main/cindy-media/publishImageCore.js";
import { createMediaRefCompensationJournal } from "../../desktop/src/main/cindy-media/refCompensationJournal.js";
import { createToolProcessMedia } from "../../desktop/src/main/cindy-media/toolProcessMediaCore.js";
import { getUserDataDir } from "../../desktop/src/main/userDataPath.js";
import { getCurrentDbClientSnapshot } from "../../desktop/src/main/localDb/client/current.js";

export const hostBlobStore = createBlobStore({ getUserDataDir });
export const hostMediaJournal = createMediaRefCompensationJournal({
  getUserDataDir,
  activeOwnerScopeKey() {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) throw new Error("DbClient not ready");
    return `${owner.userId}:${owner.clientEpoch}`;
  },
  getActiveAppSession: () => ({
    dataOwnerId: getCurrentDbClientSnapshot()?.userId ?? null,
  }),
  isAppSessionBoundaryPending: () => getCurrentDbClientSnapshot() === null,
});
export const hostMediaIngest = createMediaIngest({
  blobStore: hostBlobStore,
  withMediaRefCompensation: hostMediaJournal.withMediaRefCompensation,
});
export const publishHostLocalMedia = createLocalMediaPublisher({
  mimeForExt: (ext) => hostBlobStore.mimeForExt(ext),
  ingestMedia: (...args) => hostMediaIngest.ingestMedia(...args),
  captureScope() {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) throw new Error("DbClient not ready");
    return {
      ownerId: snapshot.userId,
      generation: snapshot.clientEpoch,
      db: snapshot.client.drizzle,
      compensation: hostMediaJournal.captureMediaRefCompensationScope(),
      isCurrent: () => getCurrentDbClientSnapshot() === snapshot,
    };
  },
});
export const hostChatAttachments = createChatAttachments({
  blobStore: hostBlobStore,
});
export const materializeHostToolMedia = createToolProcessMedia({
  ingestMedia: hostMediaIngest.ingestMedia,
  async materializeSshRemoteMedia() {
    throw new Error("SSH media requires the remote file service");
  },
  async shrinkCommandImage() {
    return null;
  },
});
