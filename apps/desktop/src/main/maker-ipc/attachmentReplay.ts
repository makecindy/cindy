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

interface StoredAttachmentOrigins {
  sources: Map<string, string>;
  addedImageOrigins: Set<string>;
}

const committedFiles = new WeakMap<AgentInputSerializedFile, string>();
const persistedAttachmentOrigins = new WeakMap<object, StoredAttachmentOrigins>();

function collectStoredOrigins(record: Record<string, unknown>): StoredAttachmentOrigins | null {
  const found = new Set<StoredAttachmentOrigins>();
  const collect = (candidate: unknown) => {
    if (!candidate || typeof candidate !== 'object') return;
    const origins = persistedAttachmentOrigins.get(candidate);
    if (origins && origins.sources.size > 0) found.add(origins);
  };
  collect(record);
  if (Array.isArray(record.files)) record.files.forEach(collect);
  if (Array.isArray(record.contextFiles)) record.contextFiles.forEach(collect);
  if (record.chatMessage && typeof record.chatMessage === 'object' && !Array.isArray(record.chatMessage)) {
    const chat = record.chatMessage as Record<string, unknown>;
    collect(chat);
    if (Array.isArray(chat.files)) chat.files.forEach(collect);
    if (Array.isArray(chat.images)) chat.images.forEach(collect);
  }
  if (found.size === 0) return null;
  if (found.size === 1) return found.values().next().value!;
  const sources = new Map<string, string>();
  const addedImageOrigins = new Set<string>();
  for (const origins of found) {
    for (const [key, value] of origins.sources) sources.set(key, value);
    for (const key of origins.addedImageOrigins) addedImageOrigins.add(key);
  }
  return { sources, addedImageOrigins };
}

function restoreJsonContent(raw: string, restore: (value: unknown) => unknown): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    const restored = restore(parsed);
    return restored === parsed ? raw : JSON.stringify(restored);
  } catch {
    return raw;
  }
}

export function applyPersistedAttachments(
  item: AgentInputQueuedMessage,
  content: string,
  bySource: MaterializedAttachments,
): void {
  const existing = collectStoredOrigins(item as unknown as Record<string, unknown>);
  const origins: StoredAttachmentOrigins = {
    sources: new Map(existing?.sources),
    addedImageOrigins: new Set(existing?.addedImageOrigins),
  };
  const localFor = (file: { url?: string; path?: string }) =>
    (file.url ? bySource.get(file.url) : undefined) ?? (file.path ? bySource.get(file.path) : undefined);
  const replace = (file: AgentInputSerializedFile) => {
    const local = localFor(file);
    if (!local) return file;
    const image = getAgentInputAttachmentBlockType(file.category, file.ext) === 'image';
    if (
      image &&
      (file.pathOrigin === undefined ||
        (typeof file.url === 'string' && origins.addedImageOrigins.has(file.url)) ||
        (typeof file.path === 'string' && origins.addedImageOrigins.has(file.path)))
    ) {
      origins.addedImageOrigins.add(local.url);
      origins.addedImageOrigins.add(local.absPath);
    }
    const next = {
      ...file, path: local.absPath, url: local.url, base64: undefined,
      ...(image ? { pathOrigin: 'desktop-host' as const } : {}),
    };
    if (!image) committedFiles.set(next, local.absPath);
    persistedAttachmentOrigins.set(next, origins);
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
    persistedAttachmentOrigins.set(next, origins);
    return next;
  });
  if (Array.isArray(chat.images)) chat.images = chat.images.map(image => {
    const local = image && typeof image === 'object' && 'url' in image ? bySource.get(image.url) : undefined;
    if (!local) return image;
    const next = { ...image, url: local.url };
    persistedAttachmentOrigins.set(next, origins);
    return next;
  });
  for (const [source, local] of bySource) {
    const original = origins.sources.get(source) ?? source;
    origins.sources.set(local.url, original);
    origins.sources.set(local.absPath, original);
  }
  item.chatMessage = chat;
  item.persistedContent = content;
  if (origins.sources.size > 0) {
    persistedAttachmentOrigins.set(item, origins);
    persistedAttachmentOrigins.set(chat, origins);
  }
}

export function restoreSentAttachmentRefs<T>(item: T): T {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  const origins = collectStoredOrigins(record);
  if (!origins || origins.sources.size === 0) return item;

  const restore = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      let arrayChanged = false;
      const mapped = value.map((child) => {
        const next = restore(child);
        if (next !== child) arrayChanged = true;
        return next;
      });
      return arrayChanged ? mapped : value;
    }
    if (!value || typeof value !== 'object') return value;
    const obj = value as Record<string, unknown>;
    const dropAddedOrigin =
      obj.pathOrigin === 'desktop-host' &&
      ((typeof obj.url === 'string' && origins.addedImageOrigins.has(obj.url)) ||
        (typeof obj.path === 'string' && origins.addedImageOrigins.has(obj.path)));
    let objChanged = dropAddedOrigin;
    const nextEntries: Array<[string, unknown]> = [];
    for (const [key, child] of Object.entries(obj)) {
      if (dropAddedOrigin && key === 'pathOrigin') continue;
      if ((key === 'url' || key === 'path') && typeof child === 'string' && origins.sources.has(child)) {
        const original = origins.sources.get(child);
        if (original !== child) objChanged = true;
        nextEntries.push([key, original]);
      } else {
        const nextChild = restore(child);
        if (nextChild !== child) objChanged = true;
        nextEntries.push([key, nextChild]);
      }
    }
    return objChanged ? Object.fromEntries(nextEntries) : value;
  };

  let changed = false;
  const entry: Record<string, unknown> = { ...record };
  for (const key of ['files', 'contextFiles']) {
    if (entry[key]) {
      const next = restore(entry[key]);
      if (next !== entry[key]) {
        entry[key] = next;
        changed = true;
      }
    }
  }
  if (entry.chatMessage && typeof entry.chatMessage === 'object' && !Array.isArray(entry.chatMessage)) {
    let nextChat = restore(entry.chatMessage) as Record<string, unknown>;
    if (nextChat !== entry.chatMessage) changed = true;
    if (typeof nextChat.content === 'string') {
      const restoredChatContent = restoreJsonContent(nextChat.content, restore);
      if (restoredChatContent !== nextChat.content) {
        nextChat = { ...nextChat, content: restoredChatContent };
        changed = true;
      }
    }
    entry.chatMessage = nextChat;
  }
  if (typeof entry.persistedContent === 'string') {
    const restoredPersisted = restoreJsonContent(entry.persistedContent, restore);
    if (restoredPersisted !== entry.persistedContent) {
      entry.persistedContent = restoredPersisted;
      changed = true;
    }
  }
  return changed ? (entry as T) : item;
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
