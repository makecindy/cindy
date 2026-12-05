/**
 * 系统分享（iOS Share Extension / Android 分享面板）→ 任务/伙伴的内容信箱。
 *
 * 原生分享入口把收到的文件复制进应用私有的共享目录，并在主 App 激活后提供本地
 * payload。根导航把 payload 放进这个进程内信箱；用户选择的目标编辑器领取后复用现有
 * MobileLocalAttachmentUpload 管线。原生 payload 在领取成功前不清，避免登录/导航
 * 期间丢文件。
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { ResolvedSharePayload, SharePayload } from 'expo-sharing';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';

import {
  categorizeMobileAttachment,
  extractRemoteFileExt,
  type MobileAttachmentCategory,
} from '@/session/attachments';
import type { MobileLocalAttachmentUploadCandidate } from '@/session/mobileLocalAttachmentUpload';
import type { NewSessionDeviceOption } from '@/session/newSession';
import { resolvePastedImageAsset } from '@/session/pastedImageAttachment';

export interface IncomingShareBatch {
  id: string;
  stageToken?: object;
  payloads: readonly ResolvedSharePayload[];
  acknowledge: () => void;
  discard?: () => void;
  hasNativeId?: boolean;
  expiresAt?: number;
  owner: MobileAuthOwnerGeneration;
  destination?: string;
  newSessionDevice?: NewSessionDeviceOption;
}

export interface StageIncomingShareBatchOptions {
  discard?: () => void;
  hasNativeId?: boolean;
  expiresAt?: number;
}

export interface IncomingShareUploadSelection {
  candidates: MobileLocalAttachmentUploadCandidate[];
  rejectedUris: string[];
}

const LEDGER_STORAGE_KEY = 'cindy.incomingShare.ledger.v1';
const LEDGER_MAX_ENTRIES = 50;
const LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const INCOMING_SHARE_SNAPSHOT_TTL_MS = 30 * 60 * 1000;

let currentBatch: IncomingShareBatch | null = null;
let unassignedBatchesSnapshot: readonly IncomingShareBatch[] = [];
const pendingBatches: IncomingShareBatch[] = [];
const listeners = new Set<() => void>();
let unsubscribeOwner: (() => void) | undefined;
let rejectedNativeSnapshots = new WeakMap<IncomingShareNative, string | null>();
// Retain completion IDs only for reads that can still return an older snapshot.
// A later share with the same legacy content-derived ID remains eligible.
const pendingNativeReads = new Set<Set<string>>();
// Durable JS fallback ledger so cancelled/abandoned/expired shares never loop across
// restarts even on older native binaries or when a non-blocking clear hits lock contention.
const dismissedNativeIds = new Map<string, number>();
const dismissedLegacyIds = new Map<string, number>();
const legacyFirstSeenAt = new Map<string, number>();
let ledgerHydrated = false;
let ledgerHydrating: Promise<void> | null = null;
let ledgerPersistChain: Promise<void> = Promise.resolve();

// Legacy IDs are content-derived. Store a digest in the ledger instead of share contents.
function ledgerKey(id: string): string {
  return id.startsWith('[') ? bytesToHex(sha256(id)) : id;
}

function pruneLedgerMap(map: Map<string, number>, now: number): void {
  for (const [key, timestamp] of map) {
    if (!Number.isFinite(timestamp) || now - timestamp > LEDGER_RETENTION_MS) map.delete(key);
  }
  while (map.size > LEDGER_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function persistIncomingShareLedger(): void {
  const now = Date.now();
  pruneLedgerMap(dismissedNativeIds, now);
  pruneLedgerMap(dismissedLegacyIds, now);
  pruneLedgerMap(legacyFirstSeenAt, now);
  const serialized = JSON.stringify({
    v: 1,
    dismissedNative: [...dismissedNativeIds.entries()],
    dismissedLegacy: [...dismissedLegacyIds.entries()],
    legacyFirstSeen: [...legacyFirstSeenAt.entries()],
  });
  ledgerPersistChain = ledgerPersistChain
    .then(() => import('@react-native-async-storage/async-storage'))
    .then(({ default: AsyncStorage }) => AsyncStorage?.setItem?.(LEDGER_STORAGE_KEY, serialized))
    .catch(() => undefined);
}

/** Load durable dismissal & legacy-TTL records once before reading native shares. */
export async function hydrateIncomingShareLedger(): Promise<void> {
  if (ledgerHydrated) return;
  if (ledgerHydrating) return ledgerHydrating;
  ledgerHydrating = (async () => {
    try {
      const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
      const raw = await AsyncStorage?.getItem?.(LEDGER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          dismissedNative?: unknown;
          dismissedLegacy?: unknown;
          legacyFirstSeen?: unknown;
        };
        const now = Date.now();
        let migrated = false;
        const merge = (target: Map<string, number>, source: unknown) => {
          if (!Array.isArray(source)) return;
          for (const entry of source) {
            if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'number') continue;
            const key = ledgerKey(entry[0]);
            if (key !== entry[0]) migrated = true;
            if (Number.isFinite(entry[1]) && now - entry[1] <= LEDGER_RETENTION_MS && !target.has(key)) {
              target.set(key, entry[1]);
            }
          }
          pruneLedgerMap(target, now);
        };
        merge(dismissedNativeIds, parsed.dismissedNative);
        merge(dismissedLegacyIds, parsed.dismissedLegacy);
        merge(legacyFirstSeenAt, parsed.legacyFirstSeen);
        if (migrated) persistIncomingShareLedger();
      }
    } catch {
      // Storage unavailable (e.g. unit test or fresh install): keep in-memory ledger active.
    } finally {
      ledgerHydrated = true;
      ledgerHydrating = null;
    }
  })();
  return ledgerHydrating;
}

function isFilePayload(payload: Pick<SharePayload, 'shareType'>): boolean {
  return payload.shareType !== 'text' && payload.shareType !== 'url';
}

export async function deleteIncomingSharedFiles(uris: readonly string[]): Promise<void> {
  const targets = [...new Set(uris)].filter((uri) => uri.startsWith('file://'));
  if (targets.length === 0) return;
  const FileSystem = await import('expo-file-system/legacy');
  await Promise.all(targets.map((uri) => (
    FileSystem.deleteAsync(
      // Each native input owns one UUID directory; converted images are files.
      uri.match(/^(file:\/\/.*\/cindy-share-[\da-f-]{36})\/[^/]+$/i)?.[1] ?? uri,
      { idempotent: true },
    ).catch(() => undefined)
  )));
}

function acknowledgeBatch(batch: IncomingShareBatch): boolean {
  try {
    (batch.discard ?? batch.acknowledge)();
    return true;
  } catch {
    // Older native binaries may not expose the App Group.
    return false;
  }
}

function canRetainShareOwner(
  owner: MobileAuthOwnerGeneration,
  current: MobileAuthOwnerGeneration,
  restored?: MobileAuthOwnerGeneration,
): boolean {
  if (owner.switching || current.switching) return false;
  return (owner.accountKey === current.accountKey && owner.generation === current.generation)
    || (!owner.accountKey && !!current.accountKey && current.generation === owner.generation + 1)
    || (!!restored && owner.accountKey === restored.accountKey && owner.generation === restored.generation);
}

/** Only unclaimed shares wait for a reversible switch; other auth listeners still cancel immediately. */
function observeIncomingShareOwner(
  listener: (previous: MobileAuthOwnerGeneration, current: MobileAuthOwnerGeneration,
    restored?: MobileAuthOwnerGeneration) => void,
  previous = getMobileAuthOwner(),
): () => void {
  let switching = !!previous.switching;
  const changed = () => {
    const current = getMobileAuthOwner();
    if (current.switching) { switching = true; return; }
    // An observer installed mid-switch has no known source account: fail closed.
    const restored = switching && !previous.switching && previous.accountKey === current.accountKey
      ? previous : undefined;
    listener(previous, current, restored);
    previous = current;
    switching = false;
  };
  changed();
  return subscribeMobileAuthOwner(changed);
}

function updateIncomingShareOwner(
  _previous: MobileAuthOwnerGeneration,
  owner: MobileAuthOwnerGeneration,
  restored?: MobileAuthOwnerGeneration,
): void {
  const discarded = pendingBatches.filter((batch) => {
    return !canRetainShareOwner(batch.owner, owner, restored);
  });
  for (const batch of discarded) {
    pendingBatches.splice(pendingBatches.indexOf(batch), 1);
    if (acknowledgeBatch(batch)) forgetShareFirstSeen(batch.id);
    void deleteIncomingSharedFiles(batch.payloads.filter(isFilePayload).map((payload) => payload.contentUri ?? payload.value))
      .catch(() => undefined);
  }
  // New snapshots also wake the focused consumer after a rollback/first login.
  for (let index = 0; index < pendingBatches.length; index += 1) {
    const batch = pendingBatches[index]!;
    if (batch.owner !== owner) pendingBatches[index] = { ...batch, owner };
  }
  refreshCurrentBatch();
  emit();
}

type IncomingShareNative = {
  getSharedPayloads(): SharePayload[];
  getSharedPayloadsAsync?(): Promise<SharePayload[]>;
  getSharedPayloadId?(payloads: SharePayload[]): string | undefined;
  getUnfilteredLegacyPayloads?(payloads: SharePayload[]): SharePayload[];
  isConfirmedEmptyShareRead?(payloads: SharePayload[]): boolean;
  isCancelledSharedPayloads?(payloads: SharePayload[]): boolean;
  getSharedPayloadCreatedAt?(payloads: SharePayload[]): number | undefined;
  clearSharedPayloads(expected: SharePayload[]): void;
  discardSharedPayloads?(expected: SharePayload[]): void;
  rejectUnreadableSharedPayloads?(): void;
};

function nativeSnapshotKey(native: IncomingShareNative, raw: SharePayload[]): string {
  return native.getSharedPayloadId?.(raw) ?? JSON.stringify(raw);
}

function resolveIncomingSharePayloads(raw: SharePayload[]): ResolvedSharePayload[] {
  return raw.map((payload): ResolvedSharePayload => {
    const common = { ...payload, contentMimeType: payload.mimeType ?? null,
      originalName: basenameFromUri(payload.value), contentSize: null };
    return payload.shareType === 'text'
      ? { ...common, contentUri: null, contentType: 'text' }
      : { ...common, contentUri: payload.value,
        contentType: payload.shareType === 'url' ? 'website' : payload.shareType === 'image' ? 'image' : 'file' };
  });
}

function legacySnapshotId(native: IncomingShareNative, raw: SharePayload[]): string {
  return incomingShareBatchId(resolveIncomingSharePayloads(native.getUnfilteredLegacyPayloads?.(raw) ?? raw));
}

function forgetShareFirstSeen(id: string): void {
  if (legacyFirstSeenAt.delete(ledgerKey(id))) persistIncomingShareLedger();
}

function discardNativeShare(native: IncomingShareNative, raw: SharePayload[], id?: string): void {
  const observedId = raw.length > 0 && legacyFirstSeenAt.size > 0
    ? id ?? native.getSharedPayloadId?.(raw) ?? legacySnapshotId(native, raw)
    : undefined;
  if (native.discardSharedPayloads) native.discardSharedPayloads(raw);
  else native.clearSharedPayloads(raw);
  // Clear the clock only once the old snapshot is cleared or replaced.
  if (observedId !== undefined) forgetShareFirstSeen(observedId);
}

/** Also clear a native payload not yet observed by the JS mailbox on logout/switch. */
export function watchIncomingShareAccount(
  native: IncomingShareNative,
  previous = getMobileAuthOwner(),
): () => void {
  return observeIncomingShareOwner((previous, current, restored) => {
    if (!canRetainShareOwner(previous, current, restored)) {
      let raw: SharePayload[] | undefined;
      try {
        raw = native.getSharedPayloads();
        discardNativeShare(native, raw);
        rejectedNativeSnapshots.delete(native);
        void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      } catch {
        // Also fence older binaries, or a failure to persist the native tombstone.
        // null means the slot was unreadable: its first readable batch must clear.
        rejectedNativeSnapshots.set(native, raw ? nativeSnapshotKey(native, raw) : null);
        if (raw === undefined) {
          // Persist without touching the unavailable App Group. A fresh process
          // must reject its first readable slot before the new owner can see it.
          try { native.rejectUnreadableSharedPayloads?.(); } catch { /* Keep the in-process fence too. */ }
        }
      }
    }
  }, previous);
}

function refreshCurrentBatch(): void {
  // Surface newest unassigned batches first so a stuck destination or failed
  // cancellation on an older batch never deadlocks future shares.
  const unassigned: IncomingShareBatch[] = [];
  for (let index = pendingBatches.length - 1; index >= 0; index -= 1) {
    if (!pendingBatches[index]!.destination) unassigned.push(pendingBatches[index]!);
  }
  unassignedBatchesSnapshot = unassigned;
  currentBatch = unassigned[0] ?? pendingBatches[0] ?? null;
}

function getUnassignedBatchesSnapshot(): readonly IncomingShareBatch[] {
  return unassignedBatchesSnapshot;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function currentIncomingShareBatch(): IncomingShareBatch | null {
  return currentBatch;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useIncomingShareBatch(): IncomingShareBatch | null {
  return useSyncExternalStore(subscribe, currentIncomingShareBatch, currentIncomingShareBatch);
}

export function useUnassignedIncomingShareBatches(): readonly IncomingShareBatch[] {
  return useSyncExternalStore(subscribe, getUnassignedBatchesSnapshot, getUnassignedBatchesSnapshot);
}

export function useIncomingShareBatchById(id: string | null): IncomingShareBatch | null {
  const getById = useCallback(
    () => (id ? pendingBatches.find((batch) => batch.id === id) ?? null : null),
    [id],
  );
  return useSyncExternalStore(subscribe, getById, getById);
}

export function useIncomingShareBatchForDestination(
  destination: string | readonly string[],
): IncomingShareBatch | null {
  const key = JSON.stringify(typeof destination === 'string' ? [destination] : destination);
  const targets = useMemo(() => JSON.parse(key) as string[], [key]);
  const getForDestination = useCallback(
    () => pendingBatches.find((batch) => !!batch.destination && targets.includes(batch.destination)) ?? null,
    [targets],
  );
  return useSyncExternalStore(subscribe, getForDestination, getForDestination);
}

export function incomingShareBatchId(payloads: readonly ResolvedSharePayload[]): string {
  return JSON.stringify(payloads.map((payload) => ({
    value: payload.value,
    shareType: payload.shareType,
    mimeType: payload.mimeType ?? null,
    contentUri: payload.contentUri,
    contentType: payload.contentType,
    contentMimeType: payload.contentMimeType,
    originalName: payload.originalName,
    contentSize: payload.contentSize,
  })));
}

export function stageIncomingShareBatch(
  payloads: readonly ResolvedSharePayload[],
  acknowledge: () => void,
  id = incomingShareBatchId(payloads),
  discardOrOptions?: (() => void) | StageIncomingShareBatchOptions,
): IncomingShareBatch | null {
  if (payloads.length === 0 || getMobileAuthOwner().switching) return null;
  const existing = pendingBatches.find((batch) => batch.id === id);
  if (existing) return existing;
  unsubscribeOwner ??= observeIncomingShareOwner(updateIncomingShareOwner);
  const options: StageIncomingShareBatchOptions = typeof discardOrOptions === 'function'
    ? { discard: discardOrOptions }
    : (discardOrOptions ?? {});
  const batch: IncomingShareBatch = {
    id,
    stageToken: {},
    payloads: [...payloads],
    acknowledge,
    ...(options.discard ? { discard: options.discard } : {}),
    ...(options.hasNativeId ? { hasNativeId: true } : {}),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
    owner: getMobileAuthOwner(),
  };
  pendingBatches.push(batch);
  refreshCurrentBatch();
  emit();
  return batch;
}

/** Only the destination explicitly chosen by the user may claim this batch. */
export function selectIncomingShareDestination(id: string, destination: string, newSessionDevice?: NewSessionDeviceOption): boolean {
  const index = pendingBatches.findIndex((batch) => batch.id === id);
  if (index < 0) return false;
  const batch = pendingBatches[index]!;
  if (batch.destination || !isMobileAuthOwnerCurrent(batch.owner)) return false;
  pendingBatches[index] = { ...batch, destination, newSessionDevice };
  refreshCurrentBatch();
  emit();
  return true;
}

export function incomingShareText(payloads: readonly ResolvedSharePayload[]): string {
  return payloads.filter(payload => payload.shareType === 'text' || payload.shareType === 'url')
    .map(payload => payload.value).filter(value => value.trim()).join('\n\n');
}

export function incomingShareDestination(deviceId: string, sessionId: string,
  resource?: { collectionId: string; kind: string; id: string }): string {
  return resource?.collectionId && resource.kind && resource.id
    ? JSON.stringify([deviceId, 'resource', resource.collectionId, resource.kind, resource.id])
    : JSON.stringify([deviceId, sessionId]);
}

export function incomingShareGroupDestination(deviceId: string, groupId: string): string {
  return JSON.stringify([deviceId, 'bot-group', groupId]);
}

/**
 * Removes a single item from a staged share batch before navigation.
 * Removing the final item discards the whole batch through its native tombstone.
 */
export function removeIncomingSharePayload(id: string, payloadIndex: number): boolean {
  if (getMobileAuthOwner().switching) return false;
  const index = pendingBatches.findIndex((batch) => batch.id === id);
  if (index < 0) return false;
  const batch = pendingBatches[index]!;
  if (!isMobileAuthOwnerCurrent(batch.owner) || batch.destination) return false;
  if (payloadIndex < 0 || payloadIndex >= batch.payloads.length) return false;
  if (batch.payloads.length === 1) {
    return discardIncomingShareBatch(id);
  }
  const removed = batch.payloads[payloadIndex]!;
  pendingBatches[index] = {
    ...batch,
    payloads: batch.payloads.filter((_, currentIndex) => currentIndex !== payloadIndex),
  };
  refreshCurrentBatch();
  emit();
  if (isFilePayload(removed)) {
    void deleteIncomingSharedFiles([removed.contentUri ?? removed.value]).catch(() => undefined);
  }
  return true;
}

function finalizeConsumedBatch(consumed: IncomingShareBatch): void {
  for (const completed of pendingNativeReads) completed.add(consumed.id);
  const currentIndex = pendingBatches.indexOf(consumed);
  if (currentIndex >= 0) pendingBatches.splice(currentIndex, 1);
  forgetShareFirstSeen(consumed.id);
  refreshCurrentBatch();
  emit();
}

export function consumeIncomingShareBatch(id: string): boolean {
  if (getMobileAuthOwner().switching) return false;
  const index = pendingBatches.findIndex((batch) => batch.id === id);
  if (index < 0) return false;
  const consumed = pendingBatches[index]!;
  if (!consumed.owner.accountKey || !isMobileAuthOwnerCurrent(consumed.owner)) return false;
  // Do not expose a removable attachment until consumption is durable. On failure
  // keep the mailbox entry so focusing the screen again can retry the handoff.
  try {
    consumed.acknowledge();
  } catch (error) {
    if (error instanceof Error && error.message === 'INCOMING_SHARE_CANCELLED') {
      finalizeConsumedBatch(consumed);
      rememberDiscardedShare(consumed.id, !!consumed.hasNativeId, false);
      void deleteIncomingSharedFiles(
        consumed.payloads.filter(isFilePayload).map((payload) => payload.contentUri ?? payload.value),
      ).catch(() => undefined);
      return false;
    }
    throw error;
  }
  finalizeConsumedBatch(consumed);
  return true;
}

function rememberDiscardedShare(id: string, hasNativeId: boolean, nativeFailed: boolean): void {
  const key = ledgerKey(id);
  let ledgerChanged = legacyFirstSeenAt.delete(key);
  if (hasNativeId) {
    dismissedNativeIds.set(key, Date.now());
    ledgerChanged = true;
  } else if (nativeFailed) {
    dismissedLegacyIds.set(key, Date.now());
    ledgerChanged = true;
  }
  if (ledgerChanged) persistIncomingShareLedger();
}

function removeAndDiscardBatch(index: number): boolean {
  const batch = pendingBatches[index]!;
  pendingBatches.splice(index, 1);
  for (const completed of pendingNativeReads) completed.add(batch.id);
  let nativeFailed = false;
  try {
    (batch.discard ?? batch.acknowledge)();
  } catch {
    nativeFailed = true;
  }
  rememberDiscardedShare(batch.id, !!batch.hasNativeId, nativeFailed);
  refreshCurrentBatch();
  emit();
  void deleteIncomingSharedFiles(
    batch.payloads.filter(isFilePayload).map((payload) => payload.contentUri ?? payload.value),
  ).catch(() => undefined);
  return true;
}

/** Cancelling the chooser durably discards an unassigned share, never the source app's files. */
export function discardIncomingShareBatch(id: string): boolean {
  if (getMobileAuthOwner().switching) return false;
  const index = pendingBatches.findIndex((item) => item.id === id);
  if (index < 0) return false;
  const batch = pendingBatches[index]!;
  if (batch.destination || !batch.owner.accountKey || !isMobileAuthOwnerCurrent(batch.owner)) return false;
  return removeAndDiscardBatch(index);
}

/** Leaving or switching away from an unready composer durably discards its unclaimed assigned share. */
export function abandonIncomingShareBatch(
  id: string,
  expectedPayloads?: IncomingShareBatch['payloads'],
): boolean {
  if (getMobileAuthOwner().switching) return false;
  const index = pendingBatches.findIndex((item) => item.id === id
    && (!expectedPayloads || item.payloads === expectedPayloads));
  if (index < 0) return false;
  const batch = pendingBatches[index]!;
  if (!batch.destination || !batch.owner.accountKey || !isMobileAuthOwnerCurrent(batch.owner)) return false;
  return removeAndDiscardBatch(index);
}

function expireIncomingShareBatch(id: string): boolean {
  const index = pendingBatches.findIndex((item) => item.id === id);
  if (index < 0) return false;
  return removeAndDiscardBatch(index);
}

/** Leaving the chooser cancels the active share durably and never traps navigation. */
export function leaveIncomingShareChooser(cancelBatchId: string | null, leave: () => void): void {
  try { if (cancelBatchId) discardIncomingShareBatch(cancelBatchId); }
  catch { /* Navigation must never be trapped. */ }
  leave();
}

/** Raw local files need no asynchronous resolver; the uploader stats their size. */
export function receiveIncomingShare(native: IncomingShareNative): void | Promise<void> {
  const owner = getMobileAuthOwner();
  if (owner.switching) return;
  const receive = (raw: SharePayload[], completed?: ReadonlySet<string>) => {
    if (!isMobileAuthOwnerCurrent(owner)) return;
    receiveNativePayloads(native, raw, completed);
    const now = Date.now();
    for (const batch of [...pendingBatches]) {
      if (batch.expiresAt !== undefined && now > batch.expiresAt) expireIncomingShareBatch(batch.id);
    }
  };
  if (native.getSharedPayloadsAsync) {
    const completed = new Set<string>();
    pendingNativeReads.add(completed);
    return (async () => {
      try {
        const raw = await native.getSharedPayloadsAsync!();
        // A slow native read must not assign the previous account's share to the
        // account that became active while it was waiting. Its observer owns cleanup.
        receive(raw, completed);
      } finally { pendingNativeReads.delete(completed); }
    })();
  }
  receive(native.getSharedPayloads());
}

function invalidateCancelledIncomingShareBatch(id: string, raw: readonly SharePayload[]): void {
  const fileUris = raw.filter(isFilePayload).map((payload) => payload.value);
  const index = pendingBatches.findIndex((batch) => batch.id === id);
  if (index >= 0) {
    const batch = pendingBatches[index]!;
    pendingBatches.splice(index, 1);
    for (const payload of batch.payloads) {
      if (isFilePayload(payload)) fileUris.push(payload.contentUri ?? payload.value);
    }
    refreshCurrentBatch();
    emit();
  }
  void deleteIncomingSharedFiles(fileUris).catch(() => undefined);
}

function receiveNativePayloads(native: IncomingShareNative, raw: SharePayload[], completed?: ReadonlySet<string>): void {
  const nativeId = native.getSharedPayloadId?.(raw);
  // A read captured before handoff can arrive after the editor owns the files.
  // Check before either cancellation branch can discard or reclaim the snapshot.
  if (nativeId !== undefined && completed?.has(nativeId)) return;
  const cancelled = !!native.isCancelledSharedPayloads?.(raw);
  // A read can hide a rejected or unusable snapshot while cleanup is still pending.
  // Do not release cancellation or account fences based on such a read.
  if (raw.length === 0 && !cancelled && native.isConfirmedEmptyShareRead?.(raw) === false) return;
  if (rejectedNativeSnapshots.has(native)) {
    const rejected = rejectedNativeSnapshots.get(native);
    if (rejected === null || rejected === nativeSnapshotKey(native, raw)) {
      try { discardNativeShare(native, raw); } catch { return; }
      rejectedNativeSnapshots.delete(native);
      if (cancelled) {
        const cancelledId = nativeId;
        if (cancelledId) invalidateCancelledIncomingShareBatch(cancelledId, raw);
        else void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      }
      return;
    }
    // A different snapshot (or a durably empty slot) cannot expose old content.
    rejectedNativeSnapshots.delete(native);
  }
  if (cancelled) {
    const cancelledId = nativeId;
    if (dismissedLegacyIds.size > 0) {
      dismissedLegacyIds.clear();
      persistIncomingShareLedger();
    }
    let nativeFailed = false;
    try { discardNativeShare(native, raw, cancelledId); } catch { nativeFailed = true; }
    if (cancelledId) {
      rememberDiscardedShare(cancelledId, true, nativeFailed);
      for (const pending of pendingNativeReads) pending.add(cancelledId);
      invalidateCancelledIncomingShareBatch(cancelledId, raw);
    } else {
      void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
    }
    return;
  }
  if (raw.length === 0) {
    if (dismissedLegacyIds.size > 0) {
      dismissedLegacyIds.clear();
      persistIncomingShareLedger();
    }
    return;
  }
  const id = nativeId ?? legacySnapshotId(native, raw);
  if (nativeId === undefined && completed?.has(id)) return;
  const key = ledgerKey(id);
  if (nativeId) {
    if (dismissedLegacyIds.size > 0) {
      dismissedLegacyIds.clear();
      persistIncomingShareLedger();
    }
    if (dismissedNativeIds.has(key)) {
      try { discardNativeShare(native, raw); } catch { /* Ledger keeps fencing it. */ }
      void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      return;
    }
  } else {
    if (dismissedLegacyIds.has(key)) {
      try {
        discardNativeShare(native, raw);
        dismissedLegacyIds.delete(key);
        persistIncomingShareLedger();
      } catch {
        // Retry clearing on a later foreground without showing the cancelled share again.
      }
      void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      return;
    }
    if (dismissedLegacyIds.size > 0) {
      // A different legacy snapshot arrived; old failed-cancel markers no longer apply.
      dismissedLegacyIds.clear();
      persistIncomingShareLedger();
    }
  }
  const now = Date.now();
  const createdAt = native.getSharedPayloadCreatedAt?.(raw);
  let ledgerChanged = false;
  for (const seenKey of [...legacyFirstSeenAt.keys()]) {
    if (seenKey !== key) {
      legacyFirstSeenAt.delete(seenKey);
      ledgerChanged = true;
    }
  }
  const firstSeenAt = legacyFirstSeenAt.get(key);
  const expiresAt = (createdAt ?? firstSeenAt ?? now) + INCOMING_SHARE_SNAPSHOT_TTL_MS;
  if (now > expiresAt) {
    if (ledgerChanged) persistIncomingShareLedger();
    if (expireIncomingShareBatch(id)) return;
    let nativeFailed = false;
    try { discardNativeShare(native, raw); } catch { nativeFailed = true; }
    rememberDiscardedShare(id, !!nativeId, nativeFailed);
    void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
    return;
  }
  if (createdAt === undefined && firstSeenAt === undefined) {
    legacyFirstSeenAt.set(key, now);
    ledgerChanged = true;
  }
  if (ledgerChanged) persistIncomingShareLedger();
  stageIncomingShareBatch(resolveIncomingSharePayloads(raw), () => {
    // Native compares the captured bytes and clears under the writer's lock.
    native.clearSharedPayloads(raw);
  }, id, {
    discard: () => discardNativeShare(native, raw, id),
    hasNativeId: !!nativeId,
    expiresAt,
  });
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function basenameFromUri(uri: string): string {
  const withoutQuery = uri.split(/[?#]/)[0] ?? uri;
  const slash = Math.max(withoutQuery.lastIndexOf('/'), withoutQuery.lastIndexOf('\\'));
  return safeDecode(slash >= 0 ? withoutQuery.slice(slash + 1) : withoutQuery);
}

function candidateKind(
  category: MobileAttachmentCategory,
): MobileLocalAttachmentUploadCandidate['kind'] {
  return category === 'image' ? 'image' : 'file';
}

function replaceImageExtension(name: string): string {
  const ext = extractRemoteFileExt(name);
  return ext ? `${name.slice(0, -ext.length)}.jpg` : `${name}.jpg`;
}

export function selectIncomingShareUploadCandidates(
  payloads: readonly ResolvedSharePayload[],
): IncomingShareUploadSelection {
  const candidates: MobileLocalAttachmentUploadCandidate[] = [];
  const rejectedUris: string[] = [];

  for (const payload of payloads) {
    if (!isFilePayload(payload)) continue;
    const uri = payload.contentUri?.trim()
      || (payload.shareType === 'file' || payload.shareType === 'image'
        ? payload.value.trim()
        : '');
    if (!uri || !uri.startsWith('file://')) continue;

    const name = payload.originalName?.trim() || basenameFromUri(uri);
    if (!name) {
      rejectedUris.push(uri);
      continue;
    }
    const category = categorizeMobileAttachment(name);
    const isImage = payload.contentType === 'image' || payload.shareType === 'image';

    const size = typeof payload.contentSize === 'number'
      && Number.isFinite(payload.contentSize)
      && payload.contentSize > 0
      ? payload.contentSize
      : 0;
    // Convert known raster encodings only. Vector/source images such as SVG or
    // PSD remain original files rather than failing UIKit's raster decoder.
    const imageExtension = extractRemoteFileExt(name).replace(/^\./, '');
    const convertibleImage = isImage && (!imageExtension || ['heic', 'heif', 'tif', 'tiff', 'bmp'].includes(imageExtension));
    if (category === 'file' && convertibleImage) {
      const index = candidates.length;
      candidates.push({
        kind: 'image',
        uri,
        name,
        size,
        mimeType: payload.contentMimeType?.trim() || payload.mimeType?.trim() || undefined,
        resolve: async () => {
          const resolved = await resolvePastedImageAsset(uri, index);
          return {
            uri: resolved.uri,
            name: replaceImageExtension(name),
            mimeType: resolved.mimeType,
            size: 0,
            skipPreprocess: true,
          };
        },
      });
      continue;
    }
    candidates.push({
      kind: candidateKind(category),
      uri,
      name,
      size,
      mimeType: payload.contentMimeType?.trim() || payload.mimeType?.trim() || undefined,
    });
  }

  return { candidates, rejectedUris };
}

export function __resetIncomingShareForTest(): void {
  unsubscribeOwner?.();
  unsubscribeOwner = undefined;
  currentBatch = null;
  unassignedBatchesSnapshot = [];
  pendingBatches.length = 0;
  listeners.clear();
  rejectedNativeSnapshots = new WeakMap();
  pendingNativeReads.clear();
  dismissedNativeIds.clear();
  dismissedLegacyIds.clear();
  legacyFirstSeenAt.clear();
  ledgerHydrated = false;
  ledgerHydrating = null;
}
