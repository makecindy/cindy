import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createImageCacheStore } from '../imageCacheStore.js';
import { getBlobInfo, type LedgerDb } from './ledger.js';
import { REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions.js';
import { messages, sessions } from '../localDb/schema.js';
import { readPinnedFile } from '../utils/pinnedDirectory.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';
import { probeImageSize } from '../cindy-brain/imageProbe.js';
import { createBlobStore } from './blobStore.js';

function unavailable(): never {
  throwIpcError('NOT_FOUND', 'Image is unavailable for this account');
}

async function hasHistoricalImage(db: LedgerDb, sessionId: string | null, url: string) {
  const content = messages.content;
  const payload = sql`CASE WHEN json_valid(${content}) THEN json_extract(${content}, '$') END`;
  const row = await db.select({ id: messages.id }).from(messages)
    .innerJoin(sessions, eq(sessions.id, messages.sessionId))
    .where(and(sessionId === null ? undefined : eq(sessions.id, sessionId), isNull(sessions.remoteHostId), isNull(sessions.agentDeviceId),
      sql`CASE WHEN json_valid(${payload}) THEN CASE ${messages.role}
        WHEN 'user' THEN EXISTS (
          SELECT 1 FROM json_each(${payload}, '$.images') AS image
          WHERE CASE WHEN image.type = 'object' THEN json_extract(image.value, '$.url') END = ${url}
        )
        WHEN 'tool_result' THEN json_extract(${payload}, '$.xdt_image_url') = ${url} OR EXISTS (
          SELECT 1 FROM json_each(${payload}, '$.xdt_image_urls') WHERE value = ${url}
        ) END END`))
    .limit(1);
  return row.length > 0;
}

async function readLegacyImage(db: LedgerDb, profileDir: string, url: string, check: () => void) {
  const images = createImageCacheStore(() => profileDir);
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.port || url.includes('?') || url.includes('#')) return unavailable();
  const target = images.resolveSafe(url);
  if (!target.mimeType.startsWith('image/')) return unavailable();
  check();
  const bytes = await readPinnedFile(profileDir, target.absPath, REMOTE_IMAGE_MAX_BYTES);
  check();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const info = await getBlobInfo(hash, db);
  check();
  if (info?.mimeType !== target.mimeType || info.bytes !== bytes.length) {
    const sessionId = images.toSessionImageCacheKey(url) ? decodeURIComponent(parsed.hostname) : null;
    if (sessionId === null && !images.isReservedImageUrl(url)) return unavailable();
    if (!await hasHistoricalImage(db, sessionId, url)) return unavailable();
    check();
  }
  return { base64: bytes.toString('base64'), mimeType: target.mimeType };
}

export async function readOwnerPreviewSize(db: LedgerDb, profileDir: string, url: string, check: () => void) {
  requireString(url, 'url');
  check();
  try {
    const store = createBlobStore({ getUserDataDir: () => profileDir });
    const ref = store.parseBlobUrl(url);
    if (!ref) return unavailable();
    const info = await getBlobInfo(ref.hash, db);
    check();
    if (!info || info.ext !== ref.ext || !info.mimeType.startsWith('image/')) return unavailable();
    const { file, totalSize, mimeType } = await store.openBlobFile(url);
    try {
      if (totalSize !== info.bytes || info.mimeType !== mimeType) return unavailable();
      const header = Buffer.alloc(Math.min(totalSize, 64 * 1024));
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      check();
      const size = probeImageSize(header.subarray(0, bytesRead));
      if (size) return size;
      if (bytesRead === totalSize || totalSize > 48 * 1024 * 1024) return unavailable();
      const bytes = await file.readFile();
      check();
      return probeImageSize(bytes) ?? unavailable();
    } finally {
      await file.close();
    }
  } catch {
    check();
    return unavailable();
  }
}

export async function readOwnerCachedImage(db: LedgerDb, profileDir: string, url: string, check: () => void) {
  requireString(url, 'url');
  check();
  try {
    if (url.startsWith('xdt-image://')) return await readLegacyImage(db, profileDir, url, check);
    const store = createBlobStore({ getUserDataDir: () => profileDir });
    const ref = store.parseBlobUrl(url);
    if (!ref) return unavailable();
    const info = await getBlobInfo(ref.hash, db);
    check();
    if (!info || info.ext !== ref.ext || !info.mimeType.startsWith('image/')) return unavailable();
    const resolved = store.resolveSafe(url);
    if (info.mimeType !== resolved.mimeType || info.bytes > REMOTE_IMAGE_MAX_BYTES) return unavailable();
    const bytes = await readPinnedFile(profileDir, resolved.absPath, info.bytes);
    check();
    if (bytes.length !== info.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.hash) return unavailable();
    const current = await getBlobInfo(ref.hash, db);
    check();
    if (!current || current.ext !== ref.ext || current.mimeType !== info.mimeType || current.bytes !== bytes.length) return unavailable();
    return { base64: bytes.toString('base64'), mimeType: info.mimeType };
  } catch {
    check();
    return unavailable();
  }
}
