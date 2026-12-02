import path from 'node:path';
import type { BotGroupAttachment } from '../../shared/botGroupChat.js';

/** A group attachment enters a task through the same attachment path as a composed message. */
export function toGroupTaskFile(attachment: BotGroupAttachment) {
  return {
    id: attachment.id,
    name: attachment.name,
    originalName: attachment.name,
    path: attachment.path ?? attachment.url ?? '',
    ...(attachment.url ? { url: attachment.url } : {}),
    ext: path.extname(attachment.name).toLowerCase(),
    size: attachment.size,
    category: attachment.category,
    mimeType: attachment.mimeType,
    ...(attachment.annotated ? { annotated: true } : {}),
  };
}
