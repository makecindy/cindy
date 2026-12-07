import { projectKeyComparisonKey } from '../shared/projectKeys.js';
import { getSharp } from './utils/lazySharp.js';
import { createBlobStore } from './cindy-media/blobStore.js';
import { createMediaIngest } from './cindy-media/ingestCore.js';
import { createMediaRefCompensationJournal } from './cindy-media/refCompensationJournal.js';
import { removeRefs, removeRefsExceptHash } from './cindy-media/ledger.js';
import { getUserDataDir } from './userDataPath.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
} from './appSessionState.js';
import { getDbClient } from './localDb/client/current.js';
import { drizzleForWrite } from './localDb/client/drizzleProxy.js';
import {
  isProjectImageDraft,
  isProjectImage,
  PROJECT_ICON_MAX_SIZE,
  PROJECT_ICON_MIN_SIZE,
  type ProjectIconImageOptions,
} from '@cindy/maker-shared/project-alias-sync';
import { throwIpcError } from './utils/ipcValidate.js';
function mediaProjectKey(key: string): string {
  return key.startsWith('auto:')
    ? `auto:${projectKeyComparisonKey(key.slice(5), process.platform) ?? key.slice(5)}`
    : (projectKeyComparisonKey(key, process.platform) ?? key);
}
const blobs = createBlobStore({ getUserDataDir });
const journal = createMediaRefCompensationJournal({
  getUserDataDir,
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
});
const media = createMediaIngest({
  blobStore: blobs,
  withMediaRefCompensation: journal.withMediaRefCompensation,
});
export async function importProjectIcon(
  value: string,
  projectKey: string,
  assertCurrent: () => void,
  preSend?: () => void,
): Promise<string> {
  if (!isProjectImageDraft(value)) throwIpcError('INVALID_PARAMS', 'Invalid project image');
  const client = getDbClient();
  const db = drizzleForWrite(client, preSend);
  const scope = journal.captureMediaRefCompensationScope();
  const input = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
  let buffer: Buffer;
  try {
    const decoder = getSharp()(input, { limitInputPixels: 16_000_000, animated: false });
    const info = await decoder.metadata();
    if (!['png', 'jpeg', 'webp'].includes(info.format ?? '')) throw new Error('Unsupported image');
    buffer = await decoder.rotate().resize(256, 256, { fit: 'cover' }).png().toBuffer();
    if (buffer.length > 300_000) throw new Error('Image too large');
  } catch {
    throwIpcError('INVALID_PARAMS', 'Unable to decode project image');
  }
  assertCurrent();
  const result = await media.ingestMedia(
    {
      buffer,
      mimeType: 'image/png',
      isCache: false,
      refs: [
        { refKind: 'integration-cache', refId: `project-icon:${mediaProjectKey(projectKey)}` },
      ],
      assertStillValid: assertCurrent,
      refCompensationScope: scope,
    },
    db,
    preSend ? client.drizzle : db,
  );
  return result.url;
}
/** Only called after the profile is persisted, under its owner write lock. */
export async function releasePreviousProjectImages(
  projectKey: string,
  icon: string | null,
  assertCurrent: () => void,
  preSend?: () => void,
) {
  assertCurrent();
  const db = drizzleForWrite(getDbClient(), preSend);
  const params = {
    refKind: 'integration-cache' as const,
    refId: `project-icon:${mediaProjectKey(projectKey)}`,
  };
  if (isProjectImage(icon))
    await removeRefsExceptHash({ ...params, keepHash: blobs.parseBlobUrl(icon)!.hash }, db);
  else await removeRefs(params, db);
}
const MAX_ICON_VARIANT_CACHE_ENTRIES = 256;
const iconVariantCache = new Map<string, string>();

function getCachedIconVariant(cacheKey: string): string | undefined {
  const value = iconVariantCache.get(cacheKey);
  if (value === undefined) return undefined;
  iconVariantCache.delete(cacheKey);
  iconVariantCache.set(cacheKey, value);
  return value;
}

function setCachedIconVariant(cacheKey: string, dataUrl: string): void {
  iconVariantCache.delete(cacheKey);
  iconVariantCache.set(cacheKey, dataUrl);
  while (iconVariantCache.size > MAX_ICON_VARIANT_CACHE_ENTRIES) {
    iconVariantCache.delete(iconVariantCache.keys().next().value!);
  }
}

export function clearProjectIconVariantCache(): void {
  iconVariantCache.clear();
}

export async function readProjectIconBytes(
  icon: string,
  options?: ProjectIconImageOptions,
): Promise<string> {
  const targetFormat = options?.format === 'webp' ? 'webp' : 'png';
  const targetMaxSize =
    typeof options?.maxSize === 'number' && Number.isFinite(options.maxSize)
      ? Math.min(
          PROJECT_ICON_MAX_SIZE,
          Math.max(PROJECT_ICON_MIN_SIZE, Math.round(options.maxSize)),
        )
      : PROJECT_ICON_MAX_SIZE;
  const needsTranscode = targetFormat !== 'png' || targetMaxSize < PROJECT_ICON_MAX_SIZE;
  const parsed = needsTranscode ? blobs.parseBlobUrl(icon) : null;
  const cacheKey = parsed ? `${parsed.hash}:${targetFormat}:${targetMaxSize}` : null;
  if (cacheKey) {
    const cached = getCachedIconVariant(cacheKey);
    if (cached !== undefined) return cached;
  }

  const result = await blobs.readFile(icon);
  if (result.buffer.length > 300_000)
    throwIpcError('INVALID_PARAMS', 'Project image exceeds thumbnail limit');

  if (!needsTranscode) {
    return `data:image/png;base64,${result.buffer.toString('base64')}`;
  }

  try {
    let pipeline = getSharp()(result.buffer, { limitInputPixels: 16_000_000, animated: false });
    if (targetMaxSize < PROJECT_ICON_MAX_SIZE) {
      pipeline = pipeline.resize(targetMaxSize, targetMaxSize, {
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    const encoded =
      targetFormat === 'webp'
        ? await pipeline.webp({ quality: 80, effort: 4 }).toBuffer()
        : await pipeline.png().toBuffer();
    if (encoded.length > 0 && encoded.length <= 300_000) {
      const dataUrl = `data:image/${targetFormat};base64,${encoded.toString('base64')}`;
      if (cacheKey) setCachedIconVariant(cacheKey, dataUrl);
      return dataUrl;
    }
  } catch {
    // Graceful fallback to original PNG if sharp is unavailable or transcoding fails.
  }

  return `data:image/png;base64,${result.buffer.toString('base64')}`;
}
