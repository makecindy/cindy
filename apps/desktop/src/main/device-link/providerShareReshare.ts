import {
  parseProviderSharePeer,
  type RemoteAgentReshareBatch,
  type RemoteAgentReshareEntry,
  type RemoteAgentReshareResult,
} from '@cindy/device-link';

import { providerShareGuestAccess } from './providerShareHost.js';
import {
  isProviderShareReshareApproved,
  normalizeProviderShareReshareFile,
  providerShareReshareScopeOf as scopeOf,
  readProviderShareReshares as read,
  sameProviderShareResharePeer as samePeer,
  syncProviderShareReshare,
  type ProviderShareResharePeer,
  type ProviderShareReshareRecord,
} from './providerShareReshareStore.js';

export {
  decideProviderShareReshare,
  isProviderShareReshareApproved,
  listProviderShareReshares,
  pruneProviderShareReshares,
  syncProviderShareReshare,
  type ProviderShareResharePeer,
  type ProviderShareReshareRecord,
  type ProviderShareReshareSyncResult,
} from './providerShareReshareStore.js';

const RESHARE_BATCH_TTL_MS = 10 * 60_000;
const RESHARE_BATCH_MEMORY_BUDGET_BYTES = 16 * 1024 * 1024;
const RESHARE_BATCH_METADATA_BYTES = 512;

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

export const __testing = { normalize: normalizeProviderShareReshareFile };
