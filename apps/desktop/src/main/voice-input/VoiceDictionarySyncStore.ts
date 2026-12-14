import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_TOMBSTONE_TTL_MS,
  createDictionaryMap,
  createEmptySyncState,
  createHlcClock,
  dictionaryTermKey,
  findMaxHlc,
  VOICE_DICTIONARY_SYNC_VERSION,
  gcTombstones,
  isValidSyncState,
  materializeDictionary,
  mergeSyncStates,
  observeHlc,
  pruneWeakAutomaticCandidates,
  promoteEligibleDictionaryCandidates,
  reconcileFromLocalSnapshot,
  type HlcClock,
  type LocalDictionarySnapshot,
  type MaterializedDictionary,
  type DictionaryIncarnation,
  type DictionaryRecord,
  type DictionarySuppression,
  type MutationResult,
  type SyncAliasState,
  type VoiceDictionarySyncState,
} from '@cindy/voice-input-core';

import { createLogger } from '../logger.js';
import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';

const log = createLogger('voice-input:dictionary-sync');
const DATA_FILE_NAME = 'voice-dictionary-sync.v1.json';

interface StoredSyncData {
  version: 1;
  nodeId: string;
  clock: { wallMs: number; counter: number };
  state: VoiceDictionarySyncState;
  lastMaterializedKeys: string[];
  lostSidecarWithProjection?: boolean;
  incompatible?: boolean;
}

export class VoiceDictionarySyncStore {
  private data: StoredSyncData | null = null;
  private dataOwnerId: string | null = null;
  private pendingRecovery: LocalDictionarySnapshot | null = null;

  noteProjectionHasDictionary(): void {
    const current = this.load();
    if (current.lostSidecarWithProjection !== undefined) return;
    if (Object.keys(current.state.records).length > 0) {
      this.data = { ...current, lostSidecarWithProjection: false };
      return;
    }
    this.data = { ...current, lostSidecarWithProjection: true };
  }

  isIncompatible(): boolean {
    return this.load().incompatible === true;
  }

  getNodeId(): string {
    return this.load().nodeId;
  }

  getState(): VoiceDictionarySyncState {
    return this.load().state;
  }

  materialize(): MaterializedDictionary {
    return materializeDictionary(this.load().state);
  }

  mutate(
    apply: (state: VoiceDictionarySyncState, clock: HlcClock) => MutationResult,
  ): MaterializedDictionary | null {
    const current = this.load();
    if (current.incompatible) throw new VoiceDictionarySyncUnavailableError();
    this.flushPendingRecovery('local-edit');
    const base = this.load();
    const result = apply(base.state, this.readClock(base));
    if (!result.changed) return null;
    return this.commit(result.state, result.clock);
  }

  mergeRemote(remote: unknown): MaterializedDictionary | null {
    const current = this.load();
    if (current.incompatible) return null;
    const isUsableFrame = isValidSyncState(remote);
    const remoteState = isUsableFrame ? (remote as VoiceDictionarySyncState) : createEmptySyncState();
    const merged = mergeSyncStates(current.state, remoteState);
    if (isSameState(merged, current.state)) {
      return isUsableFrame ? this.flushPendingRecovery('merged') : null;
    }
    const maxRemote = findMaxHlc(remoteState);
    const clock = maxRemote
      ? observeHlc(this.readClock(current), maxRemote, Date.now())
      : this.readClock(current);
    const materialized = this.commit(merged, clock);
    return this.flushPendingRecovery('merged') ?? materialized;
  }

  reconcile(
    snapshot: LocalDictionarySnapshot,
    options?: { syncEnabled?: boolean },
  ): MaterializedDictionary | null {
    const current = this.load();
    if (current.lostSidecarWithProjection && options?.syncEnabled !== false) {
      this.pendingRecovery = snapshot;
      log.info('deferred dictionary recovery until peer state is merged', {
        entries: snapshot.entries.length,
      });
      return null;
    }
    return this.reconcileNow(snapshot, { recovery: current.lostSidecarWithProjection === true });
  }

  flushPendingRecovery(reason: 'merged' | 'local-edit'): MaterializedDictionary | null {
    this.load();
    const snapshot = this.pendingRecovery;
    if (!snapshot) return null;
    log.info('applying deferred dictionary recovery', { reason, entries: snapshot.entries.length });
    let materialized: MaterializedDictionary | null;
    try {
      materialized = this.reconcileNow(snapshot, { recovery: true });
    } catch (error) {
      throw error;
    }
    this.pendingRecovery = null;
    return materialized;
  }

  hasPendingRecovery(): boolean {
    this.load();
    return this.pendingRecovery !== null;
  }

  private reconcileNow(
    snapshot: LocalDictionarySnapshot,
    options: { recovery: boolean },
  ): MaterializedDictionary | null {
    const current = this.load();
    const result = reconcileFromLocalSnapshot(current.state, this.readClock(current), {
      snapshot: options.recovery ? stripCountsFromSnapshot(snapshot) : snapshot,
      lastMaterializedKeys: current.lastMaterializedKeys,
      nowMs: Date.now(),
      allowTombstonedRevival: !options.recovery,
    });
    if (!result.changed) return null;
    log.info('reclaimed dictionary edits made by an older client', {
      entries: snapshot.entries.length,
    });
    return this.commit(result.state, result.clock);
  }

  rollbackTo(snapshot: SyncRollbackPoint): void {
    const current = this.load();
    this.persist({
      ...current,
      state: snapshot.state,
      clock: { wallMs: snapshot.clock.wallMs, counter: snapshot.clock.counter },
      lastMaterializedKeys: snapshot.lastMaterializedKeys,
    });
  }

  snapshotForRollback(): SyncRollbackPoint {
    const current = this.load();
    return {
      state: current.state,
      clock: this.readClock(current),
      lastMaterializedKeys: current.lastMaterializedKeys,
    };
  }

  markMaterialized(materialized: MaterializedDictionary): void {
    const current = this.load();
    const keys = materialized.entries.map((entry) => dictionaryTermKey(entry.text));
    if (sameKeys(keys, current.lastMaterializedKeys)) return;
    this.persist({ ...current, lastMaterializedKeys: keys });
  }

  collectGarbage(): void {
    const current = this.load();
    const nowMs = Date.now();
    const collected = gcTombstones(current.state, { nowMs, ttlMs: DEFAULT_TOMBSTONE_TTL_MS });
    const pruned = pruneWeakAutomaticCandidates(collected, this.readClock(current), { nowMs });
    if (pruned.state === current.state) return;
    if (pruned.changed) log.info('pruned weak automatic candidates over the authoritative cap');
    this.persist({
      ...current,
      state: pruned.state,
      clock: { wallMs: pruned.clock.wallMs, counter: pruned.clock.counter },
    });
  }

  private commit(state: VoiceDictionarySyncState, clock: HlcClock): MaterializedDictionary {
    const current = this.load();
    this.persist({
      ...current,
      state,
      clock: { wallMs: clock.wallMs, counter: clock.counter },
    });
    return materializeDictionary(this.data?.state ?? state);
  }

  private mergeWithOnDiskState(next: StoredSyncData, filePath: string): StoredSyncData {
    let onDisk: StoredSyncData;
    try {
      onDisk = normalizeStoredData(JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown);
    } catch {
      return next;
    }
    if (onDisk.incompatible) return next;
    const mergedState = mergeSyncStates(next.state, onDisk.state);
    if (isSameState(mergedState, next.state)) return next;
    log.info('merged concurrent dictionary state from disk before persisting');
    const maxOnDisk = findMaxHlc(onDisk.state);
    const clock = maxOnDisk
      ? observeHlc(this.readClock(next), maxOnDisk, Date.now())
      : this.readClock(next);
    return {
      ...next,
      state: mergedState,
      clock: { wallMs: clock.wallMs, counter: clock.counter },
    };
  }

  private readClock(data: StoredSyncData): HlcClock {
    return { wallMs: data.clock.wallMs, counter: data.clock.counter, nodeId: data.nodeId };
  }

  private load(): StoredSyncData {
    const ownerId = getActiveAppSession().dataOwnerId;
    if (this.data && this.dataOwnerId !== ownerId) {
      this.data = null;
      this.pendingRecovery = null;
    }
    this.dataOwnerId = ownerId;
    if (this.data) return this.data;

    const filePath = getDataFilePath();
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
      this.data = normalizeStoredData(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('dictionary sync state read failed, starting fresh', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.data = createInitialData();
    }
    if (!this.data.incompatible) {
      const promoted = promoteEligibleDictionaryCandidates(this.data.state, this.readClock(this.data), Date.now());
      if (promoted.changed) this.persist({
        ...this.data,
        state: promoted.state,
        clock: { wallMs: promoted.clock.wallMs, counter: promoted.clock.counter },
      });
    }
    return this.data;
  }

  private persist(next: StoredSyncData): void {
    if (next.incompatible || this.data?.incompatible) return;
    const filePath = getDataFilePath();
    const combined = this.mergeWithOnDiskState(next, filePath);
    const promoted = promoteEligibleDictionaryCandidates(combined.state, this.readClock(combined), Date.now());
    const merged = promoted.changed ? {
      ...combined,
      state: promoted.state,
      clock: { wallMs: promoted.clock.wallMs, counter: promoted.clock.counter },
    } : combined;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(toPersistedShape(merged)), 'utf-8');
      fs.renameSync(tmp, filePath);
    } catch (error) {
      log.warn('dictionary sync state write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      this.data = merged;
      throw new VoiceDictionarySyncWriteError(error);
    }
    this.data = merged;
  }
}

export interface SyncRollbackPoint {
  state: VoiceDictionarySyncState;
  clock: HlcClock;
  lastMaterializedKeys: string[];
}

function toPersistedShape(data: StoredSyncData): Record<string, unknown> {
  return {
    version: data.version,
    nodeId: data.nodeId,
    clock: data.clock,
    state: data.state,
    lastMaterializedKeys: data.lastMaterializedKeys,
  };
}

export class VoiceDictionarySyncUnavailableError extends Error {
  constructor() {
    super('dictionary sync state was written by a newer client');
    this.name = 'VoiceDictionarySyncUnavailableError';
  }
}

export class VoiceDictionarySyncWriteError extends Error {
  constructor(cause: unknown) {
    super(`dictionary sync state write failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'VoiceDictionarySyncWriteError';
  }
}

export const voiceDictionarySyncStore = new VoiceDictionarySyncStore();

function createInitialData(): StoredSyncData {
  const clock = createHlcClock(randomUUID(), Date.now());
  return {
    version: 1,
    nodeId: clock.nodeId,
    clock: { wallMs: clock.wallMs, counter: clock.counter },
    state: createEmptySyncState(),
    lastMaterializedKeys: [],
  };
}

const STORED_SYNC_DATA_VERSION = 1;

function normalizeStoredData(raw: unknown): StoredSyncData {
  if (!raw || typeof raw !== 'object') return createInitialData();
  const candidate = raw as Partial<StoredSyncData>;
  const nodeId = typeof candidate.nodeId === 'string' && candidate.nodeId.trim()
    ? candidate.nodeId.trim()
    : randomUUID();
  const incompatible = isNewerVersion(candidate.state) || isNewerStoredVersion(candidate.version);
  const state = normalizeState(candidate.state);
  return {
    version: STORED_SYNC_DATA_VERSION,
    incompatible,
    nodeId,
    clock: {
      wallMs: readNonNegative(candidate.clock?.wallMs),
      counter: readNonNegative(candidate.clock?.counter),
    },
    state,
    lastMaterializedKeys: Array.isArray(candidate.lastMaterializedKeys)
      ? candidate.lastMaterializedKeys.filter((key): key is string => typeof key === 'string')
      : [],
  };
}

function isNewerStoredVersion(version: unknown): boolean {
  return typeof version === 'number' && version > STORED_SYNC_DATA_VERSION;
}

function isNewerVersion(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const version = (raw as { version?: unknown }).version;
  return typeof version === 'number' && version > VOICE_DICTIONARY_SYNC_VERSION;
}

function normalizeState(raw: unknown): VoiceDictionarySyncState {
  return isValidSyncState(raw) ? adoptDictionaryMaps(raw) : createEmptySyncState();
}

function adoptDictionaryMaps(state: VoiceDictionarySyncState): VoiceDictionarySyncState {
  const records = createDictionaryMap<DictionaryRecord>();
  for (const [key, record] of Object.entries(state.records)) {
    const incarnations = createDictionaryMap<DictionaryIncarnation>();
    for (const [tag, incarnation] of Object.entries(record.incarnations)) {
      const aliases = createDictionaryMap<SyncAliasState>();
      for (const [aliasKey, alias] of Object.entries(incarnation.aliases)) {
        aliases[aliasKey] = { ...alias, counters: adoptCounters(alias.counters) };
      }
      incarnations[tag] = {
        ...incarnation,
        counters: adoptCounters(incarnation.counters),
        aliases,
      };
    }
    const tombstones = createDictionaryMap<string>();
    for (const [tag, stamp] of Object.entries(record.tombstones)) tombstones[tag] = stamp;
    records[key] = { incarnations, tombstones };
  }
  const suppressed = createDictionaryMap<DictionarySuppression>();
  for (const [key, value] of Object.entries(state.suppressed)) suppressed[key] = { ...value };
  const adopted: VoiceDictionarySyncState = { version: state.version, records, suppressed };
  if (state.mutationVector !== undefined) {
    adopted.mutationVector = createDictionaryMap<string>();
    for (const [nodeId, stamp] of Object.entries(state.mutationVector)) adopted.mutationVector[nodeId] = stamp;
  }
  return adopted;
}

function adoptCounters(counters: Record<string, number>): Record<string, number> {
  const adopted = createDictionaryMap<number>();
  for (const [nodeId, value] of Object.entries(counters)) adopted[nodeId] = value;
  return adopted;
}

function stripCountsFromSnapshot(snapshot: LocalDictionarySnapshot): LocalDictionarySnapshot {
  return {
    entries: snapshot.entries.map((entry) => ({ text: entry.text, source: entry.source })),
    suppressedTexts: snapshot.suppressedTexts,
    candidates: snapshot.candidates?.map((candidate) => ({ text: candidate.text })),
  };
}

function readNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function sameKeys(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function isSameState(a: VoiceDictionarySyncState, b: VoiceDictionarySyncState): boolean {
  return a === b || isDeepStrictEqual(a, b);
}

function getDataFilePath(): string {
  const ownerId = getActiveAppSession().dataOwnerId;
  return ownerId ? ownerScopedUserDataPath(DATA_FILE_NAME) : path.join(app.getPath('userData'), DATA_FILE_NAME);
}
