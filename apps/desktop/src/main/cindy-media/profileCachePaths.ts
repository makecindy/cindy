import path from 'node:path';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';

export function chatAttachmentCacheRoot(profileDir: string): string {
  return path.join(profileDir, 'chat-attachment-cache');
}

export function chatAttachmentOwnerCacheRoot(profileDir: string, ownerId: string): string {
  return path.join(chatAttachmentCacheRoot(profileDir), dataOwnerStorageKey(ownerId));
}
