import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { getBlobInfo, sessionCanRead } from '../../desktop/src/main/cindy-media/ledger.js';
import { sniffMediaMime } from '../../desktop/src/main/cindy-media/sniffMediaMime.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { getSessionRowSnapshotStrict } from '../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { isSafeSessionPathSegment } from '../../desktop/src/main/sessionIds.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { BROWSER_ATTACHMENT_MAX_BYTES } from '../../desktop/src/shared/browserAttachment.js';
import { hostBlobStore } from './media-store.js';

function unavailable(): never {
  return throwIpcError('NOT_FOUND', 'Image is unavailable for this task');
}

export function createBrowserAttachmentImageHandler(ports: {
  getOwner: typeof getCurrentDbClientSnapshot;
  readSession: (id: string) => Promise<{ status: string } | null>;
  blobs: typeof hostBlobStore;
}) {
  return async (query: URLSearchParams, response: ServerResponse, assertAdmitted: () => void) => {
    const sessionId = query.get('sessionId');
    const hash = query.get('hash');
    if (query.size !== 2 || !sessionId || sessionId.length > 256 || !isSafeSessionPathSegment(sessionId) ||
        !hash || !/^[a-f0-9]{64}$/.test(hash)) {
      throwIpcError('INVALID_PARAMS', 'A task and an image hash are required');
    }
    const owner = ports.getOwner();
    if (!owner) return unavailable();
    const check = () => {
      assertAdmitted();
      if (ports.getOwner() !== owner) throwIpcError('OWNER_CHANGED', 'Image owner changed');
    };
    check();
    const db = owner.client.drizzle;
    const authorized = async () => {
      const [grant, session] = await Promise.all([sessionCanRead(hash, sessionId, db), ports.readSession(sessionId)]);
      check();
      return grant && session !== null && session.status !== 'deleted';
    };
    const [info, allowed] = await Promise.all([getBlobInfo(hash, db), authorized()]);
    check();
    if (!allowed || !info || info.bytes < 1 || info.bytes > BROWSER_ATTACHMENT_MAX_BYTES ||
        !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(info.mimeType) || ports.blobs.mimeForExt(info.ext) !== info.mimeType) return unavailable();

    const { file, mimeType, totalSize } = await ports.blobs.openBlobFile(ports.blobs.blobUrl(hash, info.ext)).catch(unavailable);
    try {
      if (mimeType !== info.mimeType || totalSize !== info.bytes) return unavailable();
      const header = Buffer.alloc(Math.min(16, totalSize));
      const { bytesRead } = await file.read(header, 0, header.length, 0).catch(unavailable);
      if (sniffMediaMime(header.subarray(0, bytesRead)) !== mimeType || !await authorized()) return unavailable();
      response.writeHead(200, { 'content-type': mimeType, 'content-length': totalSize,
        'cache-control': 'private, no-store', 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' });
      await pipeline(file.createReadStream({ start: 0, end: totalSize - 1 }), async function* (chunks) {
        for await (const chunk of chunks) { check(); yield chunk; }
      }, response);
    } finally { await file.close(); }
  };
}

export const serveBrowserAttachmentImage = createBrowserAttachmentImageHandler({
  getOwner: getCurrentDbClientSnapshot, readSession: getSessionRowSnapshotStrict, blobs: hostBlobStore,
});
