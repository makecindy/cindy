import {
  parseProviderSharePeer,
  type RemoteAgentReshareBatch,
  type RemoteAgentReshareEntry,
  type RemoteAgentReshareResult,
} from '@cindy/device-link';

import type {
  ProviderShareResharePeer, ProviderShareReshareRecord, ProviderShareReshareSyncResult,
} from './providerShareReshareStore.js';

const RESHARE_BATCH_TTL_MS = 10 * 60_000;
const RESHARE_BATCH_MEMORY_BUDGET_BYTES = 16 * 1024 * 1024;
const RESHARE_BATCH_METADATA_BYTES = 512;

export interface ProviderShareReshareEvents {
  requested(records: readonly ProviderShareReshareRecord[]): void;
  changed(): void;
  revoked(records: readonly ProviderShareReshareRecord[]): void;
}

interface PendingReshareBatch {
  check(): void;
  batch: RemoteAgentReshareBatch;
  chunks: Map<number, RemoteAgentReshareEntry[]>;
  bytes: number;
  touchedAt: number;
}

export function providerShareResharePeerOf(controller: string): ProviderShareResharePeer | null {
  const peer = parseProviderSharePeer(controller);
  return peer?.role === 'guest' ? { shareId: peer.shareId, memberId: peer.memberId, deviceId: peer.deviceId } : null;
}

export function providerShareReshareScopeOf(peer: ProviderShareResharePeer): string {
  return `${peer.shareId}\0${peer.memberId}\0${peer.deviceId}`;
}

export function sameProviderShareResharePeer(record: ProviderShareResharePeer, peer: ProviderShareResharePeer): boolean {
  return record.shareId === peer.shareId && record.memberId === peer.memberId && record.deviceId === peer.deviceId;
}

export interface ReshareOperation {
  revision: number;
  check(): void;
  confirm(): void;
  read(): readonly ProviderShareReshareRecord[];
  sync(peer: ProviderShareResharePeer, entries: readonly RemoteAgentReshareEntry[]): Promise<ProviderShareReshareSyncResult>;
  retry?(peer: ProviderShareResharePeer): void;
  blocked?(peer: ProviderShareResharePeer): ReadonlySet<string>;
  published(result: ProviderShareReshareSyncResult): void;
}

export function createProviderShareReshareSync(capture: (controller: string) => ReshareOperation) {
  const pendingBatches = new Map<string, PendingReshareBatch>();
  const completedBatches = new Map<string, { batch: RemoteAgentReshareBatch; touchedAt: number; check(): void }>();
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

  function valid(batch: { check(): void }) {
    try { batch.check(); return true; }
    catch { return false; }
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
    op: ReshareOperation, peer: ProviderShareResharePeer,
    entries: readonly RemoteAgentReshareEntry[],
  ): RemoteAgentReshareResult['entries'] {
    const states = new Map(op.read().filter((record) => sameProviderShareResharePeer(record, peer)).map((record) => [record.key, record.state]));
    return entries.map((entry) => ({ key: entry.key, state: states.get(entry.key) ?? 'pending' }));
  }

  let activeRevision: number | undefined;

  function clear() {
    pendingBatches.clear();
    completedBatches.clear();
    pendingBatchBytes = 0;
  }

  async function apply(
    op: ReshareOperation, peer: ProviderShareResharePeer, entries: readonly RemoteAgentReshareEntry[],
    batch?: RemoteAgentReshareBatch,
  ): Promise<RemoteAgentReshareResult> {
    op.check();
    if (op.retry) {
      op.retry(peer);
      op.check();
    }
    if (activeRevision !== op.revision) {
      clear();
      activeRevision = op.revision;
    }
    if (batch) {
      const batchKey = providerShareReshareScopeOf(peer);
      const now = Date.now();
      pruneBatchState(now);
      const completed = completedBatches.get(batchKey);
      if (completed && !valid(completed)) completedBatches.delete(batchKey);
      else if (completed && completed.batch.id === batch.id && completed.batch.count === batch.count) {
        return { entries: provisionalStates(op, peer, entries), batch: { ...batch, complete: true } };
      }
      const previous = pendingBatches.get(batchKey);
      const expired = previous && now - previous.touchedAt > RESHARE_BATCH_TTL_MS;
      if (!previous || expired || !valid(previous) || previous.batch.id !== batch.id || previous.batch.count !== batch.count) {
        if (previous) removePendingBatch(batchKey);
        const firstChunkBytes = entriesBytes(entries);
        if (pendingBatchBytes + RESHARE_BATCH_METADATA_BYTES + firstChunkBytes > RESHARE_BATCH_MEMORY_BUDGET_BYTES) {
          throw new Error('[REMOTE_AGENT_BUSY] reshare batch memory budget exceeded');
        }
        pendingBatches.set(batchKey, { batch, check: op.check, chunks: new Map(), bytes: 0, touchedAt: now });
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
        return { entries: provisionalStates(op, peer, entries), batch: { ...batch, complete: false } };
      }
      const allEntries: RemoteAgentReshareEntry[] = [];
      for (let index = 0; index < pending.batch.count; index += 1) {
        const chunk = pending.chunks.get(index);
        if (!chunk) return { entries: provisionalStates(op, peer, entries), batch: { ...batch, complete: false } };
        allEntries.push(...chunk);
      }
      if (new Set(allEntries.map((entry) => entry.key)).size !== allEntries.length) {
        removePendingBatch(batchKey);
        throw new Error('[REMOTE_AGENT_INVALID] duplicate reshare key across batch');
      }
      const synced = await op.sync(peer, allEntries);
      op.published(synced);
      op.confirm();
      removePendingBatch(batchKey);
      completedBatches.set(batchKey, { batch, touchedAt: now, check: op.check });
      const states = new Map(synced.result.entries.map((entry) => [entry.key, entry.state]));
      return {
        entries: entries.flatMap((entry) => {
          const state = states.get(entry.key);
          return state ? [{ key: entry.key, state }] : [];
        }),
        batch: { ...batch, complete: true },
      };
    }
    const scope = providerShareReshareScopeOf(peer);
    removePendingBatch(scope);
    completedBatches.delete(scope);
    const synced = await op.sync(peer, entries);
    op.published(synced);
    return synced.result;
  }

  async function sync(controller: string, input: readonly RemoteAgentReshareEntry[], batch?: RemoteAgentReshareBatch) {
    const peer = providerShareResharePeerOf(controller);
    if (!peer) throw new Error('[REMOTE_AGENT_INVALID] reshare is only for shared users');
    const op = capture(controller);
    op.check();
    const entries = input.map(entry => ({ ...entry }));
    const snapshot = batch && { ...batch };
    const key = providerShareReshareScopeOf(peer);
    const previous = reshareLocks.get(key) ?? Promise.resolve();
    const run = previous.then(() => apply(op, peer, entries, snapshot));
    const settled = run.then(() => undefined, () => undefined);
    reshareLocks.set(key, settled);
    try {
      const result = await run;
      op.confirm();
      const blocked = op.blocked?.(peer);
      if (!blocked?.size) return result;
      const entries = result.entries.map(entry => entry.state === 'approved' && blocked.has(entry.key)
        ? { ...entry, state: 'pending' as const } : entry);
      return { ...result, entries };
    } finally {
      if (reshareLocks.get(key) === settled) reshareLocks.delete(key);
    }
  }

  return { sync, clear };
}
