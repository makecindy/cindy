import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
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
const pendingBatches: Array<IncomingShareBatch & { cleanupOwner?: symbol }> = [];
const listeners = new Set<() => void>();
let unsubscribeOwner: (() => void) | undefined;
let activeAccountWatchers = 0;
let lastStartupObservedOwner: MobileAuthOwnerGeneration | null = null;
let pendingStartupRejection: { key: string | null } | null = null;
let rejectedNativeSnapshots = new WeakMap<IncomingShareNative, string | null>();
const pendingNativeReads = new Set<Set<string>>();
const dismissedNativeIds = new Map<string, number>();
const dismissedLegacyIds = new Map<string, number>();
const legacyFirstSeenAt = new Map<string, number>();
let ledgerHydrated = false;
let ledgerHydrating: Promise<void> | null = null;
let ledgerPersistChain: Promise<void> = Promise.resolve();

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
    return false;
  }
}

function canRetainShareOwner(
  owner: MobileAuthOwnerGeneration,
  current: MobileAuthOwnerGeneration,
  retainedSource?: MobileAuthOwnerGeneration,
): boolean {
  if (owner.switching || current.switching) return false;
  return (owner.accountKey === current.accountKey && owner.generation === current.generation)
    || (!owner.accountKey && !!current.accountKey && current.generation === owner.generation + 1)
    || (!!retainedSource && owner.accountKey === retainedSource.accountKey && owner.generation === retainedSource.generation);
}

function observeIncomingShareOwner(
  listener: (previous: MobileAuthOwnerGeneration, current: MobileAuthOwnerGeneration,
    retainedSource?: MobileAuthOwnerGeneration) => void,
  previous = getMobileAuthOwner(),
): () => void {
  let switching = !!previous.switching;
  const changed = () => {
    const current = getMobileAuthOwner();
    if (current.switching) { switching = true; return; }
    const sameOwner = previous.accountKey === current.accountKey;
    const firstLogin = !previous.accountKey && !!current.accountKey;
    const retainedSource = switching
      && !previous.switching
      && current.generation === previous.generation + 2
      && (sameOwner || firstLogin)
      ? previous : undefined;
    listener(previous, current, retainedSource);
    previous = current;
    switching = false;
  };
  changed();
  return subscribeMobileAuthOwner(changed);
}

function updateIncomingShareOwner(
  _previous: MobileAuthOwnerGeneration,
  owner: MobileAuthOwnerGeneration,
  retainedSource?: MobileAuthOwnerGeneration,
): void {
  const discarded = pendingBatches.filter((batch) => {
    return !canRetainShareOwner(batch.owner, owner, retainedSource);
  });
  for (const batch of discarded) {
    pendingBatches.splice(pendingBatches.indexOf(batch), 1);
    if (acknowledgeBatch(batch)) forgetShareFirstSeen(batch.id);
    void deleteIncomingSharedFiles(batch.payloads.filter(isFilePayload).map((payload) => payload.contentUri ?? payload.value))
      .catch(() => undefined);
  }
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
  cancelPendingSharedPayloads?(): void;
};

function nativeSnapshotKey(native: IncomingShareNative, raw: SharePayload[]): string {
  return native.getSharedPayloadId?.(raw)
    ?? JSON.stringify(native.getUnfilteredLegacyPayloads?.(raw) ?? raw);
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
  if (observedId !== undefined) forgetShareFirstSeen(observedId);
}

export function recordStartupIncomingShareRejection(key: string | null): object {
  const token = { key };
  pendingStartupRejection = token;
  return token;
}

export function clearStartupIncomingShareRejection(token?: object): void {
  if (!token || pendingStartupRejection === token) {
    pendingStartupRejection = null;
  }
}

export function watchIncomingShareAccountBoundary(
  onBoundary: () => void,
  previous = getMobileAuthOwner(),
): () => void {
  return observeIncomingShareOwner((prev, current, retainedSource) => {
    if (activeAccountWatchers === 0) {
      lastStartupObservedOwner = current;
      if (!canRetainShareOwner(prev, current, retainedSource)) {
        onBoundary();
      }
    }
  }, previous);
}

export function watchIncomingShareAccount(
  native: IncomingShareNative,
  previous = getMobileAuthOwner(),
): () => void {
  let stopped = false;
  activeAccountWatchers += 1;
  const effectivePrevious = lastStartupObservedOwner
    && lastStartupObservedOwner.generation > previous.generation
    ? lastStartupObservedOwner
    : previous;
  const stop = observeIncomingShareOwner((previous, current, retainedSource) => {
    if (!canRetainShareOwner(previous, current, retainedSource)) {
      try { native.cancelPendingSharedPayloads?.(); } catch { }
      let raw: SharePayload[] | undefined;
      try {
        raw = native.getSharedPayloads();
        discardNativeShare(native, raw);
        pendingStartupRejection = null;
        rejectedNativeSnapshots.delete(native);
        void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      } catch {
        pendingStartupRejection = null;
        rejectedNativeSnapshots.set(native, raw ? nativeSnapshotKey(native, raw) : null);
        if (raw === undefined) {
          try { native.rejectUnreadableSharedPayloads?.(); } catch { }
        }
      }
    }
  }, effectivePrevious);
  return () => {
    if (stopped) return;
    stopped = true;
    activeAccountWatchers = Math.max(0, activeAccountWatchers - 1);
    stop();
  };
}

function refreshCurrentBatch(): void {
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

export function useIncomingShareRouteHandoff(routeKey: string, taskDestination: string, resourceDestination: string) {
  const owners = useMemo(() => ({ original: Symbol(), task: Symbol(), resource: Symbol() }), []);
  const handoff = useMemo(() => ({
    routeKey,
    owners,
    composer: null as { deviceId: string; sessionId: string; hasUnsentWork(): boolean } | null,
    mounted: false,
    retain(batch: IncomingShareBatch) {
      const current = pendingBatches.find(item => item === batch);
      if (current) current.cleanupOwner ??= owners.original;
    },
    claim(batch: IncomingShareBatch) {
      const current = pendingBatches.find(item => item === batch);
      if (current) delete current.cleanupOwner;
    },
  }), [owners, routeKey]);
  const releaseExcept = useCallback((task?: string, resource?: string) => {
    for (const batch of [...pendingBatches]) {
      if (batch.cleanupOwner !== owners.original && batch.cleanupOwner !== owners.task && batch.cleanupOwner !== owners.resource) continue;
      if (batch.destination !== task && batch.destination !== resource) {
        abandonIncomingShareBatch(batch.id, batch.payloads, batch.destination);
      }
    }
  }, [owners]);
  useLayoutEffect(() => {
    handoff.mounted = true;
    releaseExcept(taskDestination, resourceDestination);
    return () => { handoff.mounted = false; };
  }, [handoff, taskDestination, resourceDestination, releaseExcept]);
  useEffect(() => () => releaseExcept(), [releaseExcept]);
  return handoff;
}

export function retargetIncomingShareDestination(
  fromDestinations: readonly string[],
  toDestination: string,
  cleanupOwner?: symbol,
): boolean {
  if (!toDestination || fromDestinations.length === 0 || getMobileAuthOwner().switching) return false;
  const sources = new Set(fromDestinations);
  let changed = false;
  for (let index = 0; index < pendingBatches.length; index += 1) {
    const batch = pendingBatches[index]!;
    if (!batch.destination || batch.destination === toDestination || !isMobileAuthOwnerCurrent(batch.owner)) continue;
    if (!sources.has(batch.destination) && (!cleanupOwner || batch.cleanupOwner !== cleanupOwner)) continue;
    pendingBatches[index] = { ...batch, destination: toDestination, cleanupOwner };
    changed = true;
  }
  if (!changed) return false;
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

export function discardIncomingShareBatch(id: string): boolean {
  if (getMobileAuthOwner().switching) return false;
  const index = pendingBatches.findIndex((item) => item.id === id);
  if (index < 0) return false;
  const batch = pendingBatches[index]!;
  if (batch.destination || !batch.owner.accountKey || !isMobileAuthOwnerCurrent(batch.owner)) return false;
  return removeAndDiscardBatch(index);
}

export function abandonIncomingShareBatch(
  id: string,
  expectedPayloads?: IncomingShareBatch['payloads'],
  expectedDestination?: string,
): boolean {
  if (getMobileAuthOwner().switching) return false;
  const index = pendingBatches.findIndex((item) => item.id === id
    && (!expectedPayloads || item.payloads === expectedPayloads)
    && (!expectedDestination || item.destination === expectedDestination));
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

export function leaveIncomingShareChooser(cancelBatchId: string | null, leave: () => void): void {
  try { if (cancelBatchId) discardIncomingShareBatch(cancelBatchId); }
  catch { }
  leave();
}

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
  if (nativeId !== undefined && completed?.has(nativeId)) return;
  const cancelled = !!native.isCancelledSharedPayloads?.(raw);
  if (raw.length === 0 && !cancelled && native.isConfirmedEmptyShareRead?.(raw) === false) return;
  if (pendingStartupRejection !== null) {
    const rejected = pendingStartupRejection.key;
    if (rejected === null || rejected === nativeSnapshotKey(native, raw)) {
      try { discardNativeShare(native, raw); } catch { return; }
      pendingStartupRejection = null;
      if (cancelled) {
        const cancelledId = nativeId;
        if (cancelledId) invalidateCancelledIncomingShareBatch(cancelledId, raw);
        else void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      } else if (raw.length > 0) {
        void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      }
      return;
    }
    pendingStartupRejection = null;
  }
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
      try { discardNativeShare(native, raw); } catch { }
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
      }
      void deleteIncomingSharedFiles(raw.filter(isFilePayload).map((payload) => payload.value)).catch(() => undefined);
      return;
    }
    if (dismissedLegacyIds.size > 0) {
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
        resolve: async (signal) => {
          const resolved = await resolvePastedImageAsset(uri, index, { signal });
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
  activeAccountWatchers = 0;
  lastStartupObservedOwner = null;
  pendingStartupRejection = null;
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
