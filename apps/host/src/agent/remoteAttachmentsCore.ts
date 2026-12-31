import path from 'node:path';
import {
  isAttachmentOssRef, isPeerAttachmentRef, isScopedPeer, isSharedTaskAttachment, parseAttachmentOssRef,
} from '@cindy/device-link';
import { isAgentNetMediaReference } from '../../../desktop/src/main/device-link/agentNetMediaRouting.js';
import type { DeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { AttachmentIntegrityError, MAX_MEDIA_BYTES, type createMediaTransfer } from '../../../desktop/src/main/device-link/mediaTransfer.js';
import type { DestinationGuard, RemoteAttachment } from '../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';

export type HostRemoteAttachmentTransfer = Pick<ReturnType<typeof createMediaTransfer>, 'downloadToFile' | 'removeRemote'>;

export interface HostRemoteAttachmentBinding {
  downloadToFile: HostRemoteAttachmentTransfer['downloadToFile'];
  removeRemote: HostRemoteAttachmentTransfer['removeRemote'];
  signal: AbortSignal;
  isCurrent(): boolean;
}

export interface HostRemoteAttachmentTransferHolder {
  bind(transfer: HostRemoteAttachmentTransfer): () => void;
  clear(): void;
  capture(): HostRemoteAttachmentBinding | null;
}

export interface HostRemoteAttachmentPort {
  transfer?: HostRemoteAttachmentTransfer;
  transferHolder?: HostRemoteAttachmentTransferHolder;
  captureRemoteControllerAccess?(peerDeviceId: string): (() => void) | null;
  subscribeAccessChange?(listener: () => void): () => void;
}

const PRESERVED_IPC_CODES = new Set([
  'UNSUPPORTED_CAPABILITY', 'DEVICE_LINK_MEDIA_ACCESS_DENIED', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
  'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'NOT_FOUND',
]);

export function createHostRemoteAttachmentTransferHolder(options: {
  readOwnerScope(): string;
  isBoundaryPending?(): boolean;
}): HostRemoteAttachmentTransferHolder {
  let active: { transfer: HostRemoteAttachmentTransfer; ownerScope: string; abort: AbortController } | null = null;
  const retire = (target: typeof active) => {
    if (!target) return;
    if (!target.abort.signal.aborted) {
      target.abort.abort(createIpcError('PRECONDITION_FAILED', 'Host remote attachment transfer retired'));
    }
    if (active === target) active = null;
  };
  return {
    bind(transfer) {
      retire(active);
      const entry = { transfer, ownerScope: options.readOwnerScope(), abort: new AbortController() };
      active = entry;
      return () => retire(entry);
    },
    clear() { retire(active); },
    capture() {
      const entry = active;
      if (!entry || options.isBoundaryPending?.() || options.readOwnerScope() !== entry.ownerScope) return null;
      const isCurrent = () => active === entry && !entry.abort.signal.aborted
        && !options.isBoundaryPending?.() && options.readOwnerScope() === entry.ownerScope;
      return {
        signal: entry.abort.signal,
        isCurrent,
        downloadToFile: (key, destination, integrity, onProgress, signal, guard) => {
          if (!isCurrent()) {
            return Promise.reject(createIpcError('PRECONDITION_FAILED', 'Host remote attachment transfer retired'));
          }
          const combined = signal && signal !== entry.abort.signal
            ? AbortSignal.any([entry.abort.signal, signal]) : entry.abort.signal;
          return entry.transfer.downloadToFile(key, destination, integrity, onProgress, combined, guard);
        },
        removeRemote: async (key, assertCurrent) => {
          if (!isCurrent()) return;
          const guard = () => {
            if (!isCurrent()) throw createIpcError('PRECONDITION_FAILED', 'Host remote attachment transfer retired');
            assertCurrent?.();
          };
          try { guard(); await entry.transfer.removeRemote(key, guard); } catch {}
        },
      };
    },
  };
}

export function assertRemoteAttachmentWithinLimit(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes > MAX_MEDIA_BYTES) {
    throw new AttachmentIntegrityError('size', 'Attachment exceeds the 2 GB relay limit');
  }
}

export function authorizeRemoteAttachmentCaller(
  caller: DeviceLinkInvokeContext | null,
  captureRemoteControllerAccess?: (peerDeviceId: string) => (() => void) | null,
): () => void {
  if (!caller) return () => {};
  if (caller.sharedTask) {
    const shared = caller.sharedTask;
    const check = () => {
      if (!shared.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Shared task authorization changed');
    };
    check();
    return check;
  }
  if (isScopedPeer(caller.controllerDeviceId)) {
    throwIpcError('DEVICE_LINK_MEDIA_ACCESS_DENIED', 'Remote attachment is not allowed for this peer');
  }
  const checks: Array<() => void> = [];
  if (caller.assertInputDeliveryAccess) checks.push(caller.assertInputDeliveryAccess);
  if (captureRemoteControllerAccess) {
    const captured = captureRemoteControllerAccess(caller.controllerDeviceId);
    if (!captured) {
      if (!checks.length) throwIpcError('PERMISSION_DENIED', 'Remote control authorization is unavailable');
    } else {
      checks.push(captured);
    }
  }
  const check = () => { for (const fn of checks) fn(); };
  check();
  return check;
}

export function parseHostRemoteAttachmentRef(value: string, caller: DeviceLinkInvokeContext | null): RemoteAttachment | null {
  if (isPeerAttachmentRef(value)) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Direct peer attachments are not supported on this Host; retry to send via relay');
  }
  if (!isAttachmentOssRef(value)) return null;
  const parsed = parseAttachmentOssRef(value);
  if (!parsed) throwIpcError('UNSUPPORTED_CAPABILITY', 'Attachment reference is malformed');
  if (isAgentNetMediaReference(parsed.ossKey)) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Agent-Net encrypted media is not supported on this Host');
  }
  if (parsed.size !== undefined && parsed.size > MAX_MEDIA_BYTES) {
    throwIpcError('DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'Attachment exceeds the 2 GB relay limit');
  }
  if (caller?.sharedTask) {
    if (!isSharedTaskAttachment(value, caller.sharedTask.author.sharedTaskId)) {
      throwIpcError('DEVICE_LINK_MEDIA_ACCESS_DENIED', 'Attachment does not belong to this shared task');
    }
  } else if (caller && isScopedPeer(caller.controllerDeviceId)) {
    throwIpcError('DEVICE_LINK_MEDIA_ACCESS_DENIED', 'Remote attachment is not allowed for this peer');
  }
  return parsed;
}

export function createRemoteAttachmentDestinationGuard(
  destination: string,
  check: () => void,
  signal?: AbortSignal,
): DestinationGuard {
  return {
    root: path.dirname(destination),
    assertCurrent: check,
    assertDeliveryCurrent: check,
    ...(signal ? { signal } : {}),
  };
}

export function isPreservedHostAttachmentIpcError(error: unknown): boolean {
  return isIpcError(error) && PRESERVED_IPC_CODES.has(error.code);
}

export function createRemoteAttachmentTransferError(cause: unknown, reason: string): Error {
  if (isPreservedHostAttachmentIpcError(cause)) return cause as Error;
  const suffix = reason && reason !== 'unknown' ? ` (${reason})` : '';
  return createIpcError('DEVICE_LINK_MEDIA_TRANSFER_FAILED', `Attachment transfer failed${suffix}`);
}

export function throwRemoteAttachmentTransferError(cause: unknown, reason: string): never {
  throw createRemoteAttachmentTransferError(cause, reason);
}

export function resolveAttachmentTransfer(port: HostRemoteAttachmentPort | undefined): HostRemoteAttachmentBinding | null {
  if (port?.transferHolder) return port.transferHolder.capture();
  if (!port?.transfer) return null;
  const transfer = port.transfer;
  const controller = new AbortController();
  return {
    signal: controller.signal,
    isCurrent: () => true,
    downloadToFile: (key, destination, integrity, onProgress, signal, guard) =>
      transfer.downloadToFile(key, destination, integrity, onProgress, signal, guard),
    removeRemote: async (key, assertCurrent) => {
      try { assertCurrent?.(); await transfer.removeRemote(key, assertCurrent); } catch {}
    },
  };
}
