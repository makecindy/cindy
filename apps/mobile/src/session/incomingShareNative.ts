import { requireOptionalNativeModule } from 'expo-modules-core';
import { Directory } from 'expo-file-system';
import type { SharePayload } from 'expo-sharing';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

const native = requireOptionalNativeModule<{
  readSnapshot(): string | null;
  readSnapshotAsync?(): Promise<string | null>;
  clearSnapshot(expected: string): boolean;
  discardSnapshot?(expected: string): boolean;
  rejectUnreadableSnapshot?(): void;
  getShareContainerUri?(): string | null;
}>('CindyIncomingShare');
const snapshots = new WeakMap<SharePayload[], string>();
const shareIds = new WeakMap<SharePayload[], string>();
// Older binaries only expose the slot, so a failed cancel keeps these exact
// bytes fenced in JS: the next read hides them and retries the clear. Binaries
// with a native tombstone persist that fence themselves.
let rejectedSnapshot: string | null = null;

/** Native messages can carry paths or payloads, so diagnostics only keep the kind and code. */
type NativeFailure = { stage: 'clear' | 'read'; name: string; code?: string };

function describeNativeFailure(stage: NativeFailure['stage'], error: unknown): NativeFailure {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' || typeof code === 'number'
    ? { stage, name, code: String(code) }
    : { stage, name };
}

function releaseFence(snapshot: string): void {
  if (rejectedSnapshot === snapshot) rejectedSnapshot = null;
}

/** "Released" is the slot no longer returning these exact bytes. A clear that
 * reports success proves it; so does any later read with different or no bytes,
 * because the single slot can never expose this capture again. A read that still
 * returns them means the share is present and must stay unacknowledged.
 */
function slotReleased(snapshot: string): { released: boolean; failures: NativeFailure[] } {
  if (!native) return { released: true, failures: [] };
  const failures: NativeFailure[] = [];
  try {
    if (native.clearSnapshot(snapshot)) return { released: true, failures };
  } catch (error) {
    // Locked or a failed synchronous write: the read below decides.
    failures.push(describeNativeFailure('clear', error));
  }
  try {
    return { released: native.readSnapshot() !== snapshot, failures };
  } catch (error) {
    failures.push(describeNativeFailure('read', error));
    return { released: false, failures };
  }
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

/** Account-boundary discard persists an exact tombstone before App Group I/O. */
export function discardSharedPayloads(expected: SharePayload[]): void {
  const snapshot = snapshots.get(expected);
  if (snapshot === undefined) {
    // An empty slot has nothing to fence; captured-but-unknown bytes cannot be
    // proven cleared, so callers must treat them as still pending.
    if (expected.length === 0) return;
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  if (native?.discardSnapshot) {
    try {
      native.discardSnapshot(snapshot);
      return;
    } catch (error) {
      // The tombstone can land while the slot write fails under the writer's
      // lock, and the slot may already be gone; either way the cancel took
      // effect. Otherwise keep the share fenced so it cannot replay, and let
      // the retry below report the failure.
      rejectedSnapshot = snapshot;
      if (slotReleased(snapshot).released) { releaseFence(snapshot); return; }
      throw error;
    }
  }
  // Older binaries only expose the slot: fence here first, then clear. A failed
  // clear keeps the fence so the next read retries instead of replaying it.
  rejectedSnapshot = snapshot;
  clearSharedPayloads(expected);
  releaseFence(snapshot);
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
  return parseSnapshot(native?.readSnapshotAsync ? await native.readSnapshotAsync() : native?.readSnapshot());
}

function parseSnapshot(snapshot: string | null | undefined): SharePayload[] {
  if (!snapshot) { rejectedSnapshot = null; return []; }
  if (snapshot === rejectedSnapshot) {
    // Fence before filtering deleted files: surviving text is still old content.
    try {
      if (native?.clearSnapshot(snapshot)) releaseFence(snapshot);
    } catch { /* Retry on refresh. */ }
    return [];
  }
  rejectedSnapshot = null;
  const decoded = JSON.parse(snapshot);
  const legacy = Array.isArray(decoded);
  if (!legacy && (decoded?.version !== 1 || typeof decoded.id !== 'string' || !Array.isArray(decoded.payloads))) {
    throw new Error('INCOMING_SHARE_INVALID_SNAPSHOT');
  }
  const raw: SharePayload[] = (legacy ? decoded : decoded.payloads).map((item: { value: string; type: SharePayload['shareType']; mimeType?: string }) => ({
    value: item.value, shareType: item.type, mimeType: item.mimeType,
  }));
  const payloads = raw.filter((payload) => payload.shareType === 'text' || payload.shareType === 'url' || !isMissingShareCopy(payload.value));
  snapshots.set(payloads, snapshot);
  if (!legacy) shareIds.set(payloads, decoded.id);
  if (raw.length > 0 && payloads.length === 0) {
    // Do not navigate to an empty draft, even when native acknowledgement fails.
    // The next foreground/start checks again without retaining a JS-only tombstone.
    try { clearSharedPayloads(payloads); } catch { /* Diagnosed by the adapter below. */ }
  }
  return payloads;
}

export function clearSharedPayloads(expected: SharePayload[]): void {
  const snapshot = snapshots.get(expected);
  if (snapshot === undefined) {
    if (expected.length === 0) return;
    // Never report a share as acknowledged unless its captured bytes are gone.
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  const release = slotReleased(snapshot);
  if (release.released) { releaseFence(snapshot); return; }
  mobileDebugLog('warn', 'files', 'Incoming share acknowledgement failed', { failures: release.failures });
  // Never hand off an unacknowledged batch or mutate individual copies: a partial
  // filesystem fallback could hide unclaimed files after a failed rollback.
  throw new Error('INCOMING_SHARE_ACK_FAILED');
}
