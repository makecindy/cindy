import * as blobStore from '../../cindy-media/blobStore.desktop';
import { ingestMedia } from '../../cindy-media/ingest';
import { ownerScopedImUserDataPath } from '../ownerScopedStorage';
import { createWechatMediaStaging } from './mediaStagingCore.js';
export { __testing, type WechatTaskAttachment, type StagedWechatTaskMedia } from './mediaStagingCore.js';

export const { stageWechatTaskMedia, removeUncommittedWechatFiles, removeReleasedWechatFiles } =
  createWechatMediaStaging({ blobStore, ingestMedia, ownerPath: ownerScopedImUserDataPath });
