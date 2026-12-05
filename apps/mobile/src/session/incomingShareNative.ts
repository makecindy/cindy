import { requireOptionalNativeModule } from 'expo-modules-core';
import { Directory } from 'expo-file-system';
import type { SharePayload } from 'expo-sharing';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

const native = requireOptionalNativeModule<{
  readSnapshot(): string | null;
  readSnapshotAsync?(): Promise<string | null>;
  clearSnapshot(expected: string): boolean;
  clearSnapshotAsync?(expected: string): Promise<boolean>;
  discardSnapshot?(expected: string): boolean;
  completeDiscardSnapshotAsync?(expected: string): Promise<boolean>;
  rejectUnreadableSnapshot?(): void;
  getShareContainerUri?(): string | null;
}>('CindyIncomingShare');
const snapshots = new WeakMap<SharePayload[], string>();
const shareIds = new WeakMap<SharePayload[], string>();
const shareCreatedAt = new WeakMap<SharePayload[], number>();
const unfilteredLegacyPayloads = new WeakMap<SharePayload[], SharePayload[]>();
const confirmedEmptyReads = new WeakSet<SharePayload[]>();
const cancelledShares = new WeakSet<SharePayload[]>();

/** Filtered payloads are for display, not for identifying a legacy snapshot. */
export function getUnfilteredLegacyPayloads(payloads: SharePayload[]): SharePayload[] {
  return unfilteredLegacyPayloads.get(payloads) ?? payloads;
}

export function isConfirmedEmptyShareRead(payloads: SharePayload[]): boolean {
  return confirmedEmptyReads.has(payloads);
}

export function isCancelledSharedPayloads(payloads: SharePayload[]): boolean {
  return cancelledShares.has(payloads);
}

function confirmedEmptyRead(): SharePayload[] {
  const payloads: SharePayload[] = [];
  confirmedEmptyReads.add(payloads);
  return payloads;
}

export function getShareContainerUri(): string | null {
  try {
    const uri = native?.getShareContainerUri?.();
    return typeof uri === 'string' && uri.startsWith('file://') ? uri : null;
  } catch {
    return null;
  }
}

export function getSharedPayloadId(payloads: SharePayload[]): string | undefined {
  return shareIds.get(payloads);
}

export function getSharedPayloadCreatedAt(payloads: SharePayload[]): number | undefined {
  return shareCreatedAt.get(payloads);
}
let rejectedSnapshot: string | null = null;

function describeNativeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code : '';
    const name = 'name' in error && typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name : '';
    if (code || name) return [name, code].filter(Boolean).join(':');
  }
  return 'unknown';
}

function bestEffortClearRawSnapshot(snapshot: string): void {
  // Self-healing must never write or retire an account fence. Compare only
  // against the captured bytes, even when waiting for the native lock.
  try {
    native?.clearSnapshot(snapshot);
  } catch {
    void native?.clearSnapshotAsync?.(snapshot).catch(() => undefined);
  }
}

/** Account-boundary or user-cancel discard persists an exact tombstone before App Group I/O. */
export function discardSharedPayloads(expected: SharePayload[]): void {
  const snapshot = snapshots.get(expected);
  if (snapshot === undefined) {
    if (expected.length === 0) return;
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  rejectedSnapshot = snapshot;
  if (native?.discardSnapshot) {
    try {
      native.discardSnapshot(snapshot);
      rejectedSnapshot = null;
      return;
    } catch (error) {
      // Lock contention on the App Group still persisted the tombstone; finish clearing off the JS
      // thread only while this exact tombstone remains active so newer account fences stay intact.
      if (native.completeDiscardSnapshotAsync) {
        void Promise.resolve(native.completeDiscardSnapshotAsync(snapshot))
          .then((cleared) => { if (cleared && rejectedSnapshot === snapshot) rejectedSnapshot = null; })
          .catch(() => undefined);
      }
      throw error;
    }
  }
  try {
    clearSharedPayloads(expected);
    rejectedSnapshot = null;
  } catch (error) {
    if (native?.clearSnapshotAsync) {
      void Promise.resolve(native.clearSnapshotAsync(snapshot))
        .then((cleared) => { if (cleared && rejectedSnapshot === snapshot) rejectedSnapshot = null; })
        .catch(() => undefined);
    }
    throw error;
  }
}

/** Account changed while the App Group was unreadable: fence its next snapshot. */
export function rejectUnreadableSharedPayloads(): void {
  native?.rejectUnreadableSnapshot?.();
}

/** Only discard a managed copy when a successful directory listing proves it is gone.
 * File.exists alone also returns false for inaccessible files (e.g. device protection).
 */
function isMissingShareCopy(uri: string): boolean {
  const match = /^(file:\/\/.*)\/(cindy-share-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/([^/]+)$/i.exec(uri);
  if (!match) return false;
  try {
    const root = new Directory(match[1]!);
    const directory = root.list().find((entry) => entry.name === match[2]);
    if (!directory) return true;
    if (!(directory instanceof Directory)) return false;
    const entries = directory.list();
    const decodedUri = decodeURIComponent(uri);
    return !entries.some((entry) => decodeURIComponent(entry.uri) === decodedUri);
  } catch {
    // An unreadable container is not proof of deletion; preserve the share.
    return false;
  }
}

export function getSharedPayloads(): SharePayload[] {
  return parseSnapshot(native?.readSnapshot());
}

/** Routine receipt waits off the JS thread; old installed binaries keep working. */
export async function getSharedPayloadsAsync(): Promise<SharePayload[]> {
  const owner = getMobileAuthOwner();
  const snapshot = native?.readSnapshotAsync ? await native.readSnapshotAsync() : native?.readSnapshot();
  // Parsing may itself clean up a corrupt or empty snapshot.
  return isMobileAuthOwnerCurrent(owner) ? parseSnapshot(snapshot) : [];
}

function parseSnapshot(snapshot: string | null | undefined): SharePayload[] {
  if (!snapshot) { rejectedSnapshot = null; return confirmedEmptyRead(); }
  if (snapshot === rejectedSnapshot) {
    // Fence before filtering deleted files: surviving text is still old content.
    try {
      if (native?.clearSnapshot(snapshot)) {
        rejectedSnapshot = null;
        return confirmedEmptyRead();
      }
    } catch { /* Retry on refresh. */ }
    return [];
  }
  rejectedSnapshot = null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(snapshot);
  } catch {
    mobileDebugLog('warn', 'files', 'Discarding corrupt incoming share snapshot (invalid JSON)');
    bestEffortClearRawSnapshot(snapshot);
    return [];
  }
  const legacy = Array.isArray(decoded);
  const envelope = !legacy && decoded && typeof decoded === 'object'
    ? decoded as { version?: unknown; id?: unknown; createdAt?: unknown; cancelled?: unknown; payloads?: unknown }
    : null;
  if (!legacy && (!envelope || envelope.version !== 1 || typeof envelope.id !== 'string' || !Array.isArray(envelope.payloads))) {
    mobileDebugLog('warn', 'files', 'Discarding corrupt incoming share snapshot (invalid schema)');
    bestEffortClearRawSnapshot(snapshot);
    return [];
  }
  const rawItems = (legacy ? decoded : envelope!.payloads) as Array<{ value?: unknown; type?: unknown; mimeType?: unknown }>;
  const raw: SharePayload[] = rawItems
    .filter((item): item is { value: string; type: SharePayload['shareType']; mimeType?: string } => (
      !!item && typeof item.value === 'string' && typeof item.type === 'string'
    ))
    .map((item) => ({
      value: item.value,
      shareType: item.type,
      mimeType: typeof item.mimeType === 'string' ? item.mimeType : undefined,
    }));
  const createdAt = envelope && typeof envelope.createdAt === 'number' && Number.isFinite(envelope.createdAt)
    ? envelope.createdAt
    : undefined;
  const cancelled = !legacy && envelope?.cancelled === true;
  const payloads = cancelled
    ? raw
    : raw.filter((payload) => payload.shareType === 'text' || payload.shareType === 'url' || !isMissingShareCopy(payload.value));
  snapshots.set(payloads, snapshot);
  if (legacy && raw.length !== payloads.length) unfilteredLegacyPayloads.set(payloads, raw);
  if (!legacy && envelope) {
    shareIds.set(payloads, envelope.id as string);
    if (createdAt !== undefined) shareCreatedAt.set(payloads, createdAt);
    if (cancelled) cancelledShares.add(payloads);
  }
  if (cancelled) return payloads;
  if (payloads.length === 0) {
    if (rawItems.length === 0) confirmedEmptyReads.add(payloads);
    else {
      // A filtered snapshot is not an empty slot until native acknowledges it.
      try {
        clearSharedPayloads(payloads);
        confirmedEmptyReads.add(payloads);
      } catch { /* Diagnosed by the adapter below. */ }
    }
  }
  return payloads;
}

function isCancelledSnapshotFor(snapshot: string | null | undefined, expectedId: string | undefined): boolean {
  if (!snapshot || !expectedId) return false;
  try {
    const decoded = JSON.parse(snapshot) as { version?: unknown; id?: unknown; cancelled?: unknown } | null;
    return !!decoded && typeof decoded === 'object'
      && decoded.version === 1
      && decoded.cancelled === true
      && decoded.id === expectedId;
  } catch {
    return false;
  }
}

export function clearSharedPayloads(expected: SharePayload[]): void {
  const snapshot = snapshots.get(expected);
  if (snapshot === undefined) {
    if (expected.length === 0) return;
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  try {
    if (native?.clearSnapshot(snapshot)) return;
    // False normally means a newer share replaced this one. Check whether the
    // extension marked this exact batch cancelled before allowing handoff.
    const current = native?.readSnapshot();
    if (current !== snapshot) {
      if (isCancelledSnapshotFor(current, shareIds.get(expected))) {
        bestEffortClearRawSnapshot(current!);
        throw new Error('INCOMING_SHARE_CANCELLED');
      }
      return;
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'INCOMING_SHARE_CANCELLED') throw error;
    // A throw can land after the slot already moved on (or was cleared); the only
    // way to tell "still captured" from "released" is to read the raw slot again.
    let current: string | null | undefined;
    let released = false;
    try {
      if (native) {
        current = native.readSnapshot();
        released = current !== snapshot;
      }
    } catch { /* The slot cannot be proven released: report the failure. */ }
    if (released) {
      // The extension may have marked this exact batch cancelled while the clear
      // failed; a cancelled readback is not a release and must not reach upload.
      if (isCancelledSnapshotFor(current, shareIds.get(expected))) {
        bestEffortClearRawSnapshot(current!);
        throw new Error('INCOMING_SHARE_CANCELLED');
      }
      return;
    }
    mobileDebugLog('warn', 'files', `Incoming share acknowledgement failed (${describeNativeError(error)})`);
  }
  // Never hand off an unacknowledged batch or mutate individual copies: a partial
  // filesystem fallback could hide unclaimed files after a failed rollback.
  throw new Error('INCOMING_SHARE_ACK_FAILED');
}

/** Async acknowledgement waits on the cross-process lock off the JS thread, avoiding transient EWOULDBLOCK. */
export async function clearSharedPayloadsAsync(expected: SharePayload[]): Promise<void> {
  const snapshot = snapshots.get(expected);
  if (snapshot === undefined) {
    if (expected.length === 0) return;
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  if (native?.clearSnapshotAsync) {
    try {
      if (await native.clearSnapshotAsync(snapshot)) return;
      const current = native.readSnapshotAsync ? await native.readSnapshotAsync() : native.readSnapshot();
      if (current !== snapshot) {
        if (isCancelledSnapshotFor(current, shareIds.get(expected))) {
          bestEffortClearRawSnapshot(current!);
          throw new Error('INCOMING_SHARE_CANCELLED');
        }
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'INCOMING_SHARE_CANCELLED') throw error;
      mobileDebugLog('warn', 'files', `Incoming share async acknowledgement failed (${describeNativeError(error)})`);
    }
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  clearSharedPayloads(expected);
}
