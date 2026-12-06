import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { createMediaFetch } from '../../desktop/src/main/device-link/mediaFetch.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { getBlobInfo } from '../../desktop/src/main/cindy-media/ledger.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../desktop/src/main/localDb/schema.js';
import { activeOwnerScopeKey, getActiveAppSession } from '../../desktop/src/main/appSessionState.js';
import { hostBlobStore } from './media-store.js';
import type { HostMediaTransfer } from './media-transfer.js';

const images = createImageCacheStore(getUserDataDir);

function captureOwnerScope() {
  const owner = getCurrentDbClientSnapshot();
  const scope = activeOwnerScopeKey();
  if (!owner || owner.userId !== getActiveAppSession().dataOwnerId) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  return { owner, scope };
}

function assertOwnerScopeCurrent(captured: { owner: ReturnType<typeof getCurrentDbClientSnapshot>; scope: string }) {
  if (captured.owner !== getCurrentDbClientSnapshot() || captured.scope !== activeOwnerScopeKey()) {
    throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  }
}

async function assertOwnedSession(sessionId: string): Promise<void> {
  if (!sessionId) throw new Error('Media is not available in this account');
  const captured = captureOwnerScope();
  const [row] = await captured.owner.client.drizzle
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  assertOwnerScopeCurrent(captured);
  if (!row) throw new Error('Media is not available in this account');
}

async function resolveOwnedBlob(url: string) {
  const blob = hostBlobStore.resolveSafe(url);
  const captured = captureOwnerScope();
  const info = await getBlobInfo(blob.hash, captured.owner.client.drizzle);
  assertOwnerScopeCurrent(captured);
  if (info?.mimeType !== blob.mimeType || info.ext !== path.extname(blob.absPath)) {
    throw new Error('Media is not available in this account');
  }
  return blob;
}

function relativeIfInside(root: string, target: string): string | null {
  const relative = path.relative(root, target);
  if (relative === '' || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return null;
  }
  return relative;
}

async function resolveRealIfExists(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function resolveOwnedImage(url: string) {
  const resolved = images.resolveSafe(url);
  const relative = relativeIfInside(images.getCacheRoot(), resolved.absPath);
  if (!relative) throw new Error('Media is not available in this account');
  const parts = relative.split(path.sep);
  if (parts.length < 2 || !parts[0]) throw new Error('Media is not available in this account');
  await assertOwnedSession(parts[0]);
  return resolved;
}

async function assertLocalMediaPath(absPath: string): Promise<void> {
  const blobRoot = hostBlobStore.getBlobsRoot();
  const realBlobRoot = await resolveRealIfExists(blobRoot);
  if (realBlobRoot && relativeIfInside(realBlobRoot, absPath)) {
    // The same ledger applies when a local path names bytes in the shared store.
    const url = 'cindy-media://blobs/' + path.basename(absPath);
    const blob = await resolveOwnedBlob(url);
    const expected = path.join(realBlobRoot, path.relative(blobRoot, blob.absPath));
    if (path.relative(expected, absPath) !== '') throw new Error('Media is not available in this account');
    return;
  }

  const imageRoot = images.getCacheRoot();
  const realImageRoot = await resolveRealIfExists(imageRoot);
  if (realImageRoot) {
    const relative = relativeIfInside(realImageRoot, absPath);
    if (relative) {
      const parts = relative.split(path.sep);
      if (parts.length < 2 || !parts[0]) throw new Error('Media is not available in this account');
      await assertOwnedSession(parts[0]);
      return;
    }
  }

  // Other shared cache namespaces under cc-agent/ (e.g. feishu/discord/telegram/lizi)
  // have no per-account ownership ledger on Host; refuse direct path reads.
  const sharedCacheRoot = path.dirname(imageRoot);
  const realSharedCacheRoot = await resolveRealIfExists(sharedCacheRoot);
  if (realSharedCacheRoot && relativeIfInside(realSharedCacheRoot, absPath)) {
    throw new Error('Media is not available in this account');
  }
}

/**
 * The desktop's media fetch over the Host's own stores: cindy-media blobs are
 * checked against the active account's media_blobs ledger, per-session
 * xdt-image caches are checked against the active account's sessions table, and
 * unowned shared caches, xdt-video, and SSH media fail closed.
 */
export function createHostMediaFetch(deps: { uploadLocalFile: HostMediaTransfer['uploadLocalFile'] }) {
  return createMediaFetch({
    imageCacheStore: { resolveSafe: resolveOwnedImage },
    videoCacheStore: {
      resolveSafe: () => { throw new Error('xdt-video is not produced on the Host'); },
    },
    resolveBlob: resolveOwnedBlob,
    assertLocalMediaPath,
    materializeSshRemoteMedia: async () => { throw new Error('SSH media requires the remote file service'); },
    getSessionFsSnapshot: async () => null,
    // Shared tasks are M3 on the Host; nothing here captures one.
    assertSharedTaskMedia: async () => { throw new Error('Shared task media is not connected on this Host'); },
    uploadLocalFile: deps.uploadLocalFile,
    ownerScopeKey: activeOwnerScopeKey,
    mediaCacheScope: () => '',
  });
}

export type HostMediaFetch = ReturnType<typeof createHostMediaFetch>;
