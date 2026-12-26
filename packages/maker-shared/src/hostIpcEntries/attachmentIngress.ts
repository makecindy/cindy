import type { HostIpcEntry } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 512 } as const;
const transfer = {
  type: 'object', properties: {
    purpose: id, expires: { type: 'number', integer: true }, transferId: { ...id, maxLength: 36 }, digest: { ...id, maxLength: 64 },
    documentId: id, sessionId: { ...text, maxLength: 512 }, name: id, mimeType: id, ext: text,
    owner: { type: 'object', properties: { dataOwnerId: id, ownerGeneration: { type: 'number', integer: true } } },
  },
} as const;

const ingress = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true,
  documentScope: 'connection', access: 'write', awaitsAcceptedWork: 'write', params: [transfer], timeoutMs: 60_000,
} as const;

const image = { type: 'object', properties: { url: text, filename: text } } as const;

const cleanup = { ...ingress, result: { type: 'void' } } as const;
const items = { type: 'array', items: { ...text, maxLength: 4096 }, maxItems: 256 } as const;

export const CHAT_ATTACHMENT_IPC = [
  { ...cleanup, channel: 'chat-attachment:cleanup', params: [items] },
  { ...ingress, channel: 'chat-attachment:stage', result: { type: 'oneOf', variants: [
    { type: 'object', properties: { success: { type: 'boolean', literal: true }, path: { ...text, nonBlank: true } } },
    { type: 'object', properties: { success: { type: 'boolean', literal: false },
      code: { ...text, enum: ['invalid_source', 'forbidden', 'not_found', 'not_file', 'unsupported_type', 'copy_failed'] } } },
  ] } },
] as const satisfies readonly HostIpcEntry[];

export const IMAGE_CACHE_IPC = [
  { ...cleanup, channel: 'image-cache:cleanup-files', params: [items] },
  { ...cleanup, channel: 'image-cache:cleanup-session', params: [id] },
  { ...ingress, channel: 'image-cache:from-buffer', result: image },
  { ...ingress, channel: 'image-cache:from-path', result: image },
] as const satisfies readonly HostIpcEntry[];
