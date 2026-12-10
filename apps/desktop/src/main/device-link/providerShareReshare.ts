import { randomUUID } from 'node:crypto';

import {
  REMOTE_AGENT_RELAY_KEY_PATTERN,
  REMOTE_AGENT_RESHARE_STATES,
  parseProviderSharePeer,
  type RemoteAgentReshareBatch,
  type RemoteAgentReshareEntry,
  type RemoteAgentReshareResult,
  type RemoteAgentReshareState,
} from '@cindy/device-link';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { providerShareGuestAccess } from './providerShareHost.js';

const log = createLogger('provider-share:reshare');

export interface ProviderShareResharePeer {
  shareId: string;
  memberId: string;
  deviceId: string;
}

export interface ProviderShareReshareRecord extends ProviderShareResharePeer {
  id: string;
  key: string;
  name: string;
  avatar: string | null;
  state: RemoteAgentReshareState;
  requestedAt: number;
  decidedAt?: number;
}

interface ReshareFile {
  records: ProviderShareReshareRecord[];
}

const RESHARE_STORE_MAX_BYTES = 4 * 1024 * 1024;
const RESHARE_BATCH_TTL_MS = 10 * 60_000;
const RESHARE_BATCH_MEMORY_BUDGET_BYTES = 16 * 1024 * 1024;
const RESHARE_BATCH_METADATA_BYTES = 512;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const RECORD_ID = /^[0-9a-f-]{36}$/;

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
  return trimmed && trimmed.length <= max && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : null;
}

function avatar(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function normalizeRecord(raw: unknown): ProviderShareReshareRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const name = text(value.name, 128);
  if (
    typeof value.id !== 'string' || !RECORD_ID.test(value.id)
    || typeof value.shareId !== 'string' || !ID_PATTERN.test(value.shareId)
    || typeof value.memberId !== 'string' || !ID_PATTERN.test(value.memberId)
    || typeof value.deviceId !== 'string' || !ID_PATTERN.test(value.deviceId)
    || typeof value.key !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.key)
    || !name
    || !(REMOTE_AGENT_RESHARE_STATES as readonly unknown[]).includes(value.state)
    || typeof value.requestedAt !== 'number' || !Number.isFinite(value.requestedAt)
  ) return null;
  return {
    id: value.id,
    shareId: value.shareId,
    memberId: value.memberId,
    deviceId: value.deviceId,
    key: value.key,
    name,
    avatar: avatar(value.avatar),
    state: value.state as RemoteAgentReshareState,
    requestedAt: value.requestedAt,
    ...(typeof value.decidedAt === 'number' && Number.isFinite(value.decidedAt) ? { decidedAt: value.decidedAt } : {}),
  };
}

function normalize(raw: unknown): ReshareFile {
  const source = (raw as Partial<ReshareFile> | null)?.records;
  if (!Array.isArray(source)) return { records: [] };
  const records: ProviderShareReshareRecord[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const record = normalizeRecord(entry);
    if (!record) continue;
    const scope = `${scopeOf(record)}\0${record.key}`;
    if (seen.has(record.id) || seen.has(scope)) continue;
    seen.add(record.id);
    seen.add(scope);
    records.push(record);
  }
  return { records };
}

function scopeOf(peer: ProviderShareResharePeer): string {
  return `${peer.shareId}\0${peer.memberId}\0${peer.deviceId}`;
}

function samePeer(record: ProviderShareResharePeer, peer: ProviderShareResharePeer): boolean {
  return record.shareId === peer.shareId && record.memberId === peer.memberId && record.deviceId === peer.deviceId;
}

const store = createOverrideSettingsFile<ReshareFile>({
  filePath: () => ownerScopedUserDataPath('provider-share-reshare.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { records: [] },
  normalize,
  log,
  label: 'provider-share-reshare',
  maxBytes: RESHARE_STORE_MAX_BYTES,
  logLoadedValue: false,
});

function read(): ProviderShareReshareRecord[] {
  store.invalidateIfChanged();
  return store.read().records;
}

export interface ProviderShareReshareSyncResult {
  result: RemoteAgentReshareResult;
  added: ProviderShareReshareRecord[];
  droppedApproved: ProviderShareReshareRecord[];
  changed: boolean;
}

export async function syncProviderShareReshare(
  peer: ProviderShareResharePeer,
  entries: readonly RemoteAgentReshareEntry[],
  now = Date.now(),
): Promise<ProviderShareReshareSyncResult> {
  const added: ProviderShareReshareRecord[] = [];
  const droppedApproved: ProviderShareReshareRecord[] = [];
  let changed = false;
  const next = await store.updateAtomic(({ value }) => {
    const wanted = new Map(entries.map((entry) => [entry.key, entry]));
    const records: ProviderShareReshareRecord[] = [];
    for (const record of value.records) {
      if (!samePeer(record, peer)) {
        records.push(record);
        continue;
      }
      const entry = wanted.get(record.key);
      if (!entry) {
        changed = true;
        if (record.state === 'approved') droppedApproved.push(record);
        continue;
      }
      wanted.delete(record.key);
      const nextRecord = { ...record, name: entry.name, avatar: entry.avatar ?? null };
      if (nextRecord.name !== record.name || nextRecord.avatar !== record.avatar) changed = true;
      records.push(nextRecord);
    }
    for (const entry of wanted.values()) {
      const record: ProviderShareReshareRecord = {
        id: randomUUID(),
        ...peer,
        key: entry.key,
        name: entry.name,
        avatar: entry.avatar ?? null,
        state: 'pending',
        requestedAt: now,
      };
      added.push(record);
      changed = true;
      records.push(record);
    }
    return { records };
  });
  const states = new Map(next.records.filter((record) => samePeer(record, peer)).map((record) => [record.key, record.state]));
  return {
    result: {
      entries: entries.flatMap((entry) => {
        const state = states.get(entry.key);
        return state ? [{ key: entry.key, state }] : [];
      }),
    },
    added,
    droppedApproved,
    changed,
  };
}

export function isProviderShareReshareApproved(peer: ProviderShareResharePeer, key: string | undefined): boolean {
  if (!key) return false;
  return read().some((record) => samePeer(record, peer) && record.key === key && record.state === 'approved');
}

export async function decideProviderShareReshare(
  id: string,
  decision: 'approve' | 'reject',
  now = Date.now(),
  assertCurrent: () => void = () => undefined,
): Promise<{ record: ProviderShareReshareRecord; previous: RemoteAgentReshareState } | null> {
  assertCurrent();
  let changed: { record: ProviderShareReshareRecord; previous: RemoteAgentReshareState } | null = null;
  await store.updateAtomic(({ value }) => {
    assertCurrent();
    return {
      records: value.records.map((record) => {
        if (record.id !== id) return record;
        const next: ProviderShareReshareRecord = {
          ...record,
          state: decision === 'approve' ? 'approved' : 'rejected',
          decidedAt: now,
        };
        changed = { record: next, previous: record.state };
        return next;
      }),
    };
  });
  return changed;
}

export function listProviderShareReshares(): readonly ProviderShareReshareRecord[] {
  return read();
}

export async function pruneProviderShareReshares(
  match: (record: ProviderShareReshareRecord) => boolean,
): Promise<ProviderShareReshareRecord[]> {
  if (!read().some(match)) return [];
  const removed: ProviderShareReshareRecord[] = [];
  await store.updateAtomic(({ value }) => ({
    records: value.records.filter((record) => {
      if (!match(record)) return true;
      removed.push(record);
      return false;
    }),
  }));
  return removed;
}

export interface ProviderShareReshareEvents {
  requested(records: readonly ProviderShareReshareRecord[]): void;
  changed(): void;
  revoked(records: readonly ProviderShareReshareRecord[]): void;
}

let events: ProviderShareReshareEvents | null = null;

interface PendingReshareBatch {
  batch: RemoteAgentReshareBatch;
  chunks: Map<number, RemoteAgentReshareEntry[]>;
  bytes: number;
  touchedAt: number;
}

const pendingBatches = new Map<string, PendingReshareBatch>();
const completedBatches = new Map<string, { batch: RemoteAgentReshareBatch; touchedAt: number }>();
const reshareLocks = new Map<string, Promise<void>>();
let pendingBatchBytes = 0;

function entriesBytes(entries: readonly RemoteAgentReshareEntry[]): number {
  return Buffer.byteLength(JSON.stringify(entries), 'utf8');
}

function removePendingBatch(batchKey: string): void {
  const pending = pendingBatches.get(batchKey);
  if (!pending) return;
  pendingBatches.delete(batchKey);
  pendingBatchBytes -= pending.bytes + RESHARE_BATCH_METADATA_BYTES;
}

function pruneBatchState(now: number): void {
  for (const [batchKey, pending] of pendingBatches) {
    if (now - pending.touchedAt > RESHARE_BATCH_TTL_MS) removePendingBatch(batchKey);
  }
  for (const [batchKey, completed] of completedBatches) {
    if (now - completed.touchedAt > RESHARE_BATCH_TTL_MS) completedBatches.delete(batchKey);
  }
}

function sameEntries(left: readonly RemoteAgentReshareEntry[], right: readonly RemoteAgentReshareEntry[]): boolean {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index];
    return !!other && entry.key === other.key && entry.name === other.name && entry.avatar === other.avatar;
  });
}

function provisionalStates(
  peer: ProviderShareResharePeer,
  entries: readonly RemoteAgentReshareEntry[],
): RemoteAgentReshareResult['entries'] {
  const states = new Map(read().filter((record) => samePeer(record, peer)).map((record) => [record.key, record.state]));
  return entries.map((entry) => ({ key: entry.key, state: states.get(entry.key) ?? 'pending' }));
}

export function setProviderShareReshareEvents(next: ProviderShareReshareEvents | null): void {
  events = next;
  if (!next) {
    pendingBatches.clear();
    completedBatches.clear();
    pendingBatchBytes = 0;
  }
}

export function providerShareResharePeerOf(controller: string): ProviderShareResharePeer | null {
  const peer = parseProviderSharePeer(controller);
  return peer?.role === 'guest' ? { shareId: peer.shareId, memberId: peer.memberId, deviceId: peer.deviceId } : null;
}

async function handleProviderShareReshareNow(
  controller: string,
  entries: readonly RemoteAgentReshareEntry[],
  batch?: RemoteAgentReshareBatch,
): Promise<RemoteAgentReshareResult> {
  const peer = providerShareResharePeerOf(controller);
  if (!peer || !providerShareGuestAccess(controller)) throw new Error('[REMOTE_AGENT_INVALID] reshare is only for shared users');
  if (batch) {
    const batchKey = scopeOf(peer);
    const now = Date.now();
    pruneBatchState(now);
    const completed = completedBatches.get(batchKey);
    if (completed && completed.batch.id === batch.id && completed.batch.count === batch.count) {
      return { entries: provisionalStates(peer, entries), batch: { ...batch, complete: true } };
    }
    const previous = pendingBatches.get(batchKey);
    const expired = previous && now - previous.touchedAt > RESHARE_BATCH_TTL_MS;
    if (!previous || expired || previous.batch.id !== batch.id || previous.batch.count !== batch.count) {
      if (previous) removePendingBatch(batchKey);
      const firstChunkBytes = entriesBytes(entries);
      if (pendingBatchBytes + RESHARE_BATCH_METADATA_BYTES + firstChunkBytes > RESHARE_BATCH_MEMORY_BUDGET_BYTES) {
        throw new Error('[REMOTE_AGENT_BUSY] reshare batch memory budget exceeded');
      }
      pendingBatches.set(batchKey, { batch, chunks: new Map(), bytes: 0, touchedAt: now });
      pendingBatchBytes += RESHARE_BATCH_METADATA_BYTES;
    }
    const pending = pendingBatches.get(batchKey)!;
    pending.touchedAt = now;
    const existing = pending.chunks.get(batch.index);
    if (existing) {
      if (!sameEntries(existing, entries)) throw new Error('[REMOTE_AGENT_INVALID] conflicting duplicate reshare batch chunk');
    } else {
      const chunk = [...entries];
      const chunkBytes = entriesBytes(chunk);
      if (pendingBatchBytes + chunkBytes > RESHARE_BATCH_MEMORY_BUDGET_BYTES) {
        throw new Error('[REMOTE_AGENT_BUSY] reshare batch memory budget exceeded');
      }
      pending.chunks.set(batch.index, chunk);
      pending.bytes += chunkBytes;
      pendingBatchBytes += chunkBytes;
    }
    if (pending.chunks.size < pending.batch.count) {
      return { entries: provisionalStates(peer, entries), batch: { ...batch, complete: false } };
    }
    const allEntries: RemoteAgentReshareEntry[] = [];
    for (let index = 0; index < pending.batch.count; index += 1) {
      const chunk = pending.chunks.get(index);
      if (!chunk) return { entries: provisionalStates(peer, entries), batch: { ...batch, complete: false } };
      allEntries.push(...chunk);
    }
    if (new Set(allEntries.map((entry) => entry.key)).size !== allEntries.length) {
      removePendingBatch(batchKey);
      throw new Error('[REMOTE_AGENT_INVALID] duplicate reshare key across batch');
    }
    const synced = await syncProviderShareReshare(peer, allEntries);
    removePendingBatch(batchKey);
    completedBatches.set(batchKey, { batch, touchedAt: now });
    if (synced.droppedApproved.length > 0) events?.revoked(synced.droppedApproved);
    if (synced.added.length > 0) events?.requested(synced.added);
    else if (synced.changed) events?.changed();
    const states = new Map(synced.result.entries.map((entry) => [entry.key, entry.state]));
    return {
      entries: entries.flatMap((entry) => {
        const state = states.get(entry.key);
        return state ? [{ key: entry.key, state }] : [];
      }),
      batch: { ...batch, complete: true },
    };
  }
  const synced = await syncProviderShareReshare(peer, entries);
  if (synced.droppedApproved.length > 0) events?.revoked(synced.droppedApproved);
  if (synced.added.length > 0) events?.requested(synced.added);
  else if (synced.changed) events?.changed();
  return synced.result;
}

export function handleProviderShareReshare(
  controller: string,
  entries: readonly RemoteAgentReshareEntry[],
  batch?: RemoteAgentReshareBatch,
): Promise<RemoteAgentReshareResult> {
  const peer = providerShareResharePeerOf(controller);
  if (!peer || !providerShareGuestAccess(controller)) {
    return Promise.reject(new Error('[REMOTE_AGENT_INVALID] reshare is only for shared users'));
  }
  const batchKey = scopeOf(peer);
  const previous = reshareLocks.get(batchKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  reshareLocks.set(batchKey, current);
  const run = previous.then(() => handleProviderShareReshareNow(controller, entries, batch));
  return run.finally(() => {
    release();
    if (reshareLocks.get(batchKey) === current) reshareLocks.delete(batchKey);
  });
}

export function providerShareReshareAllows(controller: string, key: string | undefined): boolean {
  const peer = providerShareResharePeerOf(controller);
  return !!peer && isProviderShareReshareApproved(peer, key);
}

export const __testing = { normalize };
