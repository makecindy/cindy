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
// The slot stores exactly one snapshot. Captures are numbered in read order;
// once a capture's bytes are durably released, every earlier capture must be
// gone too: the slot either replaced it or was already empty by then. Tracking
// that fact keeps an older batch claimable after a newer share was consumed
// from the (now empty) slot, without treating an unexplained empty read as a
// release. A capture is never released by a *later* capture merely being read.
const captureSeqs = new WeakMap<SharePayload[], number>();
let nextCaptureSeq = 0;
let lastReleasedSeq = 0;
// A cancel whose native tombstone persisted but whose slot cleanup hit the
// writer's lock still reports failure to the page. The next successful slot
// read clears through that tombstone, after which the exact capture is durably
// gone: remember it so that read can release it for claiming instead of every
// later acknowledgement failing with ACK_FAILED.
let fencedCapture: { snapshot: string; payloads: SharePayload[] } | null = null;

function markReleased(expected: SharePayload[]): void {
  const seq = captureSeqs.get(expected);
  if (seq !== undefined) lastReleasedSeq = Math.max(lastReleasedSeq, seq);
  if (fencedCapture?.payloads === expected) fencedCapture = null;
}

/** A completed read that no longer returns the fenced bytes proves *nothing*:
 * the tombstone already hides them in this process even when its flush and the
 * slot cleanup both failed, so a restart could still replay the same share.
 * Only an explicit durable confirmation settles the capture.
 */
function retryFencedRelease(): void {
  const fenced = fencedCapture;
  if (!fenced) return;
  if (native?.discardSnapshot) {
    try {
      // A persisted tombstone permanently hides the exact bytes, even if its
      // slot cleanup still fails under the writer's lock: the cancel is settled
      // as soon as the rejection itself is durable.
      native.discardSnapshot(fenced.snapshot);
      markReleased(fenced.payloads);
    } catch { /* Retry on the next read or acknowledgement. */ }
    return;
  }
  // Older binaries have no tombstone: only a clear that reports the exact bytes
  // removed, or a non-empty newer slot, proves they are gone.
  if (clearProvesRelease(fenced.snapshot)) markReleased(fenced.payloads);
}

/** An empty read is never proof: Android can drop the key from memory even when
 * its commit failed. A true clear, or a different present snapshot, is.
 */
function clearProvesRelease(snapshot: string): boolean {
  try {
    if (native?.clearSnapshot(snapshot)) return true;
    const current = native?.readSnapshot();
    return current != null && current !== snapshot;
  } catch {
    return false;
  }
}

function isProvenReleased(expected: SharePayload[]): boolean {
  const seq = captureSeqs.get(expected);
  return seq !== undefined && seq <= lastReleasedSeq;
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
let rejectedSnapshot: string | null = null;

/** Account-boundary discard persists an exact tombstone before App Group I/O. */
export function discardSharedPayloads(expected: SharePayload[]): void {
  const snapshot = snapshots.get(expected);
  if (snapshot === undefined) {
    // An empty slot has nothing to fence; captured-but-unknown bytes cannot be
    // proven cleared, so callers must treat them as still pending.
    if (expected.length === 0) return;
    throw new Error('INCOMING_SHARE_ACK_FAILED');
  }
  if (isProvenReleased(expected)) return;
  rejectedSnapshot = snapshot;
  try {
    if (native?.discardSnapshot) {
      try {
        native.discardSnapshot(snapshot);
        markReleased(expected);
      } catch (error) {
        // The tombstone flush can fail on the writer's lock while the slot is
        // still clearable; any durable confirmation releases the exact bytes.
        if (!clearProvesRelease(snapshot)) throw error;
        markReleased(expected);
      }
    } else {
      // Older binaries only expose the slot itself, which can still be locked.
      clearSharedPayloads(expected);
    }
    rejectedSnapshot = null;
    return;
  } catch (error) {
    // The tombstone may become durable, or the slot clearable, on a later read:
    // keep this exact capture eligible for release instead of failing forever.
    fencedCapture = { snapshot, payloads: expected };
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
  return parseSnapshot(native?.readSnapshotAsync ? await native.readSnapshotAsync() : native?.readSnapshot());
}

function parseSnapshot(snapshot: string | null | undefined): SharePayload[] {
  retryFencedRelease();
  if (!snapshot) { rejectedSnapshot = null; return []; }
  if (snapshot === rejectedSnapshot) {
    // Fence before filtering deleted files: surviving text is still old content.
    try {
      if (native?.clearSnapshot(snapshot)) {
        rejectedSnapshot = null;
        // This clear is the durable proof the interrupted cancel could not get.
        if (fencedCapture?.snapshot === snapshot) markReleased(fencedCapture.payloads);
      }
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
  captureSeqs.set(payloads, ++nextCaptureSeq);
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
  // A newer capture already proved this one absent from the single-slot store.
  if (isProvenReleased(expected)) return;
  // An interrupted cancel may still become provable without a blind clear.
  if (fencedCapture?.payloads === expected) retryFencedRelease();
  if (isProvenReleased(expected)) return;
  try {
    if (native?.clearSnapshot(snapshot)) { markReleased(expected); return; }
    // False normally means a newer share replaced this one. Never clear it.
    // A missing read-back is not proof of release: Android drops the key from
    // memory even when its commit fails, so the bytes can still be on disk.
    // Only a different, present snapshot proves these exact bytes are gone.
    const current = native?.readSnapshot();
    if (current != null && current !== snapshot) { markReleased(expected); return; }
  } catch {
    mobileDebugLog('warn', 'files', 'Incoming share acknowledgement failed');
  }
  // Never hand off an unacknowledged batch or mutate individual copies: a partial
  // filesystem fallback could hide unclaimed files after a failed rollback.
  throw new Error('INCOMING_SHARE_ACK_FAILED');
}
