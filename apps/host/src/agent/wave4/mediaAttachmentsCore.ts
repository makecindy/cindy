import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { attachmentTransferFile, type AttachmentTransfer } from '../../../../desktop/src/main/cindy-media/attachmentTransferCore.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { readSessionImageTransfer } from '../../../../desktop/src/main/cindy-media/sessionImageTransferCore.js';
import { mimeTypeForExt } from '../../../../desktop/src/main/lightboxMediaActions.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isDangerousAttachmentName } from '../../../../desktop/src/shared/attachmentSafety.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createMediaBufferIngress } from './mediaBufferIngress.js';
import { createMediaFileGrants } from './mediaFileGrants.js';
import type { Wave4Scope } from './runtimeOwners.js';

type Lease = AdmissionLease & { assertDeliveryCurrent(): void };
type Request = HostIpcHandlerContext;

export const attachmentChannels = ['chat-attachment:stage', 'image-cache:from-path', 'image-cache:from-buffer'] as const;

function reject(): never {
  throwIpcError('PRECONDITION_FAILED', 'Attachment transfer unavailable');
}

function validate(transfer: AttachmentTransfer, ctx: Request, channel: string) {
  if (!transfer || transfer.purpose !== channel || transfer.documentId !== ctx.callerDocument ||
      !matchesHostIpcOwnerStamp(transfer.owner, ctx.owner) || !ctx.owner.dataOwnerId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(transfer.transferId) ||
      !/^[0-9a-f]{64}$/.test(transfer.digest) || !transfer.name || /[\\/:*\x00-\x1f?"<>|]/.test(transfer.name) ||
      path.extname(transfer.name).toLowerCase() !== transfer.ext) reject();
  if (channel === 'chat-attachment:stage') {
    if (transfer.sessionId || !isDangerousAttachmentName(transfer.name) || transfer.mimeType !== 'application/octet-stream') reject();
  } else {
    if (!transfer.sessionId.trim()) reject();
    if (channel === 'image-cache:from-path' &&
        (!/^\.(png|jpe?g|gif|webp)$/.test(transfer.ext) || mimeTypeForExt(transfer.ext) !== transfer.mimeType)) reject();
  }
}

export function createAttachmentIngress(ports: {
  profile: string;
  authority: HostTaskWriteAdmissionDeps;
  admission(): AdmissionLease | null;
  capture(ctx: Request): Wave4Scope;
  published(scope: Wave4Scope, file: string, stat: import('node:fs').BigIntStats): void;
}) {
  const used = new Map<string, number>();
  const publication = createMediaPublicationLock(() => ports.profile);

  return async (channel: typeof attachmentChannels[number], input: unknown, ctx: Request) => {
    const scope = ports.capture(ctx);
    scope.assertBeforeCommit();
    const lease = ports.admission();
    if (!lease || typeof (lease as Lease).assertDeliveryCurrent !== 'function') reject();
    const transfer = input as AttachmentTransfer;
    validate(transfer, ctx, channel);
    const transferId = attachmentTransferFile(transfer);
    const now = Date.now();
    for (const [key, expires] of used) if (expires <= now) used.delete(key);
    if (used.has(transferId) || used.size >= 4096 || !Number.isSafeInteger(transfer.expires) ||
        transfer.expires <= now || transfer.expires > now + 120_000) reject();
    used.set(transferId, transfer.expires);
    const check = () => {
      scope.assertBeforeCommit();
      if (ports.admission() !== lease || transfer.expires <= Date.now()) reject();
    };
    const auth = {
      authority: {
        assertWritable() { check(); ports.authority.assertWritable(); },
        isOwnerBoundaryPending: () => ports.authority.isOwnerBoundaryPending(),
        readOwnerStamp: () => ports.authority.readOwnerStamp(),
        profileHoldGeneration: () => ports.authority.profileHoldGeneration(),
      },
      admission: () => ports.admission() === lease ? lease as Lease : null,
      captureDocument: () => scope,
    };
    if (channel === 'image-cache:from-buffer') {
      return await createMediaBufferIngress({
        ...auth,
        async readTransfer(profile) {
          check();
          const buffer = await readSessionImageTransfer(profile, { ...transfer, transferId });
          check();
          return { buffer, mimeType: transfer.mimeType };
        },
      })(input, ctx);
    }
    const grants = createMediaFileGrants({
      ...auth,
      published(file, stat) { scope.assertCurrent(); ports.published(scope, file, stat); },
      takeSelection(registration) {
        check();
        if (registration !== scope.registration) reject();
        return { signal: scope.signal, file: path.join(lease.profile, 'media-handover', transferId), transfer };
      },
    });
    if (channel === 'image-cache:from-path') {
      return await grants.ingestImageFromPath(grants.issue(ctx, 'image-from-path'), ctx);
    }
    return await publication.withRootLock(async () => {
      check();
      return grants.stageAttachment(grants.issue(ctx, 'attachment-stage'), ctx);
    });
  };
}
