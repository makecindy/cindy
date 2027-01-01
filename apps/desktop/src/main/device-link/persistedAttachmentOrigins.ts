import { parseCanonicalCindyMediaBlobUrl } from '../../shared/managedAttachmentRef.js';

export interface PersistedAttachmentRef {
  url: string;
  absPath: string;
}

export interface StoredAttachmentOrigins {
  sources: Map<string, string>;
  localized: Map<string, PersistedAttachmentRef>;
  addedImageOrigins: Set<string>;
  addedImageOriginOriginals: Set<string>;
  committedOriginals: Set<string>;
}

const persistedAttachmentOrigins = new WeakMap<object, StoredAttachmentOrigins>();

function mergeStoredAttachmentOrigins(groups: Iterable<StoredAttachmentOrigins>): StoredAttachmentOrigins {
  const sources = new Map<string, string>();
  const localized = new Map<string, PersistedAttachmentRef>();
  const addedImageOrigins = new Set<string>();
  const addedImageOriginOriginals = new Set<string>();
  const committedOriginals = new Set<string>();
  for (const origins of groups) {
    for (const [key, value] of origins.sources) sources.set(key, value);
    for (const [key, value] of origins.localized) localized.set(key, value);
    for (const key of origins.addedImageOrigins) addedImageOrigins.add(key);
    for (const key of origins.addedImageOriginOriginals) addedImageOriginOriginals.add(key);
    for (const key of origins.committedOriginals) committedOriginals.add(key);
  }
  return { sources, localized, addedImageOrigins, addedImageOriginOriginals, committedOriginals };
}

export function cloneStoredAttachmentOrigins(existing: StoredAttachmentOrigins | null): StoredAttachmentOrigins {
  return {
    sources: new Map(existing?.sources),
    localized: new Map(existing?.localized),
    addedImageOrigins: new Set(existing?.addedImageOrigins),
    addedImageOriginOriginals: new Set(existing?.addedImageOriginOriginals),
    committedOriginals: new Set(existing?.committedOriginals),
  };
}

export function attachStoredAttachmentOrigins(target: object, origins: StoredAttachmentOrigins): void {
  persistedAttachmentOrigins.set(target, origins);
}

export function collectStoredAttachmentOrigins(record: Record<string, unknown>): StoredAttachmentOrigins | null {
  const found = new Set<StoredAttachmentOrigins>();
  const collect = (candidate: unknown) => {
    if (!candidate || typeof candidate !== 'object') return;
    const origins = persistedAttachmentOrigins.get(candidate);
    if (origins && (origins.sources.size > 0 || origins.localized.size > 0)) found.add(origins);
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
  return mergeStoredAttachmentOrigins(found);
}

export function preservePersistedAttachmentOrigins(source: unknown, target: unknown): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return;
  const sourceOrigins = collectStoredAttachmentOrigins(source as Record<string, unknown>);
  if (!sourceOrigins) return;
  const targetOrigins = collectStoredAttachmentOrigins(target as Record<string, unknown>);
  const combined =
    targetOrigins && targetOrigins !== sourceOrigins
      ? mergeStoredAttachmentOrigins([sourceOrigins, targetOrigins])
      : sourceOrigins;
  persistedAttachmentOrigins.set(target, combined);
  const targetRecord = target as Record<string, unknown>;
  if (targetRecord.chatMessage && typeof targetRecord.chatMessage === 'object' && !Array.isArray(targetRecord.chatMessage)) {
    persistedAttachmentOrigins.set(targetRecord.chatMessage, combined);
  }
}

function transformJsonContent(raw: string, transform: (value: unknown) => unknown): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    const updated = transform(parsed);
    return updated === parsed ? raw : JSON.stringify(updated);
  } catch {
    return raw;
  }
}

function guestAttachmentRef(origins: StoredAttachmentOrigins, original: string): string {
  return parseCanonicalCindyMediaBlobUrl(origins.localized.get(original)?.url)?.url ?? original;
}

export function restoreSentAttachmentRefs<T>(item: T): T {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const record = item as Record<string, unknown>;
  const origins = collectStoredAttachmentOrigins(record);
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
        const ref = guestAttachmentRef(origins, origins.sources.get(child)!);
        if (ref !== child) objChanged = true;
        nextEntries.push([key, ref]);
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
      const restoredChatContent = transformJsonContent(nextChat.content, restore);
      if (restoredChatContent !== nextChat.content) {
        nextChat = { ...nextChat, content: restoredChatContent };
        changed = true;
      }
    }
    entry.chatMessage = nextChat;
  }
  if (typeof entry.persistedContent === 'string') {
    const restoredPersisted = transformJsonContent(entry.persistedContent, restore);
    if (restoredPersisted !== entry.persistedContent) {
      entry.persistedContent = restoredPersisted;
      changed = true;
    }
  }
  return changed ? (entry as T) : item;
}

export function resolveStoredAttachmentRefs<T>(
  previous: unknown,
  incoming: T,
  onCommittedFile?: (file: object, absPath: string) => void,
): T {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return incoming;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming;
  const origins = collectStoredAttachmentOrigins(previous as Record<string, unknown>);
  if (!origins || origins.localized.size === 0) return incoming;

  const originalFor = (ref: unknown): string | undefined => {
    if (typeof ref !== 'string') return undefined;
    if (origins.localized.has(ref)) return ref;
    const original = origins.sources.get(ref);
    return original && guestAttachmentRef(origins, original) === ref ? original : undefined;
  };

  const resolveValue = (value: unknown, attachOrigins: boolean): unknown => {
    if (Array.isArray(value)) {
      let arrayChanged = false;
      const mapped = value.map((child) => {
        const next = resolveValue(child, attachOrigins);
        if (next !== child) arrayChanged = true;
        return next;
      });
      return arrayChanged ? mapped : value;
    }
    if (!value || typeof value !== 'object') return value;
    const obj = value as Record<string, unknown>;
    let objChanged = false;
    const nextEntries: Array<[string, unknown]> = [];
    for (const [key, child] of Object.entries(obj)) {
      const original = key === 'url' || key === 'path' ? originalFor(child) : undefined;
      const local = original ? origins.localized.get(original) : undefined;
      if (local) {
        const ref = key === 'url' ? local.url : local.absPath;
        if (ref !== child) objChanged = true;
        nextEntries.push([key, ref]);
      } else {
        const nextChild = resolveValue(child, attachOrigins);
        if (nextChild !== child) objChanged = true;
        nextEntries.push([key, nextChild]);
      }
    }
    if (!objChanged) return value;
    const next = Object.fromEntries(nextEntries);
    if (attachOrigins) persistedAttachmentOrigins.set(next, origins);
    return next;
  };

  const resolveFileEntries = (list: unknown): unknown => {
    if (!Array.isArray(list)) return list;
    let arrayChanged = false;
    const mapped = list.map((file) => {
      if (!file || typeof file !== 'object' || Array.isArray(file)) return file;
      const obj = file as Record<string, unknown>;
      const urlOriginal = originalFor(obj.url);
      const pathOriginal = originalFor(obj.path);
      const urlLocal = urlOriginal ? origins.localized.get(urlOriginal) : undefined;
      const pathLocal = pathOriginal ? origins.localized.get(pathOriginal) : undefined;
      const local = urlLocal ?? pathLocal;
      if (!local) return file;
      const nextUrl = (urlLocal ?? local).url;
      const nextPath = (pathLocal ?? local).absPath;
      const restoreOrigin =
        obj.pathOrigin === undefined &&
        ((urlOriginal !== undefined && origins.addedImageOriginOriginals.has(urlOriginal)) ||
          (pathOriginal !== undefined && origins.addedImageOriginOriginals.has(pathOriginal)));
      if (obj.url === nextUrl && obj.path === nextPath && !restoreOrigin) return file;
      const next: Record<string, unknown> = {
        ...obj,
        path: nextPath,
        url: nextUrl,
        ...(restoreOrigin ? { pathOrigin: 'desktop-host' } : {}),
      };
      if ('base64' in next) next.base64 = undefined;
      persistedAttachmentOrigins.set(next, origins);
      const committed =
        (urlOriginal !== undefined && origins.committedOriginals.has(urlOriginal)) ||
        (pathOriginal !== undefined && origins.committedOriginals.has(pathOriginal));
      if (committed) onCommittedFile?.(next, nextPath);
      arrayChanged = true;
      return next;
    });
    return arrayChanged ? mapped : list;
  };

  const record = incoming as Record<string, unknown>;
  let changed = false;
  const entry: Record<string, unknown> = { ...record };
  for (const key of ['files', 'contextFiles']) {
    if (entry[key]) {
      const next = resolveFileEntries(entry[key]);
      if (next !== entry[key]) {
        entry[key] = next;
        changed = true;
      }
    }
  }
  if (entry.chatMessage && typeof entry.chatMessage === 'object' && !Array.isArray(entry.chatMessage)) {
    let nextChat = resolveValue(entry.chatMessage, true) as Record<string, unknown>;
    if (nextChat !== entry.chatMessage) changed = true;
    if (typeof nextChat.content === 'string') {
      const resolvedChatContent = transformJsonContent(nextChat.content, (value) => resolveValue(value, false));
      if (resolvedChatContent !== nextChat.content) {
        nextChat = { ...nextChat, content: resolvedChatContent };
        changed = true;
      }
    }
    if (nextChat !== entry.chatMessage) {
      persistedAttachmentOrigins.set(nextChat, origins);
      entry.chatMessage = nextChat;
    }
  }
  if (typeof entry.persistedContent === 'string') {
    const resolvedPersisted = transformJsonContent(entry.persistedContent, (value) => resolveValue(value, false));
    if (resolvedPersisted !== entry.persistedContent) {
      entry.persistedContent = resolvedPersisted;
      changed = true;
    }
  }
  if (!changed) return incoming;
  persistedAttachmentOrigins.set(entry, origins);
  return entry as T;
}
