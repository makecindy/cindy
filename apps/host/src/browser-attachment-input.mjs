import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { isBrowserAttachmentRef } from '../../desktop/src/shared/browserAttachment.ts';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.ts';
import { sessionCanRead } from '../../desktop/src/main/cindy-media/ledger.ts';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.ts';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.ts';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { hostBrowserAttachments } from './browser-attachments.ts';
import { hostBlobStore } from './media-store.ts';

const writes = new Set(['/api/input/enqueue', '/api/input/steer', '/api/input/update-content',
  '/api/input/update-text', '/api/input/retry-last-error', '/api/input/resume', '/api/messages/create']);
const requests = new AsyncLocalStorage();
const persisting = new WeakMap();
const imageCache = createImageCacheStore(getUserDataDir);
const deny = () => { throw createIpcError('PERMISSION_DENIED', 'Attachment is not authorized for this task'); };

export function isBrowserAttachmentInput(pathname, body) {
  return writes.has(pathname) || (pathname === '/api/input/remove' && body?.options?.unsentInput !== undefined);
}

function envelope(value) {
  if (typeof value !== 'string') return value;
  if (!['[', '{'].includes(value.trimStart()[0])) return null;
  try { return JSON.parse(value); } catch { return null; }
}

export function browserLiteralContent(text) { return JSON.stringify({ text, images: [], files: [] }); }

export function browserQueueContent(item, fallbackText) {
  const content = item.persistedContent;
  if (typeof content !== 'string') return browserLiteralContent(fallbackText);
  const parsed = envelope(content);
  if (parsed && (Array.isArray(parsed) || ['images', 'files', 'retryFiles'].some(key => Array.isArray(parsed[key])))) return content;
  return parsed && typeof parsed.text === 'string' ? content : browserLiteralContent(content);
}

function attachmentsIn(value) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.filter(block => block?.type === 'file' || block?.type === 'image');
  return ['files', 'images', 'retryFiles', 'contextFiles', 'attachments'].flatMap(key => Array.isArray(value[key]) ? value[key] : []);
}

function sourcesOf(file) {
  return [file?.url, file?.path, file?.annotationSourceUrl, file?.managedUrl, file?.source?.url, file?.source?.path]
    .filter(source => source !== undefined && source !== null && source !== '');
}

function materializableTickets(item) {
  const tickets = new Set();
  const add = value => { if (isBrowserAttachmentRef(value)) tickets.add(value); };
  for (const file of Array.isArray(item?.files) ? item.files : []) add(file?.url || file?.path);
  const parsed = envelope(item?.persistedContent);
  for (const image of Array.isArray(parsed?.images) ? parsed.images : []) add(image?.url);
  for (const file of Array.isArray(parsed?.files) ? parsed.files : []) add(file?.path);
  return tickets;
}

export function createBrowserAttachmentPolicy({ getOwner = getCurrentDbClientSnapshot, blobs = hostBlobStore, images = imageCache,
  hasFileGrant = (ownerId, sessionId, source) => hostBrowserAttachments.hasFileGrant(ownerId, sessionId, source, url => images.resolveSafe(url)) } = {}) {
  return function capture(sessionId) {
    const owner = getOwner();
    const current = () => { if (getOwner() !== owner) throw createIpcError('OWNER_CHANGED', 'Attachment owner changed'); };
    function retainedFiles(item) {
      const paths = new Set(), inline = new Set();
      for (const file of Array.isArray(item?.files) ? item.files : []) {
        if (!file) continue;
        if (file.base64) { inline.add(file.base64); continue; }
        const source = file.url || file.path;
        if (typeof source !== 'string' || isBrowserAttachmentRef(source)) continue;
        paths.add(source);
        if (source.startsWith('xdt-image://') || source.startsWith('cindy-media://')) {
          try { paths.add((source.startsWith('xdt-image://') ? images : blobs).resolveSafe(source).absPath); } catch { /* No cache alias. */ }
        }
      }
      return { paths, inline };
    }
    async function validate(files, tickets = new Set(), retained = retainedFiles(null)) {
      current();
      const sources = new Set();
      for (const file of files) {
        if (!file || typeof file !== 'object') deny();
        const inline = file.base64 || file.source?.data;
        if (inline && !retained.inline.has(inline)) deny();
        for (const source of sourcesOf(file)) {
          if (typeof source !== 'string') deny();
          if (!(inline && source.startsWith('clipboard://'))) sources.add(source);
        }
      }
      for (const source of sources) {
        if (isBrowserAttachmentRef(source) && tickets.has(source)) continue;
        let media = blobs.parseBlobUrl(source);
        if (!media && path.isAbsolute(source)) {
          const candidate = 'cindy-media://blobs/' + path.basename(source);
          if (blobs.parseBlobUrl(candidate) && blobs.resolveSafe(candidate).absPath === source) media = blobs.parseBlobUrl(candidate);
        }
        if (media) {
          if (!owner || !await sessionCanRead(media.hash, sessionId, owner.client.drizzle)) deny();
        } else if (!retained.paths.has(source) && (!owner || !await hasFileGrant(owner.userId, sessionId, source))) deny();
        current();
      }
    }
    return { sessionId, current, validate, retainedFiles };
  };
}

export const captureBrowserAttachmentPolicy = createBrowserAttachmentPolicy();
export function browserAttachmentRequest(sessionId, clientId) {
  const scope = requests.getStore();
  return scope?.active && scope.policy.sessionId === sessionId && (clientId === undefined || scope.clientId === clientId) ? scope : null;
}

export function validateBrowserQueueItem(scope, item, previous) {
  const retained = scope.policy.retainedFiles(previous);
  const files = [...attachmentsIn(item), ...attachmentsIn(item.chatMessage), ...attachmentsIn(envelope(item.persistedContent))];
  return scope.policy.validate(files, materializableTickets(item), retained);
}

export function markBrowserQueueItem(item) {
  return { ...item, chatMessage: { ...item.chatMessage, browserTaskMediaOnly: true } };
}

export function browserRowPersistence(owner, id, item, start) {
  if (!owner || item?.chatMessage?.browserTaskMediaOnly !== true) return;
  const key = JSON.stringify([id, item.clientId]);
  if (!start) { persisting.get(owner)?.delete(key); return; }
  let rows = persisting.get(owner);
  if (!rows) persisting.set(owner, rows = new Set());
  rows.add(key);
}

export function browserMessageWrite(owner, id, clientId) {
  return Boolean(browserAttachmentRequest(id, clientId) || persisting.get(owner)?.has(JSON.stringify([id, clientId])));
}

export async function runBrowserAttachmentWrite(pathname, body, input, capture, afterAdmission, action) {
  const sessionId = String(body?.sessionId ?? '');
  const policy = capture(sessionId);
  const edit = pathname === '/api/input/update-content' || pathname === '/api/input/update-text';
  const clientId = edit ? body.clientId : pathname === '/api/messages/create' ? body.message?.clientId : body.item?.clientId;
  const scope = { active: true, policy, clientId, afterAdmission, previous: undefined };
  let admitted = body;
  if (pathname === '/api/messages/create') {
    const message = body.message ?? {};
    const content = envelope(message.content);
    await policy.validate([...attachmentsIn(content), ...attachmentsIn(message), ...attachmentsIn(message.agentMeta)]);
  } else if (pathname === '/api/input/enqueue' || pathname === '/api/input/steer') {
    const item = body.item ?? {};
    admitted = { ...body, item: { ...item, persistedContent: browserQueueContent(item, typeof item.text === 'string' ? item.text : item.content) } };
    await validateBrowserQueueItem(scope, admitted.item);
  }
  policy.current();
  afterAdmission();
  try { return await requests.run(scope, () => action(admitted)); }
  finally { scope.active = false; }
}
