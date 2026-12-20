import { createHash } from 'node:crypto';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDangerousAttachmentName } from '../../shared/attachmentSafety.js';
import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';
import { mimeTypeForExt, REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions.js';
import { requireObject, throwIpcError } from '../utils/ipcValidate.js';
import { withSessionImageTransfer, type SessionImageTransfer } from './sessionImageTransferCore.js';

export function isAttachmentTransfer(channel: string) {
  return channel === 'image-cache:from-buffer' || channel === 'image-cache:from-path' || channel === 'chat-attachment:stage';
}

export interface AttachmentTransfer extends SessionImageTransfer {
  documentId: string;
  owner: HostIpcOwnerStamp;
  purpose: string;
  expires: number;
}

export function attachmentTransferFile(transfer: AttachmentTransfer) {
  const { transferId, purpose, documentId, owner, sessionId, name, ext, mimeType, digest, expires } = transfer;
  const binding = JSON.stringify([transferId, purpose, documentId, owner.dataOwnerId, owner.ownerGeneration,
    sessionId, name, ext, mimeType, digest, expires]);
  const id = createHash('sha256').update(binding).digest('hex');
  return [id.slice(0, 8), id.slice(8, 12), '4' + id.slice(13, 16), '8' + id.slice(17, 20), id.slice(20, 32)].join('-');
}

function invalid(): never {
  throwIpcError('INVALID_PARAMS', 'Invalid chat attachment');
}

export async function forwardAttachment(channel: string, args: readonly unknown[], ports: {
  document: { id: string; signal: AbortSignal };
  profileDir: string;
  readOwner(): HostIpcOwnerStamp | null;
  invoke(input: AttachmentTransfer): Promise<unknown>;
}) {
  const owner = ports.readOwner();
  const check = () => {
    ports.document.signal.throwIfAborted();
    const current = ports.readOwner();
    if (!owner?.dataOwnerId || !current || !matchesHostIpcOwnerStamp(owner, current)) {
      throwIpcError('OWNER_CHANGED', 'Attachment owner changed');
    }
  };
  check();
  if (!isAttachmentTransfer(channel) || args.length !== 1) invalid();
  const input = requireObject(args[0]);
  const stage = channel === 'chat-attachment:stage';
  const paste = channel === 'image-cache:from-buffer';
  const keys = paste ? ['sessionId', 'buffer', 'mimeType', 'suggestedName'] : ['selectedPath', 'buffer', 'name', 'sessionId'];
  if (Object.keys(input).some(key => !keys.includes(key))) invalid();
  const { buffer } = input;
  const sessionId = stage ? '' : input.sessionId;
  if (!(buffer instanceof Uint8Array) || buffer.byteLength > REMOTE_IMAGE_MAX_BYTES ||
      typeof sessionId !== 'string' || (!stage && !sessionId.trim())) invalid();
  const name = paste ? 'clipboard' : input.name;
  if (typeof name !== 'string' || !name || /[\\/:*\x00-\x1f?"<>|]/.test(name) || name === '.' || name === '..') invalid();
  const ext = path.extname(name).toLowerCase();
  const mimeType = paste ? input.mimeType : stage ? 'application/octet-stream' : mimeTypeForExt(ext);
  if (typeof mimeType !== 'string') invalid();
  if (!paste) {
    const file = input.selectedPath;
    if (typeof file !== 'string' || path.basename(file) !== name || /^(?:\\\\|\/\/)/.test(file) ||
        (stage ? !isDangerousAttachmentName(name) : !/^\.(?:png|jpe?g|gif|webp)$/.test(ext))) invalid();
    const denied = [...getSensitiveMediaBlocklist(), ports.profileDir, await fs.realpath(ports.profileDir)];
    if (!isPathAllowedAgainst(file, denied) || !isPathAllowedAgainst(await fs.realpath(file), denied)) {
      throwIpcError('PERMISSION_DENIED', 'Attachment source unavailable');
    }
  }
  check();
  const image = { buffer: Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength), name, ext, mimeType };
  const stamp = { owner: { ...owner! }, documentId: ports.document.id, purpose: channel, expires: Date.now() + 120_000 };
  const result = await withSessionImageTransfer(ports.profileDir, image, sessionId, transfer => {
    check();
    return ports.invoke({ ...transfer, ...stamp });
  }, transfer => attachmentTransferFile({ ...transfer, ...stamp }));
  check();
  return result;
}
