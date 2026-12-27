import type { AgentInputQueuedMessage, AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import {
  attachmentAddress, guestAttachmentIds, guestImages, isRow, rewritePersistedAttachments, sharedAddress, type Row,
} from '../device-link/sharedTaskAttachments.js';
import { draftImageKey } from '../maker-host/composerDraftsCore.js';
import { readDownloadedDraftImages } from './draftImageOrigins.js';

type StoredFile = AgentInputSerializedFile & Row;

function pairStoredFiles(
  stored: readonly AgentInputSerializedFile[],
  files: readonly unknown[],
  idOf: (file: StoredFile) => unknown = file => file.id,
): Array<StoredFile | undefined> {
  const remaining = stored.filter(isRow) as StoredFile[];
  const pairs = files.map((): StoredFile | undefined => undefined);
  for (const matchId of [true, false]) {
    files.forEach((file, index) => {
      if (pairs[index] || !isRow(file)) return;
      const address = attachmentAddress(file);
      if (!matchId && !address) return;
      const found = remaining.findIndex(row => attachmentAddress(row) === address
        && (matchId ? idOf(row) === file.id : !row.id || !file.id));
      if (found >= 0) [pairs[index]] = remaining.splice(found, 1);
    });
  }
  return pairs;
}

function restoreGuestAttachments(stored: AgentInputQueuedMessage | undefined, next: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const storedFiles = Array.isArray(stored?.files) ? stored.files : [];
  const aliases = stored ? guestAttachmentIds(stored as unknown as Row) : new Map<unknown, string>();
  const restoreFiles = <T>(values: readonly T[]): T[] => {
    const pairs = pairStoredFiles(storedFiles, values, file => aliases.get(file.id) ?? file.id);
    return values.map((value, index) => {
      if (!isRow(value)) return value;
      const { pathOrigin: _pathOrigin, requiredImage: _requiredImage, path: _path, url: _url, ...rest } = value as Row;
      const match = pairs[index];
      if (!match) {
        const address = attachmentAddress(value);
        return { ...rest, path: address ?? '', ...(address ? { url: address } : {}) } as T;
      }
      return {
        ...rest,
        id: match.id,
        path: match.path,
        ...(match.url ? { url: match.url } : {}),
        ...(match.pathOrigin ? { pathOrigin: match.pathOrigin } : {}),
        ...(match.requiredImage ? { requiredImage: match.requiredImage } : {}),
      } as T;
    });
  };
  const files = Array.isArray(next.files) ? restoreFiles(next.files) : undefined;
  const restoreReferences = (references: readonly unknown[]): unknown[] => {
    const remaining = (files ?? []).filter(isRow) as StoredFile[];
    return references.map(value => {
      if (!isRow(value)) return value;
      const address = sharedAddress(value.path);
      const matches = (file: StoredFile) => attachmentAddress(file) === address;
      const named = remaining.findIndex(file => matches(file) && file.name === value.name);
      const index = named >= 0 || !address ? named : remaining.findIndex(matches);
      return { ...value, path: index < 0 ? address ?? '' : remaining.splice(index, 1)[0]!.path };
    });
  };
  const chat = next.chatMessage as unknown as Row;
  return {
    ...next,
    ...(files ? { files } : {}),
    persistedContent: rewritePersistedAttachments(next.persistedContent, content =>
      Array.isArray(content.files) ? { files: restoreReferences(content.files) } : {}) as string,
    chatMessage: {
      ...chat,
      ...(Array.isArray(chat.images) ? { images: guestImages(chat.images, () => undefined) } : {}),
      ...(Array.isArray(chat.files) ? { files: restoreReferences(chat.files) } : {}),
      ...(Array.isArray(chat.retryFiles) ? { retryFiles: restoreFiles(chat.retryFiles) } : {}),
    } as unknown as AgentInputQueuedMessage['chatMessage'],
  };
}

export function stampAttachmentMarks(item: AgentInputQueuedMessage): void {
  const fromGuest = !!getDeviceLinkInvokeContext()?.sharedTask;
  let downloaded: ReadonlySet<string> | undefined;
  const isDownloaded = (file: Row) => {
    const address = file.category === 'image' ? attachmentAddress(file) : undefined;
    if (!address?.startsWith('cindy-media://')) return false;
    downloaded ??= readDownloadedDraftImages();
    return downloaded.has(draftImageKey(file.id, address));
  };
  const stamp = <T>(files: readonly T[]): T[] => files.map(file => {
    if (!isRow(file)) return file;
    const required = isDownloaded(file);
    if (!required && !('requiredImage' in file) && !(fromGuest && 'pathOrigin' in file)) return file;
    const { requiredImage: _requiredImage, ...next } = file as Row;
    if (fromGuest) delete next.pathOrigin;
    if (required) next.requiredImage = true;
    return next as T;
  });
  if (Array.isArray(item.files)) item.files = stamp(item.files);
  const chat = item.chatMessage as AgentInputQueuedMessage['chatMessage'] & { retryFiles?: unknown[] };
  if (Array.isArray(chat.retryFiles)) {
    item.chatMessage = { ...chat, retryFiles: stamp(chat.retryFiles) } as AgentInputQueuedMessage['chatMessage'];
  }
}

export function restoreEditedAttachments(
  stored: AgentInputQueuedMessage | undefined,
  next: AgentInputQueuedMessage,
  fromGuest: boolean,
): AgentInputQueuedMessage {
  if (fromGuest) return restoreGuestAttachments(stored, next);
  const storedFiles = Array.isArray(stored?.files) ? stored.files : [];
  if (!Array.isArray(next.files) || !storedFiles.some(file => isRow(file) && file.requiredImage)) return next;
  const pairs = pairStoredFiles(storedFiles, next.files);
  return {
    ...next,
    files: next.files.map((file, index) => {
      const match = pairs[index];
      return match?.requiredImage && attachmentAddress(match) ? { ...file, requiredImage: true as const } : file;
    }),
  };
}
