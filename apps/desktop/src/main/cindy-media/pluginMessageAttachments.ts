import { blobUrl, extForMime, resolveSafe } from './blobStore.desktop.js';
import { ingestMedia } from './ingest.js';
import { createPluginMessageAttachmentsDeliverer } from './pluginMessageDeliveryCore.js';
export { collectPluginAttachmentPayloadTexts } from './pluginMessageDeliveryCore.js';
export { withParsedPluginMessageAttachments, type PluginMessageItem } from './pluginMessageAttachmentsCore.js';

export const withPluginMessageAttachments = createPluginMessageAttachmentsDeliverer({
  blobStore: { blobUrl, extForMime, resolveSafe },
  ingestMedia,
});
