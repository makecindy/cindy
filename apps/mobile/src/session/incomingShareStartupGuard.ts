import { requireOptionalNativeModule } from 'expo-modules-core';
import type { SharePayload } from 'expo-sharing';
import type { MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import {
  clearStartupIncomingShareRejection,
  deleteIncomingSharedFiles,
  recordStartupIncomingShareRejection,
  watchIncomingShareAccountBoundary,
} from './incomingShare';

type StartupIncomingShareNativeModule = {
  readSnapshot?(): string | null;
  clearSnapshot?(expected: string): boolean;
  clearSnapshotAsync?(expected: string): Promise<boolean>;
  discardSnapshot?(expected: string): boolean;
  completeDiscardSnapshotAsync?(expected: string): Promise<boolean>;
  rejectUnreadableSnapshot?(): void;
  cancelPendingImports?(): void;
  consumeOpenFileFailure?(): boolean;
};

function parseStartupSnapshotMetadata(snapshot: string): { key: string | null; fileUris: string[] } {
  try {
    const decoded = JSON.parse(snapshot) as unknown;
    const legacy = Array.isArray(decoded);
    const envelope = !legacy && decoded && typeof decoded === 'object'
      ? decoded as { version?: unknown; id?: unknown; payloads?: unknown }
      : null;
    if (!legacy && (!envelope || envelope.version !== 1 || typeof envelope.id !== 'string' || !Array.isArray(envelope.payloads))) {
      return { key: null, fileUris: [] };
    }
    const rawItems = (legacy ? decoded : envelope!.payloads) as Array<{ value?: unknown; type?: unknown; mimeType?: unknown }>;
    const payloads: SharePayload[] = rawItems
      .filter((item): item is { value: string; type: SharePayload['shareType']; mimeType?: string } => (
        !!item && typeof item === 'object' && typeof item.value === 'string' && typeof item.type === 'string'
      ))
      .map((item) => ({
        value: item.value,
        shareType: item.type,
        mimeType: typeof item.mimeType === 'string' ? item.mimeType : undefined,
      }));
    const fileUris = payloads
      .filter((item) => item.shareType !== 'text' && item.shareType !== 'url')
      .map((item) => item.value);
    const key = !legacy && envelope ? (envelope.id as string) : JSON.stringify(payloads);
    return { key, fileUris };
  } catch {
    return { key: null, fileUris: [] };
  }
}

export function invalidateNativeIncomingShareOnAccountBoundary(): void {
  const mod = requireOptionalNativeModule<StartupIncomingShareNativeModule>('CindyIncomingShare');
  if (!mod) return;
  if (typeof mod.cancelPendingImports === 'function') {
    try { mod.cancelPendingImports(); } catch { }
  } else if (typeof mod.consumeOpenFileFailure === 'function') {
    try { mod.consumeOpenFileFailure(); } catch { }
  }
  let snapshot: string | null | undefined;
  try {
    snapshot = typeof mod.readSnapshot === 'function' ? mod.readSnapshot() : null;
  } catch {
    recordStartupIncomingShareRejection(null);
    if (typeof mod.rejectUnreadableSnapshot === 'function') {
      try { mod.rejectUnreadableSnapshot(); } catch { }
    }
    return;
  }
  if (!snapshot) {
    clearStartupIncomingShareRejection();
    return;
  }
  const { key, fileUris } = parseStartupSnapshotMetadata(snapshot);
  if (typeof mod.discardSnapshot === 'function') {
    try {
      mod.discardSnapshot(snapshot);
      clearStartupIncomingShareRejection();
      if (fileUris.length > 0) void deleteIncomingSharedFiles(fileUris).catch(() => undefined);
      return;
    } catch {
      const token = recordStartupIncomingShareRejection(key);
      if (typeof mod.completeDiscardSnapshotAsync === 'function') {
        void Promise.resolve(mod.completeDiscardSnapshotAsync(snapshot))
          .then(() => {
            clearStartupIncomingShareRejection(token);
            if (fileUris.length > 0) void deleteIncomingSharedFiles(fileUris).catch(() => undefined);
          })
          .catch(() => undefined);
      }
      return;
    }
  }
  if (typeof mod.clearSnapshot === 'function') {
    try {
      if (mod.clearSnapshot(snapshot)) {
        clearStartupIncomingShareRejection();
        if (fileUris.length > 0) void deleteIncomingSharedFiles(fileUris).catch(() => undefined);
        return;
      }
    } catch { }
    const token = recordStartupIncomingShareRejection(key);
    if (typeof mod.clearSnapshotAsync === 'function') {
      void Promise.resolve(mod.clearSnapshotAsync(snapshot))
        .then(() => {
          clearStartupIncomingShareRejection(token);
          if (fileUris.length > 0) void deleteIncomingSharedFiles(fileUris).catch(() => undefined);
        })
        .catch(() => undefined);
    }
    return;
  }
  recordStartupIncomingShareRejection(key);
}

let stopStartupGuard: (() => void) | null = null;

export function createIncomingShareStartupAccountGuard(
  previous?: MobileAuthOwnerGeneration,
): () => void {
  return watchIncomingShareAccountBoundary(
    invalidateNativeIncomingShareOnAccountBoundary,
    previous,
  );
}

export function installIncomingShareStartupAccountGuard(): () => void {
  stopStartupGuard ??= createIncomingShareStartupAccountGuard();
  return () => {
    stopStartupGuard?.();
    stopStartupGuard = null;
  };
}
