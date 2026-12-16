import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { isValidComposerDraftBlobUrl, shouldPreuploadComposerDraftAttachment, type ComposerDraftAttachment } from '@cindy/device-link';
import { isRewindFilePath } from './rewindAttachmentSource';
import type { RemoteSerializedAttachment } from './types';

const LIFETIME = 24 * 60 * 60 * 1000;
const DIRECTORY = 'rewind-draft-uploads';
let fs: typeof import('expo-file-system') | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let nextSweep = Infinity;
const pendingDeletes = new Set<string>();
const listeners = new Set<() => void>();

export interface DraftUpload extends Pick<RemoteSerializedAttachment,
  'id' | 'name' | 'size' | 'category' | 'mimeType' | 'ext' | 'annotated' | 'annotationRegions'> {
  expiresAt: number;
  position: number;
}

export function onDraftUploadExpiry(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function schedule(deadline: number) {
  if (deadline >= nextSweep) return;
  if (timer) clearTimeout(timer);
  nextSweep = deadline;
  timer = setTimeout(sweep, Math.max(0, deadline - Date.now()));
}

function sweep() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  nextSweep = Infinity;
  if (!fs) return;
  try {
    const dir = new fs.Directory(fs.Paths.document, DIRECTORY);
    if (dir.exists) {
      const now = Date.now();
      for (const file of dir.list()) {
        if (!(file instanceof fs.File)) continue;
        const match = /^(\d+)-[a-f0-9]{64}$/.exec(file.name);
        if (!match) continue;
        const expiresAt = Number(match[1]);
        if (expiresAt <= now || expiresAt > now + LIFETIME || pendingDeletes.has(file.name)) {
          try {
            file.delete();
            pendingDeletes.delete(file.name);
          } catch {
            schedule(now + 60_000);
          }
        } else schedule(expiresAt);
      }
    }
  } catch {
    schedule(Date.now() + 60_000);
  }
  for (const listener of listeners) listener();
}

export async function initializeDraftUploads() {
  fs = await import('expo-file-system');
  sweep();
}

export async function prepareDraftUploads() {
  if (!fs) await initializeDraftUploads();
}

function ownedFile(scope: string, upload: DraftUpload) {
  if (!fs || !scope || !Number.isSafeInteger(upload.expiresAt)) return;
  const { id, name, category, mimeType, ext, expiresAt, size } = upload;
  const hash = bytesToHex(sha256(utf8ToBytes(JSON.stringify([scope, id, name, category, mimeType, ext, expiresAt, size]))));
  return new fs.File(fs.Paths.document, DIRECTORY, upload.expiresAt + '-' + hash);
}

export function releaseDraftUpload(scope: string, upload: DraftUpload) {
  try {
    const file = ownedFile(scope, upload);
    if (file?.exists) {
      pendingDeletes.add(file.name);
      file.delete();
      pendingDeletes.delete(file.name);
    }
  } catch {
    schedule(Date.now() + 60_000);
  }
}

export function claimDraftUpload(
  scope: string, attachment: RemoteSerializedAttachment, position: number, stagedUri: string, heldSince = Date.now(),
) {
  const expiresAt = heldSince + LIFETIME;
  if (!fs || !scope || expiresAt <= Date.now() || heldSince > Date.now()) return;
  try {
    const root = new fs.Directory(fs.Paths.document, 'outbox-attachment-stage').uri.replace(/\/$/, '') + '/';
    const [owner, segment, extra] = stagedUri.slice(root.length).split('/');
    if (!stagedUri.startsWith(root) || !/^[a-z0-9-]+$/i.test(owner) || extra !== undefined
      || segment !== encodeURIComponent(attachment.id).replace(/\./g, '%2E')) return;
    const { id, name, size, mimeType, ext, category, annotated, annotationRegions } = attachment;
    const upload: DraftUpload = { id, name, size, mimeType, ext, category, annotated, annotationRegions, position, expiresAt };
    const source = new fs.File(stagedUri);
    const target = ownedFile(scope, upload);
    if (!target || !source.exists || source.size !== size || size <= 0) return;
    new fs.Directory(fs.Paths.document, DIRECTORY).create({ idempotent: true, intermediates: true });
    source.moveSync(target);
    schedule(upload.expiresAt);
    return upload;
  } catch {
    return;
  }
}

export function draftUploadAttachment(scope: string, upload: DraftUpload): RemoteSerializedAttachment | undefined {
  const { expiresAt, position, id, name, size, mimeType, ext, category, annotated, annotationRegions } = upload;
  const now = Date.now();
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + LIFETIME
    || !Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(size) || size <= 0
    || typeof id !== 'string' || !id || !name || typeof name !== 'string' || typeof mimeType !== 'string'
    || typeof ext !== 'string' || !['image', 'pdf', 'office', 'text', 'file'].includes(category)
    || !shouldPreuploadComposerDraftAttachment(category === 'image' ? 'image' : 'file', size)) return;
  try {
    const file = ownedFile(scope, upload);
    if (!file?.exists || pendingDeletes.has(file.name) || file.size !== size) return;
    return { id, name, size, mimeType, ext, category, annotated, annotationRegions, path: file.uri };
  } catch {
    return;
  }
}

export function confirmsDraftUpload(
  upload: Pick<DraftUpload, 'id' | 'name' | 'size' | 'category'>,
  incoming: ComposerDraftAttachment,
) {
  return incoming.id === upload.id && incoming.name === upload.name && incoming.size === upload.size &&
    (upload.category === 'image' ? incoming.category === 'image' && !incoming.stagedPath && isValidComposerDraftBlobUrl(incoming.mediaUrl)
      : incoming.category !== 'image' && typeof incoming.stagedPath === 'string' && isRewindFilePath(incoming.stagedPath));
}
