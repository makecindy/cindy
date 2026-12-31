import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createSourceFileAccessError } from '../device-link/sourceFileError.js';
import { getAgentInputAttachmentBlockType, type AgentInputQueuedMessage, type AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { safeAttachmentDisplayName } from '../../shared/attachmentSafety.js';
import { createIpcError } from '../../shared/ipc-errors.js';

export type MaterializedRef = { url: string; absPath: string };
export type MaterializedAttachments = ReadonlyMap<string, MaterializedRef>;
export type OnInputPersisted = (signal?: AbortSignal, attachments?: {
  sessionId: string;
  clientId: string;
  content: string;
  bySource: MaterializedAttachments;
}) => void | Promise<void>;

const committedFiles = new WeakMap<AgentInputSerializedFile, string>();

export function applyPersistedAttachments(
  item: AgentInputQueuedMessage,
  content: string,
  bySource: MaterializedAttachments,
): void {
  const replace = (file: AgentInputSerializedFile) => {
    const local = bySource.get(file.url || file.path);
    if (!local) return file;
    const image = getAgentInputAttachmentBlockType(file.category, file.ext) === 'image';
    const next = {
      ...file, path: local.absPath, url: local.url, base64: undefined,
      ...(image ? { pathOrigin: 'desktop-host' as const } : {}),
    };
    if (!image) committedFiles.set(next, local.absPath);
    return next;
  };
  if (item.files) item.files = item.files.map(replace);
  if (item.contextFiles) item.contextFiles = item.contextFiles.map(replace);
  const chat = { ...item.chatMessage };
  if (chat.content === item.persistedContent) chat.content = content;
  if (Array.isArray(chat.files)) chat.files = chat.files.map(file => {
    const local = file && bySource.get(file.url || file.path);
    return local ? { ...file, path: local.absPath, url: local.url } : file;
  });
  if (Array.isArray(chat.images)) chat.images = chat.images.map(image => {
    const local = image && typeof image === 'object' && 'url' in image && bySource.get(image.url);
    return local ? { ...image, url: local.url } : image;
  });
  item.chatMessage = chat;
  item.persistedContent = content;
}

export function persistedAttachmentError(item: AgentInputQueuedMessage): Promise<string | undefined> | undefined {
  const checks = [...(item.files ?? []), ...(item.contextFiles ?? [])].flatMap(file => {
    const path = committedFiles.get(file);
    if (!path) return [];
    return [access(path, constants.R_OK).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return createIpcError('ATTACHMENT_SOURCE_UNAVAILABLE', safeAttachmentDisplayName(file.name) ?? '').message;
      }
      return createSourceFileAccessError().message;
    })];
  });
  if (checks.length) return Promise.all(checks).then(errors => errors.find((error): error is string => typeof error === 'string'));
}

export const ACCEPTED_ATTACHMENT_REPLAY = Symbol('accepted attachment replay');
export function acceptedAttachmentReplay(options: unknown): typeof ACCEPTED_ATTACHMENT_REPLAY | undefined {
  return typeof options === 'object' && options !== null &&
    Reflect.get(options, ACCEPTED_ATTACHMENT_REPLAY) === true ? ACCEPTED_ATTACHMENT_REPLAY : undefined;
}
