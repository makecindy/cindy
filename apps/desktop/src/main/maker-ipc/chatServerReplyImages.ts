import { parseBlobUrl, readFile, resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { materializeTaskImageTextResult } from '../cindy-media/taskImageDelivery.js';
import { getDbClient } from '../localDb/client/current.js';
import { createChatReplyImagePreparer } from './chatServerReplyImagesCore.js';

export const prepareChatReplyImages = createChatReplyImagePreparer({
  blobStore: { parseBlobUrl: url => parseBlobUrl(url), readFile: url => readFile(url), resolveSafe: url => resolveSafe(url) },
  materializeTaskImageTextResult: (...args) => materializeTaskImageTextResult(...args),
  db: () => getDbClient(),
});
