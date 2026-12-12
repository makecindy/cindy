import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true } as const;
const mime = { ...text, enum: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] } as const;
const localWrite = {
  audience: ['local'], contractVersion: 1, access: 'write', sender: 'trusted-app-renderer', nativeOnly: true,
} as const;
const transfer: HostIpcSchema = {
  type: 'object', properties: { sessionId: id, transferId: id, digest: id, mimeType: mime, name: id, ext: { ...text, enum: ['.png', '.jpg', '.jpeg', '.gif', '.webp'] } },
};

export const MEDIA_PLAN_IPC: readonly HostIpcEntry[] = [
  { ...localWrite, channel: 'maker:images:retry', params: [id, id], result: { type: 'void' } },
  {
    ...localWrite, channel: 'maker:write-plan-file',
    params: [{ type: 'object', properties: { sessionId: id, requestId: id, planFilePath: id, content: text } }],
    result: { type: 'object', properties: { success: { type: 'boolean' }, error: { ...text, optional: true } } },
  },
  {
    ...localWrite, channel: 'media:cache-for-session',
    params: [{ type: 'oneOf', variants: [{ type: 'object', properties: { sessionId: id, url: id } }, transfer] }],
    result: { type: 'object', properties: { url: text, name: text, ext: text, mimeType: mime, size: { type: 'number' } } },
  },
];
