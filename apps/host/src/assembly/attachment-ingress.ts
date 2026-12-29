import { cleanupChannels, createAttachmentCleanup } from '../agent/wave4/attachmentCleanupCore.js';
import type { ChatAttachmentStageResult } from '../../../desktop/src/main/chatAttachmentStage.js';
import type { IngestedChatImage } from '../../../desktop/src/main/cindy-media/chatAttachmentsCore.js';
import { attachmentChannels, createAttachmentIngress } from '../agent/wave4/mediaAttachmentsCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';

const image = { result: { url: 'required', filename: 'required' } satisfies ResultFields<IngestedChatImage> };
export const attachmentFields = {
  'chat-attachment:stage': {
    'result|0': { success: 'required', path: 'required' } satisfies ResultFields<Extract<ChatAttachmentStageResult, { success: true }>>,
    'result|1': { success: 'required', code: 'required' } satisfies ResultFields<Extract<ChatAttachmentStageResult, { success: false }>>,
  },
  'image-cache:from-buffer': image,
  'image-cache:from-path': image,
};

export const attachmentReplies = [...attachmentChannels, ...cleanupChannels];

export function bindAttachmentIngress(ports: Parameters<typeof createAttachmentCleanup>[0]) {
  const cleanup = createAttachmentCleanup(ports);
  const ingest = createAttachmentIngress({ ...ports, published: cleanup.published });
  const bindings: Record<string, HostIpcBinding> = {};
  for (const channel of attachmentChannels) bindings[channel] = ([input], request) => ingest(channel, input, request);
  for (const channel of cleanupChannels) bindings[channel] = ([input], request) => cleanup.cleanup(channel, input, request);
  return { bindings, report: cleanup.report, captureOutbox: cleanup.captureOutbox };
}
