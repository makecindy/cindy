import { ACCEPTED_ATTACHMENT_REPLAY, acceptedAttachmentReplay } from './attachmentReplay.js';
import { QUEUED_PEER_ATTACHMENT_GRANTS, type QueuedPeerAttachmentGrant } from './queuedPeerAttachmentAuthorization.js';
import { createSourceFileAccessError } from '../device-link/sourceFileError.js';
import path from 'node:path';
import { constants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { CHAT_FOLDER_MIME } from '../../shared/chatFolderAttachment.js';
import { extractChatFolder } from '../file-browser/chat-folder-transfer.js';
import { createLogger } from '../logger.js';
import type { QueuedAttachmentReceipt } from './queuedAttachmentOwnership.js';
import { LEGACY_ATTACH_OSS_SCHEME, type AttachmentIntegrity, type AttachmentOssRef } from '../../shared/attachmentOssRef.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety.js';
import { collectQueuedAttachmentRefs } from '../../shared/queuedAttachmentRefs.js';
import { readReviewRunOwner, type ReviewRunOwner } from '../../shared/reviewRun.js';
import {
  reviewRunOwnerStatus,
  type ReviewOwnerLivenessProbe,
  type ReviewProcessAliveProbe,
} from '../reviewer/reviewRunRecovery.js';

type MaterializedCleanup = () => void | Promise<void>;
export type MaterializedAttachmentPart = { refs: string[]; cleanup: MaterializedCleanup; receipt?: QueuedAttachmentReceipt };

export interface AttachmentNormalizerIO {
  imageCacheStore: Pick<ReturnType<typeof import('../imageCacheStore.js').createImageCacheStore>,
    'resolveSafe' | 'copyFromPath' | 'removeFile'>;
  cindyMediaBlobStore: Pick<ReturnType<typeof import('../cindy-media/blobStore.js').createBlobStore>,
    'resolveSafe' | 'mimeForExt' | 'supportedMime'>;
  cindyMediaLedger: Pick<typeof import('../cindy-media/ledger.js'), 'removeRefById'>;
  ingestMedia(params: import('../cindy-media/ingestCore.js').IngestMediaParams): Promise<
    import('../cindy-media/ingestCore.js').IngestedMedia & { releaseStagedRef?(refId: string): Promise<void> }
  >;
  materializeRemoteAttachment: typeof import('../device-link/remoteAttachment.js').materializeRemoteAttachment;
  removeRemote: ReturnType<typeof import('../device-link/mediaTransfer.js').createMediaTransfer>['removeRemote'];
}

type TaskLocation = 'local' | 'ssh' | 'unknown';

export interface AttachmentNormalizerPorts extends AttachmentNormalizerIO {
  getTempDir(): string;
  getTaskLocation?(sessionId: string): Promise<TaskLocation>;
  rejectAttachment?(cause: unknown): never;
  isRemoteAttachmentRef: typeof import('../device-link/remoteAttachment.js').isRemoteAttachmentRef;
  parseRemoteAttachmentRef: typeof import('../device-link/remoteAttachment.js').parseRemoteAttachmentRef;
  captureIO?(sessionId: string): AttachmentNormalizerIO;
  captureQueuedPeerIO?(assertCurrent: () => void): AttachmentNormalizerIO;
  captureQueuedPeerAttachment?: typeof import('../device-link/peerAttachmentStore.js').captureQueuedPeerAttachment;
}

export function createAttachmentNormalizer(ports: AttachmentNormalizerPorts) {
const { isRemoteAttachmentRef, parseRemoteAttachmentRef } = ports;
const legacyIO: AttachmentNormalizerIO = ports;
const log = createLogger('maker-ipc/normalize');

const TEMP_DIRS_BY_SESSION = new Map<string, string>();
const TEMP_OWNER_ROOT_PREFIX = 'v2-';
const TEMP_OWNER_ROOT_NONCE = randomUUID();
const TEMP_OWNER_ROOT_NAME = /^v2-(\d+)-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
const TEMP_OWNER_RECORD_NAME = '.cindy-owner.json';
const TEMP_OWNER_RECORD_MAX_BYTES = 4 * 1024;
const TEMP_OWNER_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
const TEMP_OWNER_ROOT_PREPARATIONS = new Map<string, Promise<string>>();
let tempAttachmentOwner: ReviewRunOwner = {
  instanceId: randomUUID(),
  processId: process.pid,
};
let ensureTempAttachmentOwnerLiveness: (() => Promise<void>) | null = null;

interface TempAttachmentOwnerRecord {
  version: 1;
  createdAt: number;
  expiresAt: number;
  owner: ReviewRunOwner;
}

function configureTempAttachmentOwner(
  owner: ReviewRunOwner,
  ensureOwnerLiveness?: () => Promise<void>,
): void {
  tempAttachmentOwner = owner;
  ensureTempAttachmentOwnerLiveness = ensureOwnerLiveness ?? null;
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

function assertSafeTempSessionId(sessionId: string): void {
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/\0]/.test(sessionId)) {
    throw new Error('Unsafe session id for temporary attachments');
  }
}

function tempAttachmentRootPath(
  tempDir: string,
  uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
): string {
  return path.join(tempDir, uid === null ? 'cindy-attachments' : `cindy-attachments-${uid}`);
}

function tempRoot(): string {
  return tempAttachmentRootPath(ports.getTempDir());
}

function tempOwnerRoot(): string {
  return path.join(
    tempRoot(),
    `${TEMP_OWNER_ROOT_PREFIX}${process.pid}-${TEMP_OWNER_ROOT_NONCE}`,
  );
}

function tempDirFor(sessionId: string): string {
  assertSafeTempSessionId(sessionId);
  return path.join(tempOwnerRoot(), sessionId);
}

async function assertRealTempDirectory(dir: string): Promise<void> {
  const entry = await fs.lstat(dir);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error('Temporary attachment directory must be a real directory');
  }
}

function tempOwnerRecordPath(ownerRoot: string): string {
  return path.join(ownerRoot, TEMP_OWNER_RECORD_NAME);
}

function statMatches(before: Stats, after: Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    before.mode === after.mode
  );
}

function parseTempOwnerRecord(value: unknown): TempAttachmentOwnerRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const owner = readReviewRunOwner(record.owner);
  if (
    record.version !== 1 ||
    typeof record.createdAt !== 'number' ||
    !Number.isFinite(record.createdAt) ||
    record.createdAt <= 0 ||
    typeof record.expiresAt !== 'number' ||
    !Number.isFinite(record.expiresAt) ||
    record.expiresAt <= record.createdAt ||
    record.expiresAt - record.createdAt > TEMP_OWNER_MAX_AGE_MS ||
    !owner
  ) {
    return null;
  }
  return {
    version: 1,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    owner,
  };
}

async function loadTempOwnerRecord(
  ownerRoot: string,
  currentUid: number | null,
): Promise<TempAttachmentOwnerRecord | null> {
  const recordPath = tempOwnerRecordPath(ownerRoot);
  const before = await fs.lstat(recordPath).catch(() => null);
  if (
    !before ||
    before.isSymbolicLink() ||
    !before.isFile() ||
    before.size > TEMP_OWNER_RECORD_MAX_BYTES ||
    (currentUid !== null && before.uid !== currentUid)
  ) {
    return null;
  }
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(recordPath, constants.O_RDONLY | NOFOLLOW_FLAG);
    const opened = await handle.stat();
    if (!statMatches(before, opened)) return null;
    const raw = await handle.readFile({ encoding: 'utf8' });
    const afterHandle = await handle.stat();
    const afterPath = await fs.lstat(recordPath).catch(() => null);
    if (
      !statMatches(opened, afterHandle) ||
      !afterPath ||
      afterPath.isSymbolicLink() ||
      !statMatches(opened, afterPath)
    ) {
      return null;
    }
    return parseTempOwnerRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function ensureTempOwnerRoot(): Promise<string> {
  const sharedRoot = tempRoot();
  const ownerRoot = tempOwnerRoot();
  const pending = TEMP_OWNER_ROOT_PREPARATIONS.get(ownerRoot);
  if (pending) return pending;
  const preparation = (async () => {
    await ensureTempAttachmentOwnerLiveness?.();
    await fs.mkdir(sharedRoot, { recursive: true, mode: 0o700 });
    await assertRealTempDirectory(sharedRoot);
    await fs.chmod(sharedRoot, 0o700);
    await fs.mkdir(ownerRoot, { recursive: true, mode: 0o700 });
    await assertRealTempDirectory(ownerRoot);
    await fs.chmod(ownerRoot, 0o700);

    const recordPath = tempOwnerRecordPath(ownerRoot);
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const existing = await loadTempOwnerRecord(ownerRoot, currentUid);
    if (existing) {
      if (
        existing.owner.instanceId !== tempAttachmentOwner.instanceId ||
        existing.owner.processId !== tempAttachmentOwner.processId
      ) {
        throw new Error('Temporary attachment directory belongs to another process');
      }
      return ownerRoot;
    }
    if (await fs.lstat(recordPath).catch(() => null)) {
      throw new Error('Temporary attachment owner record is invalid');
    }

    const createdAt = Date.now();
    const record: TempAttachmentOwnerRecord = {
      version: 1,
      createdAt,
      expiresAt: createdAt + TEMP_OWNER_MAX_AGE_MS,
      owner: tempAttachmentOwner,
    };
    await fs.writeFile(recordPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    await fs.chmod(recordPath, 0o600);
    return ownerRoot;
  })();
  TEMP_OWNER_ROOT_PREPARATIONS.set(ownerRoot, preparation);
  try {
    return await preparation;
  } finally {
    if (TEMP_OWNER_ROOT_PREPARATIONS.get(ownerRoot) === preparation) {
      TEMP_OWNER_ROOT_PREPARATIONS.delete(ownerRoot);
    }
  }
}

async function ensureTempPath(sessionId: string, mimeType: string | undefined): Promise<string> {
  const root = await ensureTempOwnerRoot();
  const dir = tempDirFor(sessionId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await assertRealTempDirectory(dir);
  await fs.chmod(dir, 0o700);
  TEMP_DIRS_BY_SESSION.set(sessionId, dir);
  const ext = (mimeType && EXT_BY_MIME[mimeType]) ?? '.bin';
  return path.join(dir, `${randomUUID()}${ext}`);
}

async function writeTempFile(
  sessionId: string,
  bytes: Buffer,
  mimeType: string | undefined,
): Promise<string> {
  const file = await ensureTempPath(sessionId, mimeType);
  try {
    await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    await fs.chmod(file, 0o600);
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await discardTempFile(file);
    throw error;
  }
}

async function discardTempFile(file: string): Promise<void> {
  try {
    await fs.rm(file, { force: true });
  } catch (error) {
    log.warn('rejected attachment cleanup failed', { error: String(error) });
  }
}

type RawBlock = { type: string; [k: string]: unknown };
type AttachmentBlock = {
  type: 'image' | 'file';
  path?: string;
  base64?: string;
  managedUrl?: string;
  mimeType?: string;
  pathOrigin?: 'desktop-host';
};
type UserMessageShape = string | { type: 'user'; content: string | RawBlock[] };

function trustedManagedImageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.startsWith('xdt-image://')) return value;
  if (value.startsWith('cindy-media://blobs/')) return value;
  return undefined;
}

function integrityForRef(ref: AttachmentOssRef): AttachmentIntegrity | undefined {
  return ref.size === undefined ? undefined : { size: ref.size, sha256: ref.sha256! };
}

function isIntegrityMismatch(error: unknown): boolean {
  return error instanceof Error && error.name === 'AttachmentIntegrityError';
}

function rejectAttachmentTransfer(cause?: unknown): never {
  if (ports.rejectAttachment) return ports.rejectAttachment(cause);
  if ((cause as { code?: string })?.code === 'DEVICE_LINK_MEDIA_ACCESS_DENIED') throw cause;
  throwIpcError('DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'Attachment transfer failed');
}

async function readAttachmentSource<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      log.warn('attachment source read denied', { error: String(error) });
      throw createSourceFileAccessError();
    }
    throw error;
  }
}

async function isAttachmentReadable(
  source: string,
  replay: typeof ACCEPTED_ATTACHMENT_REPLAY | undefined,
  cachedImage: boolean,
): Promise<boolean> {
  try {
    await readAttachmentSource(() => fs.access(source, constants.R_OK));
    return true;
  } catch (error) {
    if (replay === ACCEPTED_ATTACHMENT_REPLAY && cachedImage && (error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function isLegacyUncheckedFile(path: string, ref: AttachmentOssRef, mimeHint?: string): boolean {
  return path.startsWith(`${LEGACY_ATTACH_OSS_SCHEME}://`) && ref.size === undefined
    && ref.mimeType !== CHAT_FOLDER_MIME && mimeHint !== CHAT_FOLDER_MIME;
}

async function normalizeUserMessage(
  sessionId: string,
  msg: UserMessageShape,
  replay?: typeof ACCEPTED_ATTACHMENT_REPLAY,
): Promise<UserMessageShape> {
  if (typeof msg === 'string') return msg;
  if (typeof msg.content === 'string') return msg;
  const { imageCacheStore, cindyMediaBlobStore, materializeRemoteAttachment, removeRemote }
    = ports.captureIO?.(sessionId) ?? legacyIO;

  const out: RawBlock[] = [];
  const tempFiles: string[] = [];
  const consumedKeys = new Set<string>();
  let cleanedImages = 0;
  const checksLocalPaths = msg.content.some(block => (block.type === 'file' || block.type === 'image')
    && !block.base64 && typeof block.path === 'string' && path.isAbsolute(block.path))
    && await ports.getTaskLocation?.(sessionId) === 'local';
  try {
    for (const raw of msg.content) {
      if (raw.type !== 'image' && raw.type !== 'file') {
        out.push(raw);
        continue;
      }

      const block = { ...raw } as AttachmentBlock & { type: 'image' | 'file' };
      let cachedImage = false;
      const managedUrl = block.type === 'image' ? trustedManagedImageUrl(block.path) : undefined;
      delete block.managedUrl;
      const isDesktopHostImage = block.type === 'image' && (
        block.pathOrigin === 'desktop-host'
        || Boolean(block.base64)
        || (typeof block.path === 'string' && (
          block.path.startsWith('xdt-image://')
          || block.path.startsWith('cindy-media://')
          || isRemoteAttachmentRef(block.path)
        ))
      );
      if (isDesktopHostImage) block.pathOrigin = 'desktop-host';

      if (typeof block.path === 'string' && isRemoteAttachmentRef(block.path)) {
        const refPath = block.path;
        const ref = parseRemoteAttachmentRef(refPath);
        if (!ref) {
          log.warn('malformed oss attach ref, rejecting message');
          rejectAttachmentTransfer();
        }
        const dest = await ensureTempPath(sessionId, ref.mimeType ?? block.mimeType);
        try {
          const integrity = integrityForRef(ref);
          await materializeRemoteAttachment(ref, dest, integrity);
          tempFiles.push(dest);
          block.path = dest;
          if (!block.mimeType && ref.mimeType) block.mimeType = ref.mimeType;
          if (ref.ossKey) consumedKeys.add(ref.ossKey);
        } catch (e) {
          log.warn('oss attach download failed', { error: String(e) });
          if (ref.ossKey && isIntegrityMismatch(e)) void removeRemote(ref.ossKey);
          await discardTempFile(dest);
          if (isLegacyUncheckedFile(refPath, ref, block.mimeType) && !isIntegrityMismatch(e)) continue;
          throw e;
        }
        delete block.base64;
        out.push(block as unknown as RawBlock);
        continue;
      }

      if (block.base64) {
        block.path = await writeTempFile(sessionId, Buffer.from(block.base64, 'base64'), block.mimeType);
        tempFiles.push(block.path);
        delete block.base64;
      }

      if (typeof block.path === 'string' && block.path.startsWith('xdt-image://')) {
        const { absPath, mimeType } = imageCacheStore.resolveSafe(block.path);
        block.path = absPath;
        cachedImage = mimeType.startsWith('image/');
        if (!block.mimeType && mimeType !== 'application/octet-stream') {
          block.mimeType = mimeType;
        }
        if (managedUrl) block.managedUrl = managedUrl;
      }

      if (typeof block.path === 'string' && block.path.startsWith('cindy-media://')) {
        const { absPath, mimeType } = cindyMediaBlobStore.resolveSafe(block.path);
        block.path = absPath;
        cachedImage = mimeType.startsWith('image/');
        if (!block.mimeType) block.mimeType = mimeType;
        if (managedUrl) block.managedUrl = managedUrl;
      }

      if (typeof block.path !== 'string' || !block.path || block.path.startsWith('clipboard://')) {
        throw createSourceFileAccessError();
      }

      if (!raw.base64 && path.isAbsolute(block.path) && (checksLocalPaths || (ports.getTaskLocation && isManagedImageUrl(raw.path)))) {
        if (!await isAttachmentReadable(block.path, replay, cachedImage && !!managedUrl)) {
          cleanedImages++;
          continue;
        }
      }
      out.push(block as unknown as RawBlock);
    }
  } catch (error) {
    await Promise.all(tempFiles.map(discardTempFile));
    log.warn('attachment normalization rejected', { error: String(error) });
    rejectAttachmentTransfer(error);
  }
  if (cleanedImages) log.warn('skipped cleaned cache images during accepted input replay', { sessionId, count: cleanedImages });
  for (const key of consumedKeys) void removeRemote(key);
  return { type: 'user', content: out };
}

type SerializedFileLike = {
  url?: unknown;
  path?: unknown;
  base64?: unknown;
  mimeType?: unknown;
  type?: unknown;
  category?: unknown;
  ext?: unknown;
};

function isQueuedImageFile(file: SerializedFileLike): boolean {
  if (file.type === 'image') return true;
  return (
    file.category === 'image'
    && typeof file.ext === 'string'
    && file.ext.toLowerCase() !== '.gif'
  );
}

function isOssRefField(v: unknown): v is string {
  return typeof v === 'string' && isRemoteAttachmentRef(v);
}

const LOCAL_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function isLocalImagePathField(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    !isRemoteAttachmentRef(v) &&
    path.isAbsolute(v) &&
    LOCAL_IMAGE_EXTS.has(path.extname(v).toLowerCase())
  );
}

function needsImageMaterialize(v: unknown): v is string {
  return isOssRefField(v) || isLocalImagePathField(v);
}

function isManagedImageUrl(v: unknown): v is string {
  return (
    typeof v === 'string'
    && (v.startsWith('xdt-image://') || v.startsWith('cindy-media://'))
  );
}

function queuedFileMaterializeRef(file: SerializedFileLike): string | null {
  if (isOssRefField(file.url)) return file.url;
  if (isQueuedImageFile(file) && isManagedImageUrl(file.url)) return null;
  if (isOssRefField(file.path)) return file.path;
  if (file.base64 || !isQueuedImageFile(file)) return null;
  if (isLocalImagePathField(file.url)) return file.url;
  if (isLocalImagePathField(file.path)) return file.path;
  return null;
}

function persistedContentNeedsMaterialize(json: string, deferRemoteOss = false): boolean {
  try {
    const p = JSON.parse(json) as { images?: unknown; files?: unknown };
    const imgs = Array.isArray(p?.images) ? p.images : [];
    const fls = Array.isArray(p?.files) ? p.files : [];
    return (
      imgs.some((im) => {
        const url = im && typeof im === 'object' ? (im as { url?: unknown }).url : undefined;
        return deferRemoteOss ? isLocalImagePathField(url) : needsImageMaterialize(url);
      }) ||
      (!deferRemoteOss &&
        fls.some((fl) =>
          isOssRefField(fl && typeof fl === 'object' ? (fl as { path?: unknown }).path : undefined),
        ))
    );
  } catch {
    return false;
  }
}

type MaterializedRef = { url: string; absPath: string };
type QueuedMaterializationOptions = {
  deferRemoteOssMaterialization?: boolean;
  deferPeerRefs?: ReadonlySet<string>;
  queuedPeerGrants?: readonly QueuedPeerAttachmentGrant[];
};

async function materializePersistedContent(
  json: string,
  materialize: (refStr: string, mimeHint?: string) => Promise<MaterializedRef | null>,
): Promise<string> {
  let parsed: { text?: unknown; images?: unknown; files?: unknown };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return json;
  }
  if (!parsed || typeof parsed !== 'object') return json;
  let changed = false;
  if (Array.isArray(parsed.images)) {
    const out: unknown[] = [];
    for (const im of parsed.images) {
      const url = im && typeof im === 'object' ? (im as { url?: unknown }).url : undefined;
      const mime =
        im && typeof im === 'object' ? (im as { mimeType?: unknown }).mimeType : undefined;
      if (needsImageMaterialize(url)) {
        const m = await materialize(url, typeof mime === 'string' ? mime : undefined);
        if (m) {
          changed = true;
          out.push({ ...(im as object), url: m.url });
          continue;
        }
      }
      out.push(im);
    }
    parsed.images = out;
  }
  if (Array.isArray(parsed.files)) {
    const out: unknown[] = [];
    for (const fl of parsed.files) {
      const p = fl && typeof fl === 'object' ? (fl as { path?: unknown }).path : undefined;
      if (isOssRefField(p)) {
        const m = await materialize(p);
        if (m) {
          changed = true;
          out.push({ ...(fl as object), path: m.absPath });
          continue;
        }
      }
      out.push(fl);
    }
    parsed.files = out;
  }
  return changed ? JSON.stringify(parsed) : json;
}

async function materializeQueuedOssAttachmentsInternal(
  sessionId: string,
  item: unknown,
  replay?: typeof ACCEPTED_ATTACHMENT_REPLAY,
  options?: QueuedMaterializationOptions,
): Promise<{
  item: unknown;
  cleanupAfterAcceptance?: () => void;
  cleanupBeforeAcceptance?: () => Promise<void>;
  cleanupLocalMaterialization?: () => Promise<void>;
  materializedParts?: MaterializedAttachmentPart[];
  assertQueuedAttachmentsCurrent?: () => void;
}> {
  if (!item || typeof item !== 'object') return { item };
  const it = item as { files?: unknown; contextFiles?: unknown; persistedContent?: unknown };
  const files = Array.isArray(it.files) ? it.files : null;
  const pcStr = typeof it.persistedContent === 'string' ? it.persistedContent : null;

  let location: Promise<TaskLocation> | undefined;
  const getLocation = () => location ??= ports.getTaskLocation?.(sessionId) ?? Promise.resolve('local');
  const inlinePaths = new Set<string>();
  if (ports.getTaskLocation) {
    for (const file of [...(files ?? []), ...(Array.isArray(it.contextFiles) ? it.contextFiles : [])]) {
      if (!file || typeof file !== 'object') continue;
      const source = file.url || file.path;
      if (!source || (typeof source === 'string' && source.startsWith('clipboard://'))) {
        if (!file.base64) {
          log.warn('queued attachment has no usable source');
          throw createSourceFileAccessError();
        }
        continue;
      }
      if (typeof source !== 'string') continue;
      if (file.base64 && path.isAbsolute(source)) { inlinePaths.add(source); continue; }
      const managed = isManagedImageUrl(source);
      if (!managed && (!path.isAbsolute(source) || await getLocation() !== 'local')) continue;
      try {
        const cached = !managed ? undefined : source.startsWith('xdt-image://')
          ? ports.imageCacheStore.resolveSafe(source) : ports.cindyMediaBlobStore.resolveSafe(source);
        const cachedImage = file.type === 'image' && !!trustedManagedImageUrl(source)
          && cached?.mimeType.startsWith('image/') === true;
        await isAttachmentReadable(cached?.absPath ?? source, replay, cachedImage);
      } catch (error) {
        log.warn('queued attachment path unavailable', { error: String(error) });
        rejectAttachmentTransfer(error);
      }
    }
  }
  const deferRemoteOss = options?.deferRemoteOssMaterialization === true;
  const filesNeedMaterialize =
    files?.some((f) => {
      if (!f || typeof f !== 'object') return false;
      const ref = queuedFileMaterializeRef(f as SerializedFileLike);
      return ref !== null && (!deferRemoteOss || !isOssRefField(ref));
    }) ?? false;
  if (!filesNeedMaterialize && !(pcStr && persistedContentNeedsMaterialize(pcStr, deferRemoteOss))) return { item };
  const byRef = new Map<string, MaterializedRef>();
  const queuedPeerGuards: Array<() => void> = [];
  const assertQueuedPeersCurrent = () => {
    for (const check of queuedPeerGuards) {
      try { check(); }
      catch (error) { rejectAttachmentTransfer(error); }
    }
  };
  const { imageCacheStore, cindyMediaBlobStore, cindyMediaLedger, ingestMedia,
    materializeRemoteAttachment, removeRemote } =
    (options?.queuedPeerGrants?.length ? ports.captureQueuedPeerIO?.(assertQueuedPeersCurrent) : undefined)
    ?? ports.captureIO?.(sessionId) ?? legacyIO;
  const ossKeys = new Set<string>();
  let cleanedUp = false;
  const cleanupOss = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const key of ossKeys) void removeRemote(key);
  };
  const localParts: MaterializedAttachmentPart[] = [];
  const addLocalPart = (refs: string[], receipt: QueuedAttachmentReceipt, cleanup: MaterializedCleanup): void => {
    let run: Promise<void> | null = null;
    localParts.push({
      refs,
      receipt,
      cleanup: () => (run ??= Promise.resolve().then(cleanup)),
    });
  };
  const cleanupParts = async (parts: MaterializedAttachmentPart[]): Promise<void> => {
    for (const { cleanup } of parts) {
      try {
        await cleanup();
      } catch (e) {
        log.warn('local OSS materialization cleanup failed', { error: String(e) });
      }
    }
  };
  let localCleanedUp = false;
  const cleanupLocalMaterializations = async (): Promise<void> => {
    if (localCleanedUp) return;
    localCleanedUp = true;
    await cleanupParts(localParts);
  };
  const cleanupBeforeAcceptance = async (): Promise<void> => {
    await cleanupLocalMaterializations();
  };
  const ingestIntoBlobStore = async (
    source: { buffer: Buffer } | { filePath: string },
    mimeType: string,
  ): Promise<MaterializedRef> => {
    const written = await ingestMedia({
      ...source,
      mimeType,
      refs: [
        {
          refKind: 'session-attachment',
          refId: sessionId,
          originSessionId: sessionId,
          originKind: 'user',
        },
      ],
    });
    const refs = [written.url];
    const refId = written.refIds[0];
    if (refId) {
      addLocalPart(refs, { kind: 'media', url: written.url, refId }, async () => {
        if (written.releaseStagedRef) await written.releaseStagedRef(refId);
        else await cindyMediaLedger.removeRefById(refId);
      });
    }
    const absPath = cindyMediaBlobStore.resolveSafe(written.url).absPath;
    refs.push(absPath);
    return { url: written.url, absPath };
  };
  const materialize = async (
    refStr: string,
    mimeHint?: string,
  ): Promise<MaterializedRef | null> => {
    if ((deferRemoteOss && isOssRefField(refStr)) || options?.deferPeerRefs?.has(refStr)) return null;
    const cached = byRef.get(refStr);
    if (cached) {
      assertQueuedPeersCurrent();
      return cached;
    }
    if (isLocalImagePathField(refStr)) {
      const taskLocation = await getLocation();
      if (taskLocation === 'ssh') return null;
      const firstPart = localParts.length;
      try {
        const ext = path.extname(refStr).toLowerCase();
        const mimeType = cindyMediaBlobStore.mimeForExt(ext);
        if (!mimeType) throw new Error(`unsupported image ext: ${ext}`);
        const buffer = taskLocation === 'local' && ports.getTaskLocation
          ? await readAttachmentSource(() => fs.readFile(refStr))
          : await fs.readFile(refStr);
        const entry = await ingestIntoBlobStore({ buffer }, mimeType);
        byRef.set(refStr, entry);
        return entry;
      } catch (e) {
        if (taskLocation === 'unknown') {
          await cleanupParts(localParts.splice(firstPart));
          log.warn('materialize local image path failed, leaving ref', { error: String(e) });
          return null;
        }
        log.warn('materialize local image path failed', { error: String(e) });
        rejectAttachmentTransfer(e);
      }
    }
    const ref = parseRemoteAttachmentRef(refStr);
    if (!ref) {
      rejectAttachmentTransfer();
    }
    let tmp: string | null = null;
    try {
      const queuedPeer = ref.peer && options?.queuedPeerGrants !== undefined
        ? (() => {
            const grant = options.queuedPeerGrants.find(candidate => candidate.ref === refStr);
            if (!grant || !ports.captureQueuedPeerAttachment) throw new Error('FILE_PEER_DENIED');
            const captured = ports.captureQueuedPeerAttachment(ref.peer!, grant);
            queuedPeerGuards.push(captured.assertCurrent);
            return captured;
          })()
        : undefined;
      tmp = await ensureTempPath(sessionId, ref.mimeType ?? mimeHint);
      try {
        if (queuedPeer) await queuedPeer.copy(tmp);
        else await materializeRemoteAttachment(ref, tmp, integrityForRef(ref));
      } catch (error) {
        if (!isLegacyUncheckedFile(refStr, ref, mimeHint) || isIntegrityMismatch(error)) throw error;
        log.warn('legacy attachment download failed, leaving ref', { error: String(error) });
        return null;
      }
      assertQueuedPeersCurrent();
      const mime = ref.mimeType ?? mimeHint;
      let entry: MaterializedRef;
      if (
        mime &&
        mime.startsWith('image/') &&
        cindyMediaBlobStore.supportedMime(mime) &&
        !isDangerousAttachmentName(ref.originalName ?? '')
      ) {
        entry = await ingestIntoBlobStore({ filePath: tmp }, mime);
      } else {
        const originalName =
          ref.originalName && ref.originalName.length > 0 ? ref.originalName : path.basename(tmp);
        const { url } = await imageCacheStore.copyFromPath({
          sessionId,
          sourcePath: tmp,
          originalName,
          lifecycle: 'committed',
        });
        const refs = [url];
        addLocalPart(refs, { kind: 'cache', url }, () => imageCacheStore.removeFile(url));
        entry = { url, absPath: imageCacheStore.resolveSafe(url).absPath };
        refs.push(entry.absPath);
        if (mime === CHAT_FOLDER_MIME) {
          entry.absPath = await extractChatFolder(entry.absPath);
          entry.url = entry.absPath;
          refs.push(entry.absPath);
        }
      }
      assertQueuedPeersCurrent();
      byRef.set(refStr, entry);
      if (ref.ossKey) ossKeys.add(ref.ossKey);
      return entry;
    } catch (e) {
      log.warn('materialize queued oss attachment failed', { error: String(e) });
      if (ref.ossKey && isIntegrityMismatch(e)) void removeRemote(ref.ossKey);
      rejectAttachmentTransfer(e);
    } finally {
      if (tmp) await fs.rm(tmp, { force: true }).catch(() => {});
    }
  };

  try {
    let nextFiles: unknown = it.files;
    if (files) {
      const out: unknown[] = [];
      for (const f of files) {
        if (!f || typeof f !== 'object') {
          out.push(f);
          continue;
        }
        const sf = f as SerializedFileLike;
        const refStr = queuedFileMaterializeRef(sf);
        if (!refStr) {
          out.push(f);
          continue;
        }
        const m = await materialize(
          refStr,
          typeof sf.mimeType === 'string' ? sf.mimeType : undefined,
        );
        out.push(m
          ? {
              ...(f as object),
              url: m.url,
              path: m.absPath,
              ...(isQueuedImageFile(sf) ? { pathOrigin: 'desktop-host' as const } : {}),
              base64: undefined,
            }
          : f);
      }
      nextFiles = out;
    }

    const nextPc: unknown = pcStr
      ? await materializePersistedContent(pcStr, (ref, mime) =>
          inlinePaths.has(ref) && !byRef.has(ref) ? Promise.resolve(null) : materialize(ref, mime))
      : it.persistedContent;

    assertQueuedPeersCurrent();
    const materializedItem = {
      ...(it as object),
      ...(files ? { files: nextFiles } : {}),
      persistedContent: nextPc,
    };
    return {
      item: materializedItem,
      ...(queuedPeerGuards.length ? { assertQueuedAttachmentsCurrent: assertQueuedPeersCurrent } : {}),
      ...(ossKeys.size > 0 || localParts.length > 0
        ? {
            cleanupAfterAcceptance: cleanupOss,
            cleanupBeforeAcceptance,
            ...(localParts.length > 0
              ? {
                  cleanupLocalMaterialization: cleanupLocalMaterializations,
                  materializedParts: localParts,
                }
              : {}),
          }
        : {}),
    };
  } catch (err) {
    await cleanupBeforeAcceptance();
    throw err;
  }
}

async function materializeQueuedOssAttachmentsDeferred(
  sessionId: string,
  item: unknown,
  options?: QueuedMaterializationOptions,
): Promise<{
  item: unknown;
  cleanupAfterAcceptance?: () => void;
  cleanupBeforeAcceptance?: () => Promise<void>;
  cleanupLocalMaterialization?: () => Promise<void>;
  materializedParts?: MaterializedAttachmentPart[];
}> {
  return materializeQueuedOssAttachmentsInternal(sessionId, item, undefined, options);
}

async function materializeDirectSendOssAttachments(
  sessionId: string,
  message: unknown,
  sendOpts: unknown,
): Promise<{
  message: unknown;
  sendOpts: unknown;
  cleanupAfterAcceptance?: () => void;
  cleanupBeforeAcceptance?: () => Promise<void>;
  cleanupLocalMaterialization?: () => Promise<void>;
  assertQueuedAttachmentsCurrent?: () => void;
}> {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { message, sendOpts };
  }
  const msg = message as { type?: unknown; content?: unknown };
  if (msg.type !== 'user' || !Array.isArray(msg.content)) {
    return { message, sendOpts };
  }

  const attachmentIndexes: number[] = [];
  const projectedFiles: Array<Record<string, unknown>> = [];
  for (let index = 0; index < msg.content.length; index += 1) {
    const raw = msg.content[index];
    if (
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      ((raw as { type?: unknown }).type === 'image' || (raw as { type?: unknown }).type === 'file')
    ) {
      attachmentIndexes.push(index);
      const block = raw as Record<string, unknown>;
      projectedFiles.push({
        ...block,
        ...(typeof block.path === 'string' ? { url: block.path } : {}),
      });
    }
  }

  const persist =
    sendOpts && typeof sendOpts === 'object' && !Array.isArray(sendOpts)
      ? (sendOpts as { persistUserMessage?: unknown }).persistUserMessage
      : undefined;
  const persistedContent =
    persist && typeof persist === 'object' && !Array.isArray(persist)
      ? (persist as { content?: unknown }).content
      : undefined;
  const hasProjectedOss = projectedFiles.some(
    (file) => isOssRefField(file.url) || isOssRefField(file.path),
  );
  const persistedNeedsMaterialize =
    typeof persistedContent === 'string' && persistedContentNeedsMaterialize(persistedContent);
  if (!hasProjectedOss && !persistedNeedsMaterialize) {
    return { message, sendOpts };
  }

  const materialized = await materializeQueuedOssAttachmentsInternal(
    sessionId,
    {
      files: projectedFiles,
      ...(typeof persistedContent === 'string' ? { persistedContent } : {}),
    },
    acceptedAttachmentReplay(sendOpts),
    { queuedPeerGrants: (sendOpts as { [QUEUED_PEER_ATTACHMENT_GRANTS]?: readonly QueuedPeerAttachmentGrant[] } | undefined)
      ?.[QUEUED_PEER_ATTACHMENT_GRANTS] },
  );
  const projected = materialized.item as { files?: unknown; persistedContent?: unknown };
  const materializedFiles = Array.isArray(projected.files) ? projected.files : projectedFiles;
  const nextContent = [...msg.content];
  for (let index = 0; index < attachmentIndexes.length; index += 1) {
    const original = msg.content[attachmentIndexes[index]];
    const materialized = materializedFiles[index];
    if (
      !original ||
      typeof original !== 'object' ||
      !materialized ||
      typeof materialized !== 'object'
    ) {
      continue;
    }
    const originalPath = (original as { path?: unknown }).path;
    const pathValue = (materialized as { path?: unknown }).path;
    const managedUrl = (materialized as { url?: unknown }).url;
    if (
      isOssRefField(originalPath) &&
      typeof pathValue === 'string' &&
      pathValue !== originalPath
    ) {
      const isImage = (original as { type?: unknown }).type === 'image';
      nextContent[attachmentIndexes[index]] = {
        ...(original as object),
        path: isImage && trustedManagedImageUrl(managedUrl) ? managedUrl : pathValue,
        ...(isImage ? { pathOrigin: 'desktop-host' as const } : {}),
        base64: undefined,
      };
    }
  }

  let nextSendOpts = sendOpts;
  if (
    typeof projected.persistedContent === 'string' &&
    projected.persistedContent !== persistedContent &&
    sendOpts &&
    typeof sendOpts === 'object' &&
    !Array.isArray(sendOpts) &&
    persist &&
    typeof persist === 'object' &&
    !Array.isArray(persist)
  ) {
    nextSendOpts = {
      ...(sendOpts as object),
      persistUserMessage: {
        ...(persist as object),
        content: projected.persistedContent,
      },
    };
  }

  return {
    message: { ...msg, content: nextContent },
    sendOpts: nextSendOpts,
    ...(materialized.assertQueuedAttachmentsCurrent
      ? { assertQueuedAttachmentsCurrent: materialized.assertQueuedAttachmentsCurrent }
      : {}),
    ...(materialized.cleanupAfterAcceptance
      ? { cleanupAfterAcceptance: materialized.cleanupAfterAcceptance }
      : {}),
    ...(materialized.cleanupBeforeAcceptance
      ? { cleanupBeforeAcceptance: materialized.cleanupBeforeAcceptance }
      : {}),
    ...(materialized.cleanupLocalMaterialization
      ? { cleanupLocalMaterialization: materialized.cleanupLocalMaterialization }
      : {}),
  };
}

async function cleanupSessionTempAttachments(sessionId: string): Promise<void> {
  const dir = TEMP_DIRS_BY_SESSION.get(sessionId);
  if (!dir) return;
  TEMP_DIRS_BY_SESSION.delete(sessionId);
  try {
    await fs.rm(dir, { recursive: true, force: true });
    const ownerRoot = path.dirname(dir);
    const ownerStillInUse = [...TEMP_DIRS_BY_SESSION.values()].some(
      (candidate) => path.dirname(candidate) === ownerRoot,
    );
    if (!ownerStillInUse) {
      const remaining = await fs.readdir(ownerRoot).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (remaining?.every((entry) => entry === TEMP_OWNER_RECORD_NAME)) {
        await fs.rm(ownerRoot, { recursive: true, force: true });
      }
    }
  } catch (e) {
    log.warn('cleanup temp attachments failed', { sessionId, error: String(e) });
  }
}

function restoreQueuedAttachmentParts(
  sessionId: string, receipts: readonly QueuedAttachmentReceipt[], assertOwner: () => void,
): MaterializedAttachmentPart[] {
  const io = ports.captureIO?.(sessionId) ?? legacyIO;
  return receipts.map(receipt => {
    const refs = [receipt.url];
    const asset = receipt.kind === 'cache' ? io.imageCacheStore : io.cindyMediaBlobStore;
    try { refs.push(asset.resolveSafe(receipt.url).absPath); } catch { }
    return { refs, receipt, cleanup: async () => {
      assertOwner();
      if (receipt.kind === 'cache') await io.imageCacheStore.removeFile(receipt.url);
      else await io.cindyMediaLedger.removeRefById(receipt.refId);
    } };
  });
}

async function cleanupOrphanedTempAttachments(options: {
  currentOwner: ReviewRunOwner;
  root?: string;
  processIsAlive?: ReviewProcessAliveProbe;
  ownerLivenessProbe?: ReviewOwnerLivenessProbe;
  now?: () => number;
}): Promise<void> {
  const sharedRoot = options.root ?? tempRoot();
  const entries = await fs.readdir(sharedRoot, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  if (entries.length === 0) return;
  await assertRealTempDirectory(sharedRoot);
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const now = options.now?.() ?? Date.now();

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = TEMP_OWNER_ROOT_NAME.exec(entry.name);
    if (!match) continue;
    const ownerPid = Number(match[1]);
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) continue;

    const candidate = path.join(sharedRoot, entry.name);
    const stat = await fs.lstat(candidate).catch(() => null);
    if (
      !stat ||
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      (currentUid !== null && stat.uid !== currentUid)
    ) {
      continue;
    }
    const record = await loadTempOwnerRecord(candidate, currentUid);
    if (!record || record.owner.processId !== ownerPid) {
      const lastKnownActiveAt = Math.max(stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs);
      if (now - lastKnownActiveAt < TEMP_OWNER_MAX_AGE_MS) continue;
      await fs.rm(candidate, { recursive: true, force: true });
      continue;
    }
    const status = await reviewRunOwnerStatus(
      record.owner,
      options.currentOwner,
      options.processIsAlive,
      options.ownerLivenessProbe,
    );
    if (status === 'alive') continue;
    if (status === 'unknown' && now < record.expiresAt) continue;
    for (const [sessionId, dir] of TEMP_DIRS_BY_SESSION) {
      if (path.dirname(dir) === candidate) TEMP_DIRS_BY_SESSION.delete(sessionId);
    }
    await fs.rm(candidate, { recursive: true, force: true });
  }
}

return {
  configureTempAttachmentOwner, tempAttachmentRootPath, writeTempFile, normalizeUserMessage,
  materializeQueuedOssAttachmentsDeferred, collectQueuedAttachmentRefs, materializeDirectSendOssAttachments,
  restoreQueuedAttachmentParts,
  cleanupSessionTempAttachments, cleanupOrphanedTempAttachments,
};
}
