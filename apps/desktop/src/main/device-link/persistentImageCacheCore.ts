import { remoteMediaTraffic } from './remoteMediaDrainCore.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { getActiveAppSession } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import type { createIntegrationCache } from '../cindy-media/integrationCacheCore.js';

export const REMOTE_MEDIA_INTEGRATION = 'remote-media';

export function createPersistentImageCache(ports: Pick<ReturnType<typeof createIntegrationCache>, 'integrationCacheGet' | 'integrationCachePut'>,
  captureValidity: () => () => void) {
  return function persistentImageCache(identity: string[], expectedHash?: string, assertValid?: () => void) {
    const session = getActiveAppSession();
    if (!session.dataOwnerId) return null;
    const assertCache = captureValidity();
    const current = remoteMediaTraffic.capture();
    const assertCurrent = () => { assertValid?.(); assertCache(); current(); };
    const db = getDbClient().drizzle;
    const key = `${REMOTE_MEDIA_INTEGRATION}:${createHash('sha256')
      .update(JSON.stringify([session.mode, session.dataOwnerId, ...identity]))
      .digest('hex')}`;
    const access = {
      async get(maxBytes: number) {
        assertCurrent();
        const hit = await ports.integrationCacheGet(key, db, assertCurrent);
        assertCurrent();
        if (!hit || !hit.mimeType.startsWith('image/')) return null;
        const file = await fs.open(hit.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => null);
        if (!file) { assertCurrent(); return null; }
        try {
          assertCurrent();
          const stat = await file.stat();
          if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
          const bytes = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
            if (!bytesRead) return null;
            offset += bytesRead;
          }
          assertCurrent();
          if (
            bytes.length > maxBytes ||
            createHash('sha256').update(bytes).digest('hex') !== hit.hash
          )
            return null;
          return { bytes, mimeType: hit.mimeType, url: hit.url };
        } finally {
          await file.close();
        }
      },
      async put(bytes: Buffer, mimeType: string) {
        assertCurrent();
        const verified = sniffMediaMime(bytes, mimeType);
        if (!verified?.startsWith('image/')) return;
        if (
          expectedHash && createHash('sha256').update(bytes).digest('hex') !== expectedHash
        )
          return;
        return ports.integrationCachePut(
          {
            cacheKey: key,
            integration: REMOTE_MEDIA_INTEGRATION,
            buffer: bytes,
            mimeType: verified,
            assertStillValid: assertCurrent,
          },
          db,
        );
      },
    };
    return {
      get: (maxBytes: number) => remoteMediaTraffic.track(assertCurrent, () => access.get(maxBytes)),
      put: (bytes: Buffer, mimeType: string) => remoteMediaTraffic.track(assertCurrent, () => access.put(bytes, mimeType)),
    };
  }
}
