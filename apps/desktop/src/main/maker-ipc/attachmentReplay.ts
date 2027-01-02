import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import {
  attachStoredAttachmentOrigins,
  cloneStoredAttachmentOrigins,
  collectStoredAttachmentOrigins,
  preservePersistedAttachmentOrigins,
  resolveStoredAttachmentRefs,
  restoreSentAttachmentRefs,
} from '../device-link/persistedAttachmentOrigins.js';
import { createSourceFileAccessError } from '../device-link/sourceFileError.js';
import { getAgentInputAttachmentBlockType, type AgentInputQueuedMessage, type AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { safeAttachmentDisplayName } from '../../shared/attachmentSafety.js';
import { createIpcError } from '../../shared/ipc-errors.js';

export { preservePersistedAttachmentOrigins, restoreSentAttachmentRefs };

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
  const existing = collectStoredAttachmentOrigins(item as unknown as Record<string, unknown>);
  const origins = cloneStoredAttachmentOrigins(existing);
  const sourceKeyFor = (file: { url?: string; path?: string }) =>
    (file.url && bySource.has(file.url) ? file.url : undefined)
    ?? (file.path && bySource.has(file.path) ? file.path : undefined);
  const localFor = (file: { url?: string; path?: string }) => {
    const key = sourceKeyFor(file);
    return key ? bySource.get(key) : undefined;
  };
  const replace = (file: AgentInputSerializedFile) => {
    const sourceKey = sourceKeyFor(file);
    const local = sourceKey ? bySource.get(sourceKey) : undefined;
    if (!local || !sourceKey) return file;
    const original = origins.sources.get(sourceKey) ?? sourceKey;
    const image = getAgentInputAttachmentBlockType(file.category, file.ext) === 'image';
    if (
      image &&
      (file.pathOrigin === undefined ||
        (typeof file.url === 'string' && origins.addedImageOrigins.has(file.url)) ||
        (typeof file.path === 'string' && origins.addedImageOrigins.has(file.path)))
    ) {
      origins.addedImageOrigins.add(local.url);
      origins.addedImageOrigins.add(local.absPath);
      origins.addedImageOriginOriginals.add(original);
    }
    const next = {
      ...file, path: local.absPath, url: local.url, base64: undefined,
      ...(image ? { pathOrigin: 'desktop-host' as const } : {}),
    };
    if (!image) {
      committedFiles.set(next, local.absPath);
      origins.committedOriginals.add(original);
    }
    attachStoredAttachmentOrigins(next, origins);
    return next;
  };
  if (item.files) item.files = item.files.map(replace);
  if (item.contextFiles) item.contextFiles = item.contextFiles.map(replace);
  const chat = { ...item.chatMessage };
  if (chat.content === item.persistedContent) chat.content = content;
  if (Array.isArray(chat.files)) chat.files = chat.files.map(file => {
    const local = file ? localFor(file) : undefined;
    if (!local) return file;
    const next = { ...file, path: local.absPath, url: local.url };
    attachStoredAttachmentOrigins(next, origins);
    return next;
  });
  if (Array.isArray(chat.images)) chat.images = chat.images.map(image => {
    const local = image && typeof image === 'object' && 'url' in image ? bySource.get(image.url) : undefined;
    if (!local) return image;
    const next = { ...image, url: local.url };
    attachStoredAttachmentOrigins(next, origins);
    return next;
  });
  for (const [source, local] of bySource) {
    const original = origins.sources.get(source) ?? source;
    origins.sources.set(local.url, original);
    origins.sources.set(local.absPath, original);
    origins.localized.set(original, local);
  }
  item.chatMessage = chat;
  item.persistedContent = content;
  if (origins.sources.size > 0) {
    attachStoredAttachmentOrigins(item, origins);
    attachStoredAttachmentOrigins(chat, origins);
  }
}

export function resolveRestoredAttachmentRefs<T>(previous: unknown, incoming: T): T {
  return resolveStoredAttachmentRefs(previous, incoming, (file, absPath) => {
    committedFiles.set(file as AgentInputSerializedFile, absPath);
  });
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
