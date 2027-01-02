import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { retainDbClient } from '../localDb/client/pendingOperations.js';
import { localDayKey } from '../localDb/dailySpend.js';
import {
  postponeVideoSettlementCheck,
  recordVideoSettlementRetry,
  reopenPendingVideoSettlements,
  videoSettlementFromRow,
  type VideoSettlementRow,
} from '../localDb/worker/opHandlers/videoSettlementTx.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { sessionSpendAmounts } from '../../shared/regionalMoney.js';
import type { MessageTurnCostPayload } from '../../shared/turnCostPayload.js';
import type { SessionSpendPayload } from '../sessionSpendBroadcasterCore.js';
import type { GatewayVideoBillingProjection } from './gatewayVideoSettlementHeader.js';
import type { GatewayVideoSettlementBinding } from './gatewayVideoSettlementRecord.js';
import type { VideoSettlementObserver, VideoSettlementTask } from './gatewayVideoSettlementObservation.js';
import {
  VIDEO_SETTLEMENT_MAX_BACKGROUND_ATTEMPTS,
  VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS,
  videoSettlementNextRetryAt,
} from './gatewayVideoSettlementPollCore.js';
import { createVideoSettlementScheduler } from './gatewayVideoSettlementScheduler.js';

const REOPEN_INTERVAL_MS = 5 * 60_000;

type BroadcastScope = ReturnType<typeof captureDataOwnerBroadcastScope>;
export type VideoSettlementGeneration = number | string;

export interface GatewayVideoSettlementServicePorts {
  snapshot(): CurrentDbClientSnapshot | null;
  generation(): VideoSettlementGeneration;
  isCurrent(snapshot: CurrentDbClientSnapshot, generation: VideoSettlementGeneration): boolean;
  gatewayConnection(): { baseUrl: string; apiKey: string };
  fetchSettlement(input: { baseUrl: string; apiKey: string; path: string; taskId?: string; signal?: AbortSignal; assertCurrent(): void }):
    Promise<{ projection: GatewayVideoBillingProjection; retryAt?: number }>;
  enqueueDurableWrite<T>(label: string, write: () => Promise<T>): Promise<T>;
  refreshMediaUserTurnCost(db: DbClient, sessionId: string, clientId: string, preSend: () => void): Promise<MessageTurnCostPayload | null>;
  broadcastTurnCostPayload(payload: MessageTurnCostPayload, scope: BroadcastScope): void;
  broadcastSchedulerChanged(scheduleId: string): void;
  broadcastSessionSpend(payload: SessionSpendPayload, scope: BroadcastScope): void;
  rebroadcastTodaySpend(scope: BroadcastScope): Promise<void> | void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export function createGatewayVideoSettlementService(ports: GatewayVideoSettlementServicePorts) {
  const { log } = ports;
  let active: {
    snapshot: CurrentDbClientSnapshot;
    generation: VideoSettlementGeneration;
    scheduler: ReturnType<typeof createVideoSettlementScheduler>;
    reopened: Map<string, number>;
  } | null = null;

  const current = (snapshot: CurrentDbClientSnapshot, generation: VideoSettlementGeneration) =>
    ports.isCurrent(snapshot, generation);

  function capture(owner: string) {
    const snapshot = ports.snapshot();
    const generation = ports.generation();
    if (!snapshot || snapshot.userId !== owner || !current(snapshot, generation)) return null;
    return { snapshot, generation };
  }

  async function write(snapshot: CurrentDbClientSnapshot, generation: VideoSettlementGeneration, binding: GatewayVideoSettlementBinding,
    incoming: GatewayVideoBillingProjection, allowRegistration: boolean): Promise<'complete' | 'pending' | 'conflict'> {
    if (snapshot.userId !== binding.owner || !current(snapshot, generation)) return 'conflict';
    const scope = captureDataOwnerBroadcastScope();
    const db = snapshot.client;
    const release = retainDbClient(db);
    try {
      const result = await ports.enqueueDurableWrite('video-settlement', async () => {
        const now = Date.now();
        if (!current(snapshot, generation)) return null;
        const outcome = await db.tx('usage.writeVideoSettlement', {
          binding, incoming, allowRegistration, observedAt: now, day: localDayKey(now),
          nextCheckAt: videoSettlementNextRetryAt({ createdAt: binding.createdAt, attempt: 0, now }),
        }, undefined, () => { if (!current(snapshot, generation)) throw new Error('Video settlement account changed'); });
        if (outcome.kind === 'ignore' || outcome.kind === 'conflict') return { outcome, turn: null };
        const original = outcome.record.binding;
        const turn = original.sessionId && original.userClientId
          ? await ports.refreshMediaUserTurnCost(db, original.sessionId, original.userClientId,
            () => { if (!current(snapshot, generation)) throw new Error('Video settlement account changed'); }).catch(() => {
              log.warn('Video settlement turn display refresh failed'); return null;
            }) : null;
        return { outcome, turn };
      });
      if (!result) return 'conflict';
      const { outcome, turn } = result;
      if (outcome.kind === 'conflict') { log.warn('Video settlement identity conflict', { reason: outcome.reason }); return 'conflict'; }
      if (outcome.kind === 'ignore') return 'pending';
      if (current(snapshot, generation) && isDataOwnerBroadcastScopeCurrent(scope)) {
        if (turn) ports.broadcastTurnCostPayload(turn, scope);
        const original = outcome.record.binding;
        if (original.scheduleId) ports.broadcastSchedulerChanged(original.scheduleId);
        if (outcome.kind === 'settled') {
          if (original.sessionId && outcome.session) {
            const session = outcome.session;
            ports.broadcastSessionSpend({ sessionId: original.sessionId, ...sessionSpendAmounts(session.legacyUsd, {
              amount: session.amount, currency: session.currency, approximate: Boolean(session.approximate), kind: 'actual-cost',
            }, Boolean(session.usdApproximate)) }, scope);
          }
          await Promise.resolve(ports.rebroadcastTodaySpend(scope)).catch(() => log.warn('Video settlement usage refresh failed'));
        }
      }
      return outcome.kind === 'settled' ? 'complete' : 'pending';
    } finally { release(); }
  }

  async function lookup(snapshot: CurrentDbClientSnapshot, task: VideoSettlementTask, projection: GatewayVideoBillingProjection) {
    const ref = projection.mode === 'final' ? projection.settlement?.ref ?? null : null;
    const rows = await snapshot.client.query<VideoSettlementRow>(`SELECT * FROM video_settlements
      WHERE ref = ? OR (owner = ? AND gateway_origin = ? AND poll_path = ?)`,
      [ref, task.owner, task.gatewayOrigin, task.pollPath]);
    if (rows.length > 1) { log.warn('Video settlement identity conflict', { reason: 'ref' }); return null; }
    const row = rows[0];
    if (!row) return null;
    if (row.owner !== task.owner || row.task_id !== task.taskId || row.gateway_origin !== task.gatewayOrigin || row.poll_path !== task.pollPath) {
      log.warn('Video settlement identity conflict', { reason: row.owner !== task.owner ? 'owner' : 'task' });
      return null;
    }
    return videoSettlementFromRow(row);
  }

  const observer: VideoSettlementObserver = {
    async register(binding, projection) {
      const captured = capture(binding.owner);
      if (!captured || projection.mode !== 'final' || !projection.settlement) return false;
      const result = await write(captured.snapshot, captured.generation, binding, projection, true);
      if (result === 'conflict' || !current(captured.snapshot, captured.generation)) return false;
      start();
      return true;
    },
    async observe(task, projection) {
      if (projection.mode !== 'final' || !projection.settlement) return;
      const captured = capture(task.owner);
      if (!captured) return;
      const previous = await lookup(captured.snapshot, task, projection);
      if (!previous || !current(captured.snapshot, captured.generation)) return;
      const state = await write(captured.snapshot, captured.generation, previous.binding, projection, false);
      if (state === 'pending' && projection.settlement.state === 'pending' && previous.settlement.state === 'pending' &&
          previous.nextCheckAt !== null && current(captured.snapshot, captured.generation)) {
        const now = Date.now();
        const next = videoSettlementNextRetryAt({ createdAt: previous.binding.createdAt, attempt: previous.attempt, now });
        if (next !== null && next > previous.nextCheckAt) {
          await postponeVideoSettlementCheck(
            captured.snapshot.client, previous, { nextCheckAt: next, observedAt: now },
            () => { if (!current(captured.snapshot, captured.generation)) throw new Error('Video settlement account changed'); },
          );
        }
      }
    },
  };

  function stop() {
    active?.scheduler.stop();
    active = null;
  }

  function start() {
    const snapshot = ports.snapshot();
    const generation = ports.generation();
    if (!snapshot || !current(snapshot, generation)) { stop(); return; }
    try { ports.gatewayConnection(); } catch { return; }
    if (active?.snapshot.client === snapshot.client && active.snapshot.clientEpoch === snapshot.clientEpoch && active.generation === generation) {
      active.scheduler.wake(); return;
    }
    stop();
    const db = snapshot.client;
    const owner = snapshot.userId;
    const isCurrent = () => current(snapshot, generation);
    const scheduler = createVideoSettlementScheduler({
      now: Date.now, isCurrent,
      async getNextDue(now) {
        const row = await db.queryOne<VideoSettlementRow>(`SELECT * FROM video_settlements
          WHERE owner = ? AND state = 'pending' AND next_check_at <= ? ORDER BY next_check_at LIMIT 1`, [owner, now]);
        return row ? videoSettlementFromRow(row) : null;
      },
      async getNextCheckAt() {
        return (await db.queryOne<{ next: number | null }>(`SELECT MIN(next_check_at) AS next FROM video_settlements
          WHERE owner = ? AND state = 'pending'`, [owner]))?.next ?? null;
      },
      async fetch(record, signal) {
        const connection = ports.gatewayConnection();
        if (new URL(connection.baseUrl).origin !== record.binding.gatewayOrigin) throw new Error('Video settlement gateway changed');
        return ports.fetchSettlement({ ...connection, path: record.binding.pollPath, taskId: record.binding.taskId, signal,
          assertCurrent: () => { if (!isCurrent()) throw new Error('Video settlement account changed'); } });
      },
      async observe(record, projection) {
        const previous = await lookup(snapshot, record.binding, projection);
        if (!previous || !isCurrent()) return 'conflict';
        if (previous.settlement.state === 'complete') return 'complete';
        return write(snapshot, generation, previous.binding, projection, false);
      },
      async defer(record, next) {
        if (!isCurrent()) return;
        await recordVideoSettlementRetry(db, record, { ...next, observedAt: Date.now() },
          () => { if (!isCurrent()) throw new Error('Video settlement account changed'); });
      },
      onError: () => log.warn('Video settlement recovery deferred'),
    });
    active = { snapshot, generation, scheduler, reopened: new Map() };
    scheduler.wake();
  }

  async function reopenForSession(sessionId: string) {
    const entry = active;
    const now = Date.now();
    if (!entry || !current(entry.snapshot, entry.generation) || now - (entry.reopened.get(sessionId) ?? 0) < REOPEN_INTERVAL_MS) return;
    if (entry.reopened.size >= 128) entry.reopened.delete(entry.reopened.keys().next().value!);
    entry.reopened.set(sessionId, now);
    const result = await reopenPendingVideoSettlements(entry.snapshot.client, {
      owner: entry.snapshot.userId, sessionId, nextCheckAt: now, attempt: VIDEO_SETTLEMENT_MAX_BACKGROUND_ATTEMPTS - 1,
      createdAfter: now - VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS, observedAtOrBefore: now - REOPEN_INTERVAL_MS,
    },
      () => { if (!current(entry.snapshot, entry.generation)) throw new Error('Video settlement account changed'); });
    if (result.changes && active === entry) entry.scheduler.wake();
  }

  return { observer, start, stop, reopenForSession };
}

export type GatewayVideoSettlementService = ReturnType<typeof createGatewayVideoSettlementService>;
