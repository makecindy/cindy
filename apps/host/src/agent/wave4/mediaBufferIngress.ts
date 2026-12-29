import { lstatSync, realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { recordBlob } from '../../../../desktop/src/main/cindy-media/ledger.js';
import { assertSameMediaDirectory } from '../../../../desktop/src/main/cindy-media/mediaDirectory.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { sniffMediaMime } from '../../../../desktop/src/main/cindy-media/sniffMediaMime.js';
import { REMOTE_IMAGE_MAX_BYTES } from '../../../../desktop/src/main/lightboxMediaActions.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { requireObject, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };

interface MediaBufferPorts {
  authority: HostTaskWriteAdmissionDeps;
  admission(): Lease | null;
  readTransfer?(profile: string): Promise<{ buffer: Buffer; mimeType: string }>;
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
}

function invalid(): never {
  throwIpcError('INVALID_PARAMS', 'Invalid encoded image');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original image destination changed');
}

function hasImageEnd(buffer: Buffer, mimeType: string) {
  switch (mimeType) {
    case 'image/png': return buffer.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'));
    case 'image/jpeg': return buffer.at(-2) === 0xff && buffer.at(-1) === 0xd9;
    case 'image/gif': return buffer.at(-1) === 0x3b;
    case 'image/webp': return buffer.readUInt32LE(4) + 8 === buffer.length;
    default: return false;
  }
}

export function decodeMediaBuffer(input: unknown) {
  const params = requireObject(input);
  const { sessionId, mimeType, suggestedName } = params;
  if (typeof sessionId !== 'string' || (suggestedName !== undefined && typeof suggestedName !== 'string') ||
      typeof mimeType !== 'string' || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mimeType) ||
      Object.keys(params).some(key => !['buffer', 'mimeType', 'sessionId', 'suggestedName'].includes(key))) invalid();
  const packet = requireObject(params.buffer, 'buffer');
  const { encoding, byteLength, data } = packet;
  if (encoding !== 'base64' || Object.keys(packet).length !== 3 || typeof data !== 'string' ||
      typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength <= 0) invalid();
  if (byteLength > REMOTE_IMAGE_MAX_BYTES || data.length > Math.ceil(REMOTE_IMAGE_MAX_BYTES / 3) * 4)
    throwIpcError('INVALID_PARAMS', 'Image exceeds size limit');
  const padding = (3 - byteLength % 3) % 3;
  if (data.length !== Math.ceil(byteLength / 3) * 4 || !data.endsWith('='.repeat(padding))) invalid();
  const digits = data.slice(0, data.length - padding);
  if (/[^A-Za-z0-9+/]/.test(digits) ||
      (padding === 2 && !/[AQgw]$/.test(digits)) ||
      (padding === 1 && !/[AEIMQUYcgkosw048]$/.test(digits))) invalid();
  const buffer = Buffer.from(data, 'base64');
  if (buffer.length !== byteLength) invalid();
  return verifyImageBytes(buffer, mimeType);
}

export function verifyImageBytes(buffer: Buffer, mimeType: string) {
  if (!buffer.length || buffer.length > REMOTE_IMAGE_MAX_BYTES ||
      sniffMediaMime(buffer) !== mimeType || !hasImageEnd(buffer, mimeType)) invalid();
  return { buffer, mimeType };
}

export function createMediaBufferIngress(ports: MediaBufferPorts) {
  const profile = realpathSync.native(getUserDataDir());
  const root = lstatSync(profile, { bigint: true });
  const store = createBlobStore({ getUserDataDir: () => profile, pinnedMaintenance: true });
  const publication = createMediaPublicationLock(() => profile);
  const checkProfile = () => {
    if (realpathSync.native(getUserDataDir()) !== profile) changed();
    assertSameMediaDirectory(root, lstatSync(profile, { bigint: true }));
  };

  return async (input: unknown, ctx: HostIpcHandlerContext) => {
    const lease = ports.admission();
    const snapshot = getCurrentDbClientSnapshot();
    if (!lease || lease.profile !== profile || !snapshot || snapshot.userId !== ctx.owner.dataOwnerId) changed();
    const document = ports.captureDocument(ctx, () => ports.authority.isOwnerBoundaryPending() ? null : ports.authority.readOwnerStamp(), {
      assertCurrent() {
        if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
        else lease.assertCurrent();
      },
    });
    if (!document || !ctx.registerReplyCheck) throwIpcError('PERMISSION_DENIED', 'Original native document required');
    const database = snapshot.client.drizzle;
    const admit = captureHostTaskWriteAdmission(ports.authority, ctx);
    const deliver = () => {
      document.assertCurrent();
      checkProfile();
      if (ports.admission() !== lease || getCurrentDbClientSnapshot() !== snapshot || snapshot.client.drizzle !== database) changed();
    };
    const write = () => {
      deliver();
      lease.assertCurrent();
      admit();
    };
    ctx.registerReplyCheck(() => {
      try { deliver(); return true; } catch { return false; }
    });
    write();
    const transfer = ports.readTransfer ? await ports.readTransfer(profile) : undefined;
    const image = transfer ? verifyImageBytes(transfer.buffer, transfer.mimeType) : decodeMediaBuffer(input);
    const result = await publication.withRootLock(async () => {
      write();
      const blob = await store.writeBlob({ ...image, assertStillValid: write });
      const { hash, ext, url } = blob;
      const file = store.resolveSafe(url).absPath;
      const published = lstatSync(file, { bigint: true });
      const verify = () => {
        checkProfile();
        const current = lstatSync(file, { bigint: true });
        if (!current.isFile() || !current.ino || current.dev !== published.dev || current.ino !== published.ino ||
            current.birthtimeNs !== published.birthtimeNs || !store.hasContainedBlobSync(hash, ext)) changed();
      };
      try {
        verify();
        write();
        await recordBlob({ ...blob, isCache: false }, database);
      } catch (error) {
        if (!blob.deduplicated) await store.deleteBlobFile(hash, ext, 'blobs', verify);
        throw error;
      }
      return { url, filename: hash + ext };
    });
    deliver();
    return result;
  };
}
