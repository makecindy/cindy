import type { AgentInputQueuedMessage, AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import {
  attachmentAddress, guestImages, isRow, rewritePersistedAttachments, sharedAddress, type Row,
} from '../device-link/sharedTaskAttachments.js';

function restoreGuestAttachments(stored: readonly AgentInputSerializedFile[], next: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const storedRows = stored.filter(isRow).map(file => ({ file, address: attachmentAddress(file) }));
  const restoreFile = <T>(value: T): T => {
    if (!isRow(value)) return value;
    const { pathOrigin: _pathOrigin, requiredImage: _requiredImage, path: _path, url: _url, ...rest } = value as Row;
    const address = attachmentAddress(value);
    const match = storedRows.find(row => address ? row.address === address : !row.address && row.file.id === value.id)?.file;
    if (!match) return { ...rest, path: address ?? '', ...(address ? { url: address } : {}) } as T;
    return {
      ...rest,
      path: match.path,
      ...(match.url ? { url: match.url } : {}),
      ...(match.pathOrigin ? { pathOrigin: match.pathOrigin } : {}),
      ...(match.requiredImage ? { requiredImage: match.requiredImage } : {}),
    } as T;
  };
  const files = next.files?.map(restoreFile);
  const restoreReferences = (references: readonly unknown[]): unknown[] => {
    const unaddressed = (files ?? []).filter(file => isRow(file) && file.path && !attachmentAddress(file));
    return references.map(value => {
      if (!isRow(value)) return value;
      const address = sharedAddress(value.path);
      if (address) return { ...value, path: storedRows.find(row => row.address === address)?.file.path ?? address };
      const index = unaddressed.findIndex(file => file.name === value.name);
      return { ...value, path: index < 0 ? '' : unaddressed.splice(index, 1)[0]!.path };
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
      ...(Array.isArray(chat.retryFiles) ? { retryFiles: chat.retryFiles.map(restoreFile) } : {}),
    } as unknown as AgentInputQueuedMessage['chatMessage'],
  };
}

export function dropClaimedAttachmentMarks(item: AgentInputQueuedMessage): void {
  const drop = <T>(files: readonly T[]): T[] => files.map(file => {
    if (!isRow(file) || !('requiredImage' in file)) return file;
    const { requiredImage: _requiredImage, ...rest } = file as Row;
    return rest as T;
  });
  if (Array.isArray(item.files)) item.files = drop(item.files);
  const chat = item.chatMessage as AgentInputQueuedMessage['chatMessage'] & { retryFiles?: unknown[] };
  if (Array.isArray(chat.retryFiles)) {
    item.chatMessage = { ...chat, retryFiles: drop(chat.retryFiles) } as AgentInputQueuedMessage['chatMessage'];
  }
}

export function restoreEditedAttachments(
  stored: AgentInputQueuedMessage | undefined,
  next: AgentInputQueuedMessage,
  fromGuest: boolean,
): AgentInputQueuedMessage {
  const storedFiles = Array.isArray(stored?.files) ? stored.files : [];
  if (fromGuest) return restoreGuestAttachments(storedFiles, next);
  const required = new Set(storedFiles.flatMap(file => isRow(file) && file.requiredImage ? [attachmentAddress(file)] : []));
  if (!required.size || !Array.isArray(next.files)) return next;
  return {
    ...next,
    files: next.files.map(file => {
      const address = isRow(file) ? attachmentAddress(file) : undefined;
      return address && required.has(address) ? { ...file, requiredImage: true as const } : file;
    }),
  };
}
