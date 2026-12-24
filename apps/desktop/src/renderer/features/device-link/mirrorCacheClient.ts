import { useSyncExternalStore } from 'react';
import { isScopedPeer } from '@cindy/device-link';
import type { MirrorCacheSwitchIndexChangedPayload } from '../../../shared/deviceLinkIpc';
import { parseOrcaRemoteLead } from '../../../shared/orcaRemoteWorker';
import type { Message, Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';
import {
  isDataOwnerGenerationCurrent,
  getDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

const log = createLogger('device-link:mirror-cache');

const SESSION_LIST_PERSIST_DEBOUNCE_MS = 1200;

type MirrorCacheBridge = typeof window.electronAPI.deviceLink.mirrorCache;

function bridge(): MirrorCacheBridge | null {
  if (typeof window === 'undefined') return null;
  return (window.electronAPI?.deviceLink?.mirrorCache as MirrorCacheBridge | undefined) ?? null;
}

const TOKEN_READ_WAIT_TIMEOUT_MS = 3000;

function tokenReadWithin<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), TOKEN_READ_WAIT_TIMEOUT_MS);
  });
  return Promise.race([read, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

interface PendingProtectedRead {
  readonly owner: DataOwnerGeneration;
  readonly done: Promise<void>;
}

const pendingProtectedRead = new Map<string, PendingProtectedRead>();
const pendingMessageClears = new Map<string, Promise<number | undefined>>();

function afterProtectedRead<T>(
  sessionId: string,
  entry: PendingProtectedRead,
  pick: () => T | undefined,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), TOKEN_READ_WAIT_TIMEOUT_MS);
  });
  return Promise.race([entry.done.then(() => 'done' as const), timeout]).then((outcome) => {
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === 'timeout') {
      if (pendingProtectedRead.get(sessionId) === entry) pendingProtectedRead.delete(sessionId);
      return undefined;
    }
    if (!isDataOwnerGenerationCurrent(entry.owner)) return undefined;
    return pick();
  });
}

export async function readCachedMessages(deviceId: string, sessionId: string, onHistory?: (value: unknown) => void): Promise<Message[]> {
  const api = bridge();
  if (!api || !deviceId || !sessionId) return [];
  const ownerAtStart = getDataOwnerGeneration();
  const read = (async (): Promise<Message[]> => {
    try {
      const result = await api.getMessages(deviceId, sessionId);
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return [];
      const accountCounter =
        typeof result?.accountCounter === 'number'
        && Number.isInteger(result.accountCounter)
        && result.accountCounter >= 0
          ? result.accountCounter
          : undefined;
      if (accountCounter === undefined) return [];
      rememberMainInvalidation(sessionId, result?.invalidation);
      rememberOwnerToken(sessionId, result?.ownerToken);
      rememberAccountCounter(sessionId, accountCounter);
      onHistory?.(result.historyView);
      return Array.isArray(result?.messages) ? (result.messages as unknown as Message[]) : [];
    } catch (err) {
      log.debug('read cached messages failed', err);
      return [];
    }
  })();
  const done = read.then(() => undefined, () => undefined);
  const entry: PendingProtectedRead = { owner: ownerAtStart, done };
  pendingProtectedRead.set(sessionId, entry);
  void done.finally(() => {
    if (pendingProtectedRead.get(sessionId) === entry) pendingProtectedRead.delete(sessionId);
  });
  return read;
}

export function persistListMessage(deviceId: string, sessionId: string, message: Message): void {
  const pending = pendingProtectedRead.get(sessionId);
  if (!knownOwnerToken.has(sessionId) && (!pending || !isDataOwnerGenerationCurrent(pending.owner))) {
    void readCachedMessages(deviceId, sessionId);
  }
  void persistCachedMessages(deviceId, sessionId, [message],
    invalidationAtRequestStart(deviceId, sessionId), ownerTokenAtRequestStart(sessionId),
    accountCounterAtRequestStart(sessionId), undefined, true);
}

const knownMainInvalidation = new Map<string, number>();

const knownOwnerToken = new Map<string, string>();

const knownAccountCounter = new Map<string, number>();

function rememberMainInvalidation(sessionId: string, value: number | undefined): void {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    knownMainInvalidation.set(sessionId, value);
  }
}

function rememberOwnerToken(sessionId: string, value: string | undefined): void {
  if (typeof value === 'string' && value.length > 0) {
    knownOwnerToken.set(sessionId, value);
  }
}

function rememberAccountCounter(sessionId: string, value: number | undefined): void {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    knownAccountCounter.set(sessionId, value);
  }
}

export function knownOwnerTokenFor(sessionId: string): string | undefined {
  return knownOwnerToken.get(sessionId);
}

export function ownerTokenAtRequestStart(
  sessionId: string,
): string | undefined | Promise<string | undefined> {
  const known = knownOwnerToken.get(sessionId);
  if (typeof known === 'string') return known;
  const pending = pendingProtectedRead.get(sessionId);
  if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
    return afterProtectedRead(sessionId, pending, () => knownOwnerToken.get(sessionId));
  }
  return undefined;
}

export function accountCounterAtRequestStart(
  sessionId: string,
): number | undefined | Promise<number | undefined> {
  const known = knownAccountCounter.get(sessionId);
  if (typeof known === 'number') return known;
  const pending = pendingProtectedRead.get(sessionId);
  if (pending && isDataOwnerGenerationCurrent(pending.owner)) {
    return afterProtectedRead(sessionId, pending, () => knownAccountCounter.get(sessionId));
  }
  return undefined;
}

export function persistCachedMessages(
  deviceId: string,
  sessionId: string,
  rows: readonly Message[],
  expectedInvalidation?: number | Promise<number | undefined>,
  expectedOwnerToken?: string | Promise<string | undefined>,
  expectedAccountCounter?: number | Promise<number | undefined>,
  historyView?: string,
  mergeListMessage?: boolean,
): Promise<number | undefined> {
  const api = bridge();
  if (!api || !deviceId || !sessionId) return Promise.resolve(undefined);
  const historyArgs: [historyView?: string, mergeListMessage?: boolean] = mergeListMessage
    ? [historyView, true] : historyView !== undefined ? [historyView] : [];
  const owner = getDataOwnerGeneration();
  const localToken = sessionCacheInvalidationToken(sessionId);
  const dispatch = (
    expected: number | undefined,
    ownerToken: string | undefined,
    accountCounter: number | undefined,
  ): Promise<number | undefined> => {
    if (!isDataOwnerGenerationCurrent(owner) || localToken !== sessionCacheInvalidationToken(sessionId)) return Promise.resolve(undefined);
    return api
      .putMessages(
        deviceId,
        sessionId,
        rows as unknown as Record<string, unknown>[],
        expected,
        ownerToken,
        accountCounter,
        ...historyArgs,
      )
      .then((result) => {
        if (!isDataOwnerGenerationCurrent(owner) || localToken !== sessionCacheInvalidationToken(sessionId)) return undefined;
        rememberMainInvalidation(sessionId, result?.invalidation);
        return result?.invalidation;
      })
      .catch((err: unknown) => { log.debug('persist cached messages failed', err); return undefined; });
  };
  if (
    (typeof expectedInvalidation === 'number' || expectedInvalidation === undefined)
    && (typeof expectedOwnerToken === 'string' || expectedOwnerToken === undefined)
    && (typeof expectedAccountCounter === 'number' || expectedAccountCounter === undefined)
  ) {
    return dispatch(expectedInvalidation, expectedOwnerToken, expectedAccountCounter);
  }
  return Promise.all([
    expectedInvalidation instanceof Promise
      ? expectedInvalidation
      : Promise.resolve(expectedInvalidation),
    expectedOwnerToken instanceof Promise ? expectedOwnerToken : Promise.resolve(expectedOwnerToken),
    expectedAccountCounter instanceof Promise
      ? expectedAccountCounter
      : Promise.resolve(expectedAccountCounter),
  ] as const)
    .then(([expected, ownerToken, accountCounter]) =>
      dispatch(expected, ownerToken, accountCounter),
    )
    .catch((err: unknown) => { log.debug('persist cached messages failed', err); return undefined; });
}

export function invalidationAtRequestStart(
  deviceId: string,
  sessionId: string,
): number | Promise<number | undefined> {
  const clearing = pendingMessageClears.get(sessionId);
  if (clearing) return clearing;
  const known = knownMainInvalidation.get(sessionId);
  if (typeof known === 'number') return known;
  const api = bridge();
  if (!api || !deviceId || !sessionId) return Promise.resolve(undefined);
  const ownerAtStart = getDataOwnerGeneration();
  return tokenReadWithin(api.getMessages(deviceId, sessionId))
    .then((result) => {
      if (!result || !isDataOwnerGenerationCurrent(ownerAtStart)) return undefined;
      rememberMainInvalidation(sessionId, result.invalidation);
      return typeof result.invalidation === 'number' ? result.invalidation : undefined;
    })
    .catch(() => undefined);
}

export function knownMainInvalidationFor(sessionId: string): number | undefined {
  return knownMainInvalidation.get(sessionId);
}

export function clearCachedMessages(deviceId: string, sessionId: string): void {
  invalidationTokens.set(sessionId, (invalidationTokens.get(sessionId) ?? 0) + 1);
  knownMainInvalidation.delete(sessionId);
  const clearing = tokenReadWithin(persistCachedMessages(deviceId, sessionId, []));
  pendingMessageClears.set(sessionId, clearing);
  void clearing.finally(() => {
    if (pendingMessageClears.get(sessionId) === clearing) pendingMessageClears.delete(sessionId);
  });
}

const invalidationTokens = new Map<string, number>();

export function sessionCacheInvalidationToken(sessionId: string): number {
  return invalidationTokens.get(sessionId) ?? 0;
}

export interface CachedDeviceSessionsSnapshot {
  deviceId: string;
  deviceName: string;
  projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
  sessions: Session[];
}

let knownSessionListOwnerToken: string | undefined;

let knownSessionListAccountCounter: number | undefined;

const persistedSessionIdsByDevice = new Map<string, Set<string>>();
let persistedRemoteSessionIds: ReadonlySet<string> = new Set();
const persistedSessionListListeners = new Set<() => void>();
const verifiedSessionIdsByDevice = new Map<string, Set<string>>();
const workerLeadsByDevice = new Map<string, Map<string, string>>();
const verifiedSessionVersions = new Map<string, number>();
let verifiedVersionSeq = 0;
let verifiedRemoteSessionIds: ReadonlySet<string> = new Set();
const verifiedSessionListeners = new Set<() => void>();
let detachSwitchIndexListener: (() => void) | null = null;
let sessionListWriteSeq = 0;

function hasKnownWorkerId(sessionId: string): boolean {
  for (const leads of workerLeadsByDevice.values()) {
    if (leads.has(sessionId)) return true;
  }
  return false;
}

function setWorkerLead(deviceId: string, workerId: string, leadId: string | null): boolean {
  const trimmedDeviceId = deviceId.trim();
  if (!trimmedDeviceId || isScopedPeer(trimmedDeviceId) || !workerId) return false;
  if (typeof leadId === 'string' && leadId.length > 0) {
    let map = workerLeadsByDevice.get(trimmedDeviceId);
    if (!map) {
      map = new Map<string, string>();
      workerLeadsByDevice.set(trimmedDeviceId, map);
    }
    if (map.get(workerId) === leadId) return false;
    map.set(workerId, leadId);
    return true;
  }
  const map = workerLeadsByDevice.get(trimmedDeviceId);
  if (!map) return false;
  const deleted = map.delete(workerId);
  if (map.size === 0) workerLeadsByDevice.delete(trimmedDeviceId);
  return deleted;
}

function seedWorkerLeadsFromDevices(
  devices: readonly CachedDeviceSessionsSnapshot[],
  allowedByDevice?: Readonly<Record<string, readonly string[]>>,
  indexed?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Array<readonly [string, string]> {
  const added: Array<readonly [string, string]> = [];
  for (const device of devices) {
    const trimmedDeviceId = device.deviceId?.trim() ?? '';
    if (!trimmedDeviceId || isScopedPeer(trimmedDeviceId)) continue;
    const allowed = allowedByDevice ? new Set(allowedByDevice[trimmedDeviceId] ?? []) : null;
    for (const session of device.sessions) {
      if (typeof session?.id !== 'string' || !session.id) continue;
      if (allowed && !allowed.has(session.id)) continue;
      const authoritativeLead = indexed?.[trimmedDeviceId]?.[session.id];
      if (typeof authoritativeLead === 'string' && authoritativeLead.length > 0) continue;
      const raw = session as unknown as {
        orcaRole?: unknown;
        orcaLeadSessionId?: unknown;
        orcaRemoteLead?: unknown;
      };
      const remoteLead = parseOrcaRemoteLead(raw.orcaRemoteLead);
      const activeRemoteLead =
        remoteLead && remoteLead.releasedAt === undefined ? remoteLead : null;
      if (raw.orcaRole !== 'worker' && !activeRemoteLead) continue;
      const leadId =
        typeof raw.orcaLeadSessionId === 'string' && raw.orcaLeadSessionId.length > 0
          ? raw.orcaLeadSessionId
          : (activeRemoteLead?.leadSessionId ?? null);
      if (leadId && setWorkerLead(trimmedDeviceId, session.id, leadId)) {
        added.push([session.id, leadId]);
      }
    }
  }
  return added;
}

function bumpDependentWorkersForLeads(readyLeadIds: Iterable<string>): boolean {
  const leadSet = new Set<string>();
  for (const id of readyLeadIds) {
    if (typeof id === 'string' && id.length > 0) leadSet.add(id);
  }
  if (leadSet.size === 0) return false;
  let bumped = false;
  for (const leads of workerLeadsByDevice.values()) {
    for (const [workerId, leadId] of leads) {
      if (!leadSet.has(leadId)) continue;
      verifiedSessionVersions.set(workerId, ++verifiedVersionSeq);
      bumped = true;
    }
  }
  return bumped;
}

function emitPersistedSessionListChange(): void {
  const prev = persistedRemoteSessionIds;
  const next = new Set<string>();
  for (const ids of persistedSessionIdsByDevice.values()) {
    for (const id of ids) next.add(id);
  }
  const newlyPersisted: string[] = [];
  for (const id of next) {
    if (!prev.has(id)) newlyPersisted.push(id);
  }
  const changed = newlyPersisted.length > 0 || next.size !== prev.size;
  if (changed) {
    persistedRemoteSessionIds = next;
    for (const listener of persistedSessionListListeners) listener();
  }
  if (newlyPersisted.length > 0 && bumpDependentWorkersForLeads(newlyPersisted)) {
    emitVerifiedSessionChange(true);
  }
}

function emitVerifiedSessionChange(force = false): void {
  const next = new Set<string>();
  for (const ids of verifiedSessionIdsByDevice.values()) {
    for (const id of ids) next.add(id);
  }
  let prunedVersion = false;
  for (const id of [...verifiedSessionVersions.keys()]) {
    if (!next.has(id) && !hasKnownWorkerId(id)) {
      verifiedSessionVersions.delete(id);
      prunedVersion = true;
    }
  }
  if (
    !force &&
    !prunedVersion &&
    next.size === verifiedRemoteSessionIds.size &&
    [...next].every((id) => verifiedRemoteSessionIds.has(id))
  ) {
    return;
  }
  verifiedRemoteSessionIds = next;
  for (const listener of verifiedSessionListeners) listener();
}

function replacePersistedSessionList(
  devices: readonly CachedDeviceSessionsSnapshot[],
  switchIndexWorkerLeads?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): void {
  const newlyLinkedWorkers: Array<readonly [string, string]> = [];
  if (switchIndexWorkerLeads && typeof switchIndexWorkerLeads === 'object') {
    for (const [deviceId, leads] of Object.entries(switchIndexWorkerLeads)) {
      if (!deviceId || isScopedPeer(deviceId) || !leads || typeof leads !== 'object') continue;
      for (const [workerId, leadId] of Object.entries(leads)) {
        if (typeof leadId === 'string' && leadId.length > 0 && setWorkerLead(deviceId, workerId, leadId)) {
          newlyLinkedWorkers.push([workerId, leadId]);
        }
      }
    }
  }
  newlyLinkedWorkers.push(...seedWorkerLeadsFromDevices(devices, undefined, switchIndexWorkerLeads));
  persistedSessionIdsByDevice.clear();
  for (const device of devices) {
    if (!device.deviceId || isScopedPeer(device.deviceId)) continue;
    const ids = new Set<string>();
    for (const session of device.sessions) {
      if (typeof session?.id === 'string' && session.id.length > 0) ids.add(session.id);
    }
    if (ids.size > 0) persistedSessionIdsByDevice.set(device.deviceId, ids);
  }
  emitPersistedSessionListChange();
  if (newlyLinkedWorkers.length > 0 && verifiedRemoteSessionIds.size > 0) {
    let bumped = false;
    for (const [workerId, leadId] of newlyLinkedWorkers) {
      if (!verifiedRemoteSessionIds.has(leadId)) continue;
      verifiedSessionVersions.set(workerId, ++verifiedVersionSeq);
      bumped = true;
    }
    if (bumped) emitVerifiedSessionChange(true);
  }
}

function replacePersistedSessionIdsByDevice(
  byDevice: Readonly<Record<string, readonly string[]>>,
  devices?: readonly CachedDeviceSessionsSnapshot[],
): void {
  if (devices) seedWorkerLeadsFromDevices(devices, byDevice);
  persistedSessionIdsByDevice.clear();
  for (const [deviceId, rawIds] of Object.entries(byDevice)) {
    if (!deviceId || isScopedPeer(deviceId) || !Array.isArray(rawIds)) continue;
    const ids = new Set<string>();
    for (const id of rawIds) {
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
    if (ids.size > 0) persistedSessionIdsByDevice.set(deviceId, ids);
  }
  emitPersistedSessionListChange();
}

export function applySwitchIndexChanged(payload: MirrorCacheSwitchIndexChangedPayload): void {
  const trimmedDeviceId = typeof payload?.deviceId === 'string' ? payload.deviceId.trim() : '';
  if (!trimmedDeviceId || isScopedPeer(trimmedDeviceId)) return;
  if (payload.cleared === true) {
    const hadVerified = verifiedSessionIdsByDevice.delete(trimmedDeviceId);
    const hadWorkerLeads = workerLeadsByDevice.delete(trimmedDeviceId);
    if (hadVerified || hadWorkerLeads) emitVerifiedSessionChange();
    return;
  }
  let changed = false;
  let bumped = false;
  if (Array.isArray(payload.removedIds) && payload.removedIds.length > 0) {
    const ids = verifiedSessionIdsByDevice.get(trimmedDeviceId);
    const leads = workerLeadsByDevice.get(trimmedDeviceId);
    for (const rawId of payload.removedIds) {
      if (typeof rawId !== 'string' || !rawId) continue;
      if (ids?.delete(rawId)) changed = true;
      if (leads?.delete(rawId)) changed = true;
    }
    if (ids && ids.size === 0) verifiedSessionIdsByDevice.delete(trimmedDeviceId);
    if (leads && leads.size === 0) workerLeadsByDevice.delete(trimmedDeviceId);
  }
  if (payload.workerLeads && typeof payload.workerLeads === 'object') {
    for (const [workerId, leadId] of Object.entries(payload.workerLeads)) {
      if (!workerId) continue;
      const normalizedLeadId = typeof leadId === 'string' && leadId.length > 0 ? leadId : null;
      if (setWorkerLead(trimmedDeviceId, workerId, normalizedLeadId) && normalizedLeadId === null) {
        changed = true;
      }
    }
  }
  const readyLeadCandidates: string[] = [];
  if (Array.isArray(payload.upsertedIds) && payload.upsertedIds.length > 0) {
    const changedSet = new Set(
      Array.isArray(payload.changedIds)
        ? payload.changedIds.filter(
            (value): value is string => typeof value === 'string' && value.length > 0,
          )
        : [],
    );
    let ids = verifiedSessionIdsByDevice.get(trimmedDeviceId);
    for (const rawId of payload.upsertedIds) {
      if (typeof rawId !== 'string' || !rawId) continue;
      if (!ids) {
        ids = new Set<string>();
        verifiedSessionIdsByDevice.set(trimmedDeviceId, ids);
      }
      if (!ids.has(rawId)) {
        ids.add(rawId);
        verifiedSessionVersions.set(rawId, ++verifiedVersionSeq);
        readyLeadCandidates.push(rawId);
        changed = true;
        bumped = true;
      } else if (changedSet.has(rawId)) {
        verifiedSessionVersions.set(rawId, ++verifiedVersionSeq);
        readyLeadCandidates.push(rawId);
        bumped = true;
      }
    }
  }
  if (bumpDependentWorkersForLeads(readyLeadCandidates)) {
    bumped = true;
  }
  if (changed || bumped) emitVerifiedSessionChange(bumped);
}

function ensureSwitchIndexListener(): void {
  if (detachSwitchIndexListener) return;
  const unsubscribe = bridge()?.onSwitchIndexChanged?.(applySwitchIndexChanged);
  if (typeof unsubscribe === 'function') {
    detachSwitchIndexListener = unsubscribe;
  }
}

function releaseSwitchIndexListenerIfUnused(): void {
  if (verifiedSessionListeners.size > 0 || !detachSwitchIndexListener) return;
  const detach = detachSwitchIndexListener;
  detachSwitchIndexListener = null;
  detach();
}

export function noteVerifiedRemoteSessions(
  deviceId: string,
  sessions: ReadonlyArray<{ id?: unknown; status?: unknown }>,
  bumpRevision = false,
): void {
  const trimmedDeviceId = deviceId.trim();
  if (!trimmedDeviceId || isScopedPeer(trimmedDeviceId) || sessions.length === 0) return;
  let ids = verifiedSessionIdsByDevice.get(trimmedDeviceId);
  let changed = false;
  let bumped = false;
  for (const session of sessions) {
    if (typeof session?.id !== 'string' || !session.id) continue;
    if (session.status !== 'active' && session.status !== 'archived') continue;
    if (!ids) {
      ids = new Set<string>();
      verifiedSessionIdsByDevice.set(trimmedDeviceId, ids);
    }
    if (!ids.has(session.id)) {
      ids.add(session.id);
      verifiedSessionVersions.set(session.id, ++verifiedVersionSeq);
      changed = true;
      bumped = true;
    } else if (bumpRevision) {
      verifiedSessionVersions.set(session.id, ++verifiedVersionSeq);
      bumped = true;
    }
  }
  if (changed || bumped) emitVerifiedSessionChange(bumped);
}

export function removeVerifiedRemoteSession(deviceId: string, sessionId: string): void {
  const trimmedDeviceId = deviceId.trim();
  if (!trimmedDeviceId || !sessionId) return;
  const ids = verifiedSessionIdsByDevice.get(trimmedDeviceId);
  if (!ids || !ids.delete(sessionId)) return;
  if (ids.size === 0) verifiedSessionIdsByDevice.delete(trimmedDeviceId);
  emitVerifiedSessionChange();
}

export function isRemoteSessionPersistedInMirrorCache(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.length > 0 && persistedRemoteSessionIds.has(sessionId);
}

export function subscribePersistedSessionList(listener: () => void): () => void {
  persistedSessionListListeners.add(listener);
  return () => {
    persistedSessionListListeners.delete(listener);
  };
}

export function useIsRemoteSessionPersistedInMirrorCache(sessionId: string | null): boolean {
  return useSyncExternalStore(
    subscribePersistedSessionList,
    () => isRemoteSessionPersistedInMirrorCache(sessionId),
    () => false,
  );
}

export function isRemoteSessionVerifiedInSwitchIndex(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.length > 0 && verifiedRemoteSessionIds.has(sessionId);
}

export function subscribeVerifiedRemoteSessions(listener: () => void): () => void {
  verifiedSessionListeners.add(listener);
  ensureSwitchIndexListener();
  return () => {
    verifiedSessionListeners.delete(listener);
    releaseSwitchIndexListenerIfUnused();
  };
}

export function remoteSessionVerifiedVersion(sessionId: string | null | undefined): number {
  return typeof sessionId === 'string' && sessionId.length > 0
    ? (verifiedSessionVersions.get(sessionId) ?? 0)
    : 0;
}

export function useRemoteSessionVerifiedVersion(sessionId: string | null): number {
  return useSyncExternalStore(
    subscribeVerifiedRemoteSessions,
    () => remoteSessionVerifiedVersion(sessionId),
    () => 0,
  );
}

export function useIsRemoteSessionVerifiedInSwitchIndex(sessionId: string | null): boolean {
  return useSyncExternalStore(
    subscribeVerifiedRemoteSessions,
    () => isRemoteSessionVerifiedInSwitchIndex(sessionId),
    () => false,
  );
}

export function sessionListOwnerTokensReady(): boolean {
  return typeof knownSessionListOwnerToken === 'string'
    && typeof knownSessionListAccountCounter === 'number';
}

export async function readCachedSessionList(isActive?: () => boolean): Promise<CachedDeviceSessionsSnapshot[]> {
  const api = bridge();
  if (!api) return [];
  const ownerAtStart = getDataOwnerGeneration();
  const seqAtRead = sessionListWriteSeq;
  try {
    const result = await api.getSessionList();
    if (!isDataOwnerGenerationCurrent(ownerAtStart) || isActive?.() === false) return [];
    if (typeof result?.ownerToken === 'string' && result.ownerToken.length > 0) {
      knownSessionListOwnerToken = result.ownerToken;
    }
    if (
      typeof result?.accountCounter === 'number'
      && Number.isInteger(result.accountCounter)
      && result.accountCounter >= 0
    ) {
      knownSessionListAccountCounter = result.accountCounter;
    }
    if (!Array.isArray(result?.devices)) return [];
    const mapped = result.devices.map((device) => ({
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      projectAliases: device.projectAliases,
      sessions: (device.sessions ?? []) as unknown as Session[],
    }));
    if (seqAtRead === sessionListWriteSeq) {
      replacePersistedSessionList(mapped, result.switchIndexWorkerLeads);
    }
    return mapped;
  } catch (err) {
    log.debug('read cached session list failed', err);
    return [];
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingCollect: (() => readonly CachedDeviceSessionsSnapshot[]) | null = null;

export function scheduleSessionListPersist(
  collect: () => readonly CachedDeviceSessionsSnapshot[],
  debounceMs: number = SESSION_LIST_PERSIST_DEBOUNCE_MS,
): void {
  if (!bridge()) return;
  const ownerAtSchedule = getDataOwnerGeneration();
  pendingCollect = collect;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const fn = pendingCollect;
    pendingCollect = null;
    if (!fn) return;
    if (!isDataOwnerGenerationCurrent(ownerAtSchedule)) return;
    try {
      writeSessionListNow(fn(), knownSessionListOwnerToken, knownSessionListAccountCounter);
    } catch (err) {
      log.debug('collect session list snapshot failed', err);
    }
  }, debounceMs);
}

function writeSessionListNow(
  devices: readonly CachedDeviceSessionsSnapshot[],
  expectedOwnerToken?: string,
  expectedAccountCounter?: number,
): void {
  const api = bridge();
  if (!api) return;
  const ownerAtWrite = getDataOwnerGeneration();
  const seq = ++sessionListWriteSeq;
  void api
    .putSessionList(
      devices.map((device) => ({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        projectAliases: device.projectAliases,
        sessions: device.sessions as unknown as Record<string, unknown>[],
      })),
      expectedOwnerToken,
      expectedAccountCounter,
    )
    .then((result) => {
      if (seq !== sessionListWriteSeq || !isDataOwnerGenerationCurrent(ownerAtWrite)) return;
      if (!result || result.written !== true || !result.persistedSessionIdsByDevice) return;
      replacePersistedSessionIdsByDevice(result.persistedSessionIdsByDevice, devices);
    })
    .catch((err: unknown) => log.debug('persist session list failed', err));
}

export function clearCachedDevice(deviceId: string): void {
  const api = bridge();
  if (!api || !deviceId) return;
  if (persistedSessionIdsByDevice.delete(deviceId)) emitPersistedSessionListChange();
  const hadVerified = verifiedSessionIdsByDevice.delete(deviceId);
  const hadWorkerLeads = workerLeadsByDevice.delete(deviceId);
  if (hadVerified || hadWorkerLeads) emitVerifiedSessionChange(hadWorkerLeads);
  void api.clear(deviceId).catch((err: unknown) => log.debug('clear device cache failed', err));
}

export function cancelSessionListPersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingCollect = null;
}

export function clearMirrorCacheAccountState(): void {
  knownOwnerToken.clear();
  knownMainInvalidation.clear();
  knownAccountCounter.clear();
  knownSessionListOwnerToken = undefined;
  knownSessionListAccountCounter = undefined;
  sessionListWriteSeq += 1;
  persistedSessionIdsByDevice.clear();
  emitPersistedSessionListChange();
  verifiedSessionIdsByDevice.clear();
  workerLeadsByDevice.clear();
  emitVerifiedSessionChange();
  pendingProtectedRead.clear();
  pendingMessageClears.clear();
}

export const __testing = {
  writeSessionListNow,
  clearMirrorCacheAccountState,
};
