import { createHash } from 'node:crypto';
import { extForMime, supportedMime } from './blobStore.js';
import { sniffMediaMime } from './sniffMediaMime.js';
import {
  PLUGIN_ATTACHMENT_MAX_BYTES,
  pluginAttachmentBytes,
  validPluginMessageAttachmentSet,
  type PluginMessageAttachment,
} from '../../shared/pluginAttachments.js';

export interface PluginMessageItem {
  buffer: Buffer;
  mimeType: string;
  hash: string;
  name: string;
  kind: 'image' | 'media' | 'file';
}
export const FILE_MIME = 'application/octet-stream';
export const invalidAttachment = () => Object.assign(new Error('INVALID_ATTACHMENTS'), { code: 'INVALID_ATTACHMENTS' });
function parseItem(item: PluginMessageAttachment): PluginMessageItem {
  const buffer = Buffer.from(item.base64, 'base64');
  if (buffer.toString('base64') !== item.base64) throw invalidAttachment();
  const sniffed = sniffMediaMime(buffer);
  const media = sniffed && supportedMime(sniffed) ? sniffed : null;
  const kind = !media ? 'file' : media.startsWith('image/') ? 'image' : 'media';
  const fallback = kind === 'file' ? 'attachment'
    : `${kind === 'image' ? 'image' : media!.startsWith('video/') ? 'video' : media!.startsWith('audio/') ? 'audio' : 'media'}${extForMime(media!) ?? ''}`;
  return { buffer, mimeType: media ?? FILE_MIME, hash: createHash('sha256').update(buffer).digest('hex'),
    name: item.name ?? fallback, kind };
}

let inFlightBytes = 0;
export async function withParsedPluginMessageAttachments<T>(
  value: unknown,
  use: (items: PluginMessageItem[], contextItems: PluginMessageItem[]) => Promise<T>,
  contextValue?: unknown,
): Promise<T> {
  if (!validPluginMessageAttachmentSet(value, contextValue)) throw invalidAttachment();
  const attachments = value as PluginMessageAttachment[] | undefined;
  const context = contextValue as PluginMessageAttachment[] | undefined;
  const bytes = pluginAttachmentBytes(attachments, context);
  if (inFlightBytes + bytes > PLUGIN_ATTACHMENT_MAX_BYTES * 2)
    throw Object.assign(new Error('TASK_BUSY'), { code: 'TASK_BUSY', retryable: true });
  inFlightBytes += bytes;
  try {
    return await use((attachments ?? []).map(parseItem), (context ?? []).map(parseItem));
  } finally {
    inFlightBytes -= bytes;
  }
}
