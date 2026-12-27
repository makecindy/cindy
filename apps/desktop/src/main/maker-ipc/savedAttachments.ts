import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';

export type SavedAttachment = { url: string; absPath: string };
export type SavedAttachments = ReadonlyMap<string, SavedAttachment>;

export function trustedManagedImageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.startsWith('xdt-image://')) return value;
  if (value.startsWith('cindy-media://blobs/')) return value;
  return undefined;
}

export function isQueuedImageFile(file: { type?: unknown; category?: unknown; ext?: unknown }): boolean {
  if (file.type === 'image') return true;
  return (
    file.category === 'image'
    && typeof file.ext === 'string'
    && file.ext.toLowerCase() !== '.gif'
  );
}

function lookup(saved: SavedAttachments, ref: unknown): SavedAttachment | undefined {
  return typeof ref === 'string' ? saved.get(ref) : undefined;
}

export function localizeMessageBlocks<T>(content: readonly T[], saved: SavedAttachments, required: boolean): T[] {
  return content.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const block = raw as { type?: unknown; path?: unknown };
    const isImage = block.type === 'image';
    const local = isImage || block.type === 'file' ? lookup(saved, block.path) : undefined;
    if (!local) return raw;
    return {
      ...raw,
      path: isImage ? trustedManagedImageUrl(local.url) ?? local.absPath : local.absPath,
      ...(isImage ? { pathOrigin: 'desktop-host' as const } : {}),
      ...(isImage && required ? { requiredImage: true as const } : {}),
      base64: undefined,
    };
  });
}

export function localizeUserMessage<T>(message: T, saved: SavedAttachments): T {
  if (!message || typeof message !== 'object') return message;
  const { content } = message as { content?: unknown };
  return Array.isArray(content) ? { ...message, content: localizeMessageBlocks(content, saved, true) } : message;
}

function localizeImages<T extends object>(images: readonly T[], saved: SavedAttachments): T[] {
  return images.map(image => {
    const local = lookup(saved, (image as { url?: unknown } | null)?.url);
    return local ? { ...image, url: local.url } : image;
  });
}

function localizeListedFiles<T extends object>(files: readonly T[], saved: SavedAttachments): T[] {
  return files.map(file => {
    const { path, url } = (file ?? {}) as { path?: unknown; url?: unknown };
    const localPath = lookup(saved, path);
    const localUrl = lookup(saved, url);
    if (!localPath && !localUrl) return file;
    return {
      ...file,
      ...(localPath ? { path: localPath.absPath } : {}),
      ...(localUrl ? { url: localUrl.url } : {}),
    };
  });
}

function localizeQueuedFiles<T extends object>(files: readonly T[], saved: SavedAttachments): T[] {
  return files.map(file => {
    const { path, url } = (file ?? {}) as { path?: unknown; url?: unknown };
    const local = lookup(saved, url) ?? (trustedManagedImageUrl(url) ? undefined : lookup(saved, path));
    if (!local) return file;
    return {
      ...file,
      url: local.url,
      path: local.absPath,
      ...(isQueuedImageFile(file) ? { pathOrigin: 'desktop-host' as const, requiredImage: true as const } : {}),
      base64: undefined,
    };
  });
}

export function localizePersistedContent(json: string, saved: SavedAttachments): string {
  let parsed: { images?: unknown; files?: unknown } | null;
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return json;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json;
  const images = Array.isArray(parsed.images) ? parsed.images as object[] : [];
  const files = Array.isArray(parsed.files) ? parsed.files as object[] : [];
  const nextImages = localizeImages(images, saved);
  const nextFiles = localizeListedFiles(files, saved);
  if (nextImages.every((image, i) => image === images[i]) && nextFiles.every((file, i) => file === files[i])) return json;
  return JSON.stringify({
    ...parsed,
    ...(images.length > 0 ? { images: nextImages } : {}),
    ...(files.length > 0 ? { files: nextFiles } : {}),
  });
}

export function applySavedAttachments(item: AgentInputQueuedMessage, saved: SavedAttachments): void {
  const chat = item.chatMessage as AgentInputQueuedMessage['chatMessage'] & { retryFiles?: object[] };
  Object.assign(item, {
    ...(Array.isArray(item.files) ? { files: localizeQueuedFiles(item.files, saved) } : {}),
    ...(Array.isArray(item.contextFiles) ? { contextFiles: localizeQueuedFiles(item.contextFiles, saved) } : {}),
    persistedContent: localizePersistedContent(item.persistedContent, saved),
    chatMessage: {
      ...chat,
      ...(Array.isArray(chat.images) ? { images: localizeImages(chat.images, saved) } : {}),
      ...(Array.isArray(chat.files) ? { files: localizeListedFiles(chat.files, saved) } : {}),
      ...(Array.isArray(chat.retryFiles) ? { retryFiles: localizeQueuedFiles(chat.retryFiles, saved) } : {}),
    },
  });
}
