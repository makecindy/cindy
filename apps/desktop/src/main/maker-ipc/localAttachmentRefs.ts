import { getAgentInputAttachmentBlockType, type AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export type LocalAttachmentRefs = ReadonlyMap<string, { url: string; absPath: string }>;

function localizePersistedContent(content: string, refs: LocalAttachmentRefs): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
  const record = parsed as Record<string, unknown>;
  let changed = false;
  const localize = (key: 'images' | 'files', field: 'url' | 'path'): void => {
    const entries = record[key];
    if (!Array.isArray(entries)) return;
    record[key] = entries.map((entry: unknown) => {
      const ref = entry && typeof entry === 'object' ? (entry as Record<string, unknown>)[field] : undefined;
      const local = typeof ref === 'string' ? refs.get(ref) : undefined;
      if (!local) return entry;
      changed = true;
      return { ...(entry as object), [field]: field === 'url' ? local.url : local.absPath };
    });
  };
  localize('images', 'url');
  localize('files', 'path');
  return changed ? JSON.stringify(record) : content;
}

export function applyLocalAttachmentRefs(item: AgentInputQueuedMessage, refs: LocalAttachmentRefs): void {
  const localFor = (file: { url?: string; path?: string }) =>
    (file.url ? refs.get(file.url) : undefined) ?? (file.path ? refs.get(file.path) : undefined);
  const localizeFiles = (files: NonNullable<AgentInputQueuedMessage['files']>) => files.map((file) => {
    const local = localFor(file);
    if (!local) return file;
    return {
      ...file,
      url: local.url,
      path: local.absPath,
      ...(getAgentInputAttachmentBlockType(file.category, file.ext) === 'image'
        ? { pathOrigin: 'desktop-host' as const } : {}),
      base64: undefined,
    };
  });
  if (item.files) item.files = localizeFiles(item.files);
  if (item.contextFiles) item.contextFiles = localizeFiles(item.contextFiles);
  item.persistedContent = localizePersistedContent(item.persistedContent, refs);
  if (refs.size) {
    item.localizedAttachments = [
      ...(Array.isArray(item.localizedAttachments) ? item.localizedAttachments : []),
      ...Array.from(refs, ([source, local]) => ({ source, url: local.url, absPath: local.absPath })),
    ];
  }
  const { images, files } = item.chatMessage;
  item.chatMessage = {
    ...item.chatMessage,
    ...(images ? { images: images.map((image) => {
      const local = 'url' in image ? refs.get(image.url) : undefined;
      return local ? { ...image, url: local.url } : image;
    }) } : {}),
    ...(files ? { files: files.map((file) => {
      const local = localFor(file);
      return local ? { ...file, path: local.absPath, ...(file.url ? { url: local.url } : {}) } : file;
    }) } : {}),
  };
}

export function restoreSentAttachmentRefs<T>(item: T): T {
  if (!item || typeof item !== 'object' || !('localizedAttachments' in item)) return item;
  const { localizedAttachments, ...entry } = item as Record<string, unknown>;
  const sources = new Map<unknown, string>();
  for (const value of Array.isArray(localizedAttachments) ? localizedAttachments : []) {
    const { source, url, absPath } = (value ?? {}) as Record<string, unknown>;
    if (typeof source !== 'string') continue;
    const sent = sources.get(source) ?? source;
    sources.set(url, sent).set(absPath, sent);
  }
  const restore = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(restore);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key,
      (key === 'url' || key === 'path') && sources.has(child) ? sources.get(child) : restore(child),
    ]));
  };
  for (const key of ['files', 'contextFiles', 'chatMessage']) {
    if (entry[key]) entry[key] = restore(entry[key]);
  }
  if (typeof entry.persistedContent === 'string') {
    try {
      entry.persistedContent = JSON.stringify(restore(JSON.parse(entry.persistedContent)));
    } catch {}
  }
  return entry as T;
}
