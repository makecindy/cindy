import path from 'node:path';
import { createIpcError } from '../../shared/ipc-errors.js';

export type MaintenanceDirectoryPickerPurpose = 'workspace-migration' | 'database-backup';

const PICKER_PURPOSES: ReadonlySet<unknown> = new Set<MaintenanceDirectoryPickerPurpose>([
  'workspace-migration',
  'database-backup',
]);
export type MaintenanceWindowRole = 'main' | 'secondary';

export interface MaintenanceDirectoryPickerRequest {
  readonly method: 'maintenance.chooseDirectory';
  readonly nonce: string;
  readonly purpose: MaintenanceDirectoryPickerPurpose;
  readonly documentId: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly botId?: string;
}

export interface MaintenanceDirectoryPickerReply {
  readonly nonce: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly documentId: string;
  readonly windowId: string;
  readonly windowRole: MaintenanceWindowRole;
  readonly cancelled: boolean;
  readonly directory: string | null;
}

export interface MaintenancePickerOwnerStamp {
  readonly ownerId: string;
  readonly ownerGeneration: number;
}

export interface RegisteredMaintenanceWindow {
  readonly windowId: string;
  readonly windowRole: MaintenanceWindowRole;
  readonly purpose?: MaintenanceDirectoryPickerPurpose;
  isCurrent(): boolean;
  pickDirectory(
    purpose: MaintenanceDirectoryPickerPurpose,
    signal: AbortSignal,
  ): Promise<string | null>;
}

const UUID_PATTERN = /^[0-9a-f-]{36}$/i;
const SAFE_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,200}$/;

export function isMaintenanceDirectoryPickerRequest(
  value: unknown,
): value is MaintenanceDirectoryPickerRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.method !== 'maintenance.chooseDirectory' ||
    typeof candidate.nonce !== 'string' ||
    !UUID_PATTERN.test(candidate.nonce) ||
    !PICKER_PURPOSES.has(candidate.purpose) ||
    typeof candidate.documentId !== 'string' ||
    !candidate.documentId.trim() ||
    candidate.documentId.length > 200 ||
    typeof candidate.ownerId !== 'string' ||
    !candidate.ownerId.trim() ||
    candidate.ownerId.length > 200 ||
    typeof candidate.ownerGeneration !== 'number' ||
    !Number.isSafeInteger(candidate.ownerGeneration) ||
    candidate.ownerGeneration < 0
  ) {
    return false;
  }
  if (candidate.botId !== undefined) {
    if (
      candidate.purpose !== 'workspace-migration' ||
      typeof candidate.botId !== 'string' ||
      !SAFE_ID_PATTERN.test(candidate.botId)
    ) {
      return false;
    }
  }
  return true;
}

export function isMaintenanceDirectoryPickerReply(
  value: unknown,
): value is MaintenanceDirectoryPickerReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.nonce !== 'string' ||
    !UUID_PATTERN.test(candidate.nonce) ||
    typeof candidate.ownerId !== 'string' ||
    !candidate.ownerId.trim() ||
    typeof candidate.ownerGeneration !== 'number' ||
    !Number.isSafeInteger(candidate.ownerGeneration) ||
    candidate.ownerGeneration < 0 ||
    typeof candidate.documentId !== 'string' ||
    !candidate.documentId.trim() ||
    typeof candidate.windowId !== 'string' ||
    !candidate.windowId.trim() ||
    candidate.windowId.length > 200 ||
    (candidate.windowRole !== 'main' && candidate.windowRole !== 'secondary') ||
    typeof candidate.cancelled !== 'boolean'
  ) {
    return false;
  }
  if (candidate.cancelled) {
    return candidate.directory === null;
  }
  return (
    typeof candidate.directory === 'string' &&
    candidate.directory.length > 0 &&
    candidate.directory.length <= 4096 &&
    !candidate.directory.includes('\0') &&
    path.isAbsolute(candidate.directory)
  );
}

export function createMaintenanceWindowPickerRegistry(options: {
  readOwner: () => MaintenancePickerOwnerStamp | null;
  isBoundaryPending?: () => boolean;
}) {
  type Entry = {
    readonly binding: RegisteredMaintenanceWindow;
    readonly signal: AbortSignal;
    readonly owner: MaintenancePickerOwnerStamp;
  };
  const entries = new Map<string, Entry>();
  const inFlight = new Set<string>();

  function assertOwner(expected: MaintenancePickerOwnerStamp): void {
    if (options.isBoundaryPending?.()) {
      throw createIpcError('OWNER_CHANGED', 'Maintenance picker owner boundary pending');
    }
    const current = options.readOwner();
    if (
      !current ||
      current.ownerId !== expected.ownerId ||
      current.ownerGeneration !== expected.ownerGeneration
    ) {
      throw createIpcError('OWNER_CHANGED', 'Maintenance picker owner changed');
    }
  }

  return {
    registerWindow(
      documentId: string,
      signal: AbortSignal,
      binding: RegisteredMaintenanceWindow,
    ): () => void {
      signal.throwIfAborted();
      const owner = options.readOwner();
      if (!owner || !owner.ownerId || !binding.windowId.trim() || !binding.isCurrent()) {
        throw createIpcError('PERMISSION_DENIED', 'Original maintenance window unavailable');
      }
      const entry: Entry = {
        binding,
        signal,
        owner: { ownerId: owner.ownerId, ownerGeneration: owner.ownerGeneration },
      };
      entries.set(documentId, entry);
      const release = () => {
        if (entries.get(documentId) === entry) entries.delete(documentId);
      };
      signal.addEventListener('abort', release, { once: true });
      return () => {
        signal.removeEventListener('abort', release);
        release();
      };
    },
    async handlePlatformRequest(
      rawRequest: unknown,
      platformOwner: MaintenancePickerOwnerStamp,
      signal: AbortSignal,
    ): Promise<MaintenanceDirectoryPickerReply> {
      signal.throwIfAborted();
      if (!isMaintenanceDirectoryPickerRequest(rawRequest)) {
        throw createIpcError('INVALID_PARAMS', 'Invalid maintenance directory picker request');
      }
      if (
        rawRequest.ownerId !== platformOwner.ownerId ||
        rawRequest.ownerGeneration !== platformOwner.ownerGeneration
      ) {
        throw createIpcError('PERMISSION_DENIED', 'Maintenance picker owner mismatch');
      }
      assertOwner(platformOwner);
      const entry = entries.get(rawRequest.documentId);
      if (!entry) {
        throw createIpcError('PERMISSION_DENIED', 'Original maintenance window unavailable');
      }
      if ((entry.binding.purpose ?? 'workspace-migration') !== rawRequest.purpose) {
        throw createIpcError('PERMISSION_DENIED', 'Maintenance picker purpose does not match the original window request');
      }
      const assertWindowCurrent = () => {
        signal.throwIfAborted();
        entry.signal.throwIfAborted();
        assertOwner(platformOwner);
        if (
          entries.get(rawRequest.documentId) !== entry ||
          entry.owner.ownerId !== platformOwner.ownerId ||
          entry.owner.ownerGeneration !== platformOwner.ownerGeneration ||
          !entry.binding.isCurrent()
        ) {
          throw createIpcError('PERMISSION_DENIED', 'Original maintenance window retired');
        }
      };
      assertWindowCurrent();
      if (inFlight.has(rawRequest.documentId)) {
        throw createIpcError('PRECONDITION_FAILED', 'Maintenance directory picker already open');
      }
      inFlight.add(rawRequest.documentId);
      const combined = AbortSignal.any([signal, entry.signal]);
      try {
        const picked = await entry.binding.pickDirectory(rawRequest.purpose, combined);
        assertWindowCurrent();
        if (picked === null) {
          return {
            nonce: rawRequest.nonce,
            ownerId: platformOwner.ownerId,
            ownerGeneration: platformOwner.ownerGeneration,
            documentId: rawRequest.documentId,
            windowId: entry.binding.windowId,
            windowRole: entry.binding.windowRole,
            cancelled: true,
            directory: null,
          };
        }
        if (
          typeof picked !== 'string' ||
          !picked ||
          picked.length > 4096 ||
          picked.includes('\0') ||
          !path.isAbsolute(picked)
        ) {
          throw createIpcError('INVALID_PARAMS', 'Invalid selected maintenance directory');
        }
        return {
          nonce: rawRequest.nonce,
          ownerId: platformOwner.ownerId,
          ownerGeneration: platformOwner.ownerGeneration,
          documentId: rawRequest.documentId,
          windowId: entry.binding.windowId,
          windowRole: entry.binding.windowRole,
          cancelled: false,
          directory: picked,
        };
      } finally {
        inFlight.delete(rawRequest.documentId);
      }
    },
    clear() {
      entries.clear();
      inFlight.clear();
    },
  };
}
