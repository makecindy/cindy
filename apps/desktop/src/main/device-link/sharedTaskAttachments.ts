import { isAttachmentOssRef, isPeerAttachmentRef } from '@cindy/device-link';

export type Row = Record<string, unknown>;
type AddressLookup = (path: string) => string | undefined;

const GUEST_ATTACHMENT_FIELDS = [
  'id', 'name', 'ext', 'size', 'sha256', 'category', 'type', 'mimeType', 'originalName', 'base64', 'textContent',
  'truncated', 'annotated', 'baseAnnotated', 'annotationStrokes', 'annotationMarks', 'annotationImageSize',
  'annotationRegions', 'annotationCrop', 'cacheUrlShared', 'stagedPathShared',
] as const;

export function isRow<T>(value: T): value is T & Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function trustedManagedImageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.startsWith('xdt-image://')) return value;
  if (value.startsWith('cindy-media://blobs/')) return value;
  return undefined;
}

export function sharedAddress(value: unknown): string | undefined {
  return trustedManagedImageUrl(value) ?? (isAttachmentOssRef(value) || isPeerAttachmentRef(value) ? value as string : undefined);
}

export function attachmentAddress(file: Row): string | undefined {
  return sharedAddress(file.url) ?? sharedAddress(file.path);
}

export function guestAttachmentIds(item: Row): ReadonlyMap<unknown, string> {
  const chat = isRow(item.chatMessage) ? item.chatMessage : undefined;
  const aliases = new Map<unknown, string>();
  for (const list of [item.files, item.contextFiles, chat?.retryFiles, chat?.files, chat?.images]) {
    for (const file of Array.isArray(list) ? list : []) {
      if (!isRow(file) || typeof file.id !== 'string' || !/[\\/]|%2f|%5c/i.test(file.id) || aliases.has(file.id)) continue;
      aliases.set(file.id, 'saved-attachment-' + (aliases.size + 1));
    }
  }
  return aliases;
}

function guestAttachment(value: unknown, addressOf: AddressLookup, ids?: ReadonlyMap<unknown, string>): unknown {
  if (!isRow(value)) return value;
  const address = attachmentAddress(value) ?? (typeof value.path === 'string' ? addressOf(value.path) : undefined);
  const next: Row = {};
  for (const key of GUEST_ATTACHMENT_FIELDS) if (value[key] !== undefined) next[key] = value[key];
  if (ids?.has(value.id)) next.id = ids.get(value.id);
  if ('path' in value) next.path = address ?? '';
  if (address && value.url !== undefined) next.url = address;
  const source = sharedAddress(value.annotationSourceUrl);
  if (source) next.annotationSourceUrl = source;
  return next;
}

export function guestImages(images: readonly unknown[], addressOf: AddressLookup, ids?: ReadonlyMap<unknown, string>): unknown[] {
  return images.map(image => guestAttachment(image, addressOf, ids))
    .filter(image => !isRow(image) || image.url !== undefined || image.base64 !== undefined);
}

export function rewritePersistedAttachments(json: unknown, rewrite: (content: Row) => Row): unknown {
  if (typeof json !== 'string') return json;
  let content: unknown;
  try { content = JSON.parse(json); } catch { return json; }
  if (!isRow(content) || !Array.isArray(content.images) && !Array.isArray(content.files)) return json;
  return JSON.stringify({ ...content, ...rewrite(content) });
}

export function redactQueuedAttachmentsForGuest(item: Row): Row {
  const chat = isRow(item.chatMessage) ? item.chatMessage : undefined;
  const addresses = new Map<string, string>();
  for (const list of [item.files, item.contextFiles, chat?.retryFiles]) {
    for (const file of Array.isArray(list) ? list : []) {
      const address = isRow(file) ? attachmentAddress(file) : undefined;
      if (address && typeof file.path === 'string') addresses.set(file.path, address);
    }
  }
  const addressOf: AddressLookup = path => addresses.get(path);
  const ids = guestAttachmentIds(item);
  const redactLists = (row: Row, fileKeys: readonly string[]): Row => {
    const next: Row = {};
    if (Array.isArray(row.images)) next.images = guestImages(row.images, addressOf, ids);
    for (const key of fileKeys) {
      if (Array.isArray(row[key])) next[key] = (row[key] as unknown[]).map(file => guestAttachment(file, addressOf, ids));
    }
    return next;
  };
  const lists = redactLists(item, ['files', 'contextFiles']);
  const chatLists = chat ? redactLists(chat, ['files', 'retryFiles']) : {};
  const persistedContent = rewritePersistedAttachments(item.persistedContent, content => redactLists(content, ['files']));
  if (!Object.keys(lists).length && !Object.keys(chatLists).length && persistedContent === item.persistedContent) return item;
  return {
    ...item,
    ...lists,
    ...(persistedContent !== undefined ? { persistedContent } : {}),
    ...(chat ? { chatMessage: { ...chat, ...chatLists } } : {}),
  };
}
