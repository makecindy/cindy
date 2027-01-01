import type Database from 'better-sqlite3';
import type { DbClient } from '../../client/DbClient.js';
import { recordMediaSpend } from './mediaSpendTx.js';
import {
  planGatewayVideoSettlementWrite,
  type GatewayVideoSettlementBinding,
  type GatewayVideoSettlementRecord,
  type GatewayVideoSettlementWrite,
} from '../../../usage/gatewayVideoSettlementRecord.js';
import type { GatewayVideoBillingProjection, GatewayVideoSettlement, GatewayVideoSettlementCurrency } from '../../../usage/gatewayVideoSettlementHeader.js';

export interface VideoSettlementWriteArgs {
  binding: GatewayVideoSettlementBinding;
  incoming: GatewayVideoBillingProjection;
  observedAt: number;
  nextCheckAt: number | null;
  allowRegistration: boolean;
  day: string;
}

export interface VideoSettlementRow {
  ref: string;
  owner: string;
  task_id: string;
  gateway_origin: string;
  poll_path: string;
  model: string;
  provider_name: string | null;
  session_id: string | null;
  user_client_id: string | null;
  schedule_id: string | null;
  created_at: number;
  observed_at: number;
  attempt: number;
  next_check_at: number | null;
  currency: GatewayVideoSettlementCurrency;
  state: 'pending' | 'complete';
  charged_amount: string | null;
  settlement_id: string | null;
  outcome: string | null;
}

export function videoSettlementFromRow(row: VideoSettlementRow): GatewayVideoSettlementRecord {
  const common = { ref: row.ref, currency: row.currency };
  let settlement: GatewayVideoSettlement;
  if (row.state === 'pending') settlement = { ...common, state: 'pending' };
  else {
    if (row.charged_amount === null || row.settlement_id === null || row.outcome === null) {
      throw new Error('Invalid completed video settlement record');
    }
    settlement = { ...common, state: 'complete', chargedAmount: row.charged_amount,
      settlementId: row.settlement_id, outcome: row.outcome };
  }
  return {
    binding: { owner: row.owner, taskId: row.task_id, gatewayOrigin: row.gateway_origin,
      pollPath: row.poll_path, model: row.model, providerName: row.provider_name ?? undefined,
      sessionId: row.session_id ?? undefined, userClientId: row.user_client_id ?? undefined,
      scheduleId: row.schedule_id ?? undefined, createdAt: row.created_at },
    settlement,
    observedAt: row.observed_at,
    attempt: row.attempt,
    nextCheckAt: row.next_check_at,
  };
}

export type VideoSettlementWriteResult =
  | Extract<GatewayVideoSettlementWrite, { kind: 'ignore' | 'conflict' }>
  | { kind: 'pending'; record: GatewayVideoSettlementRecord }
  | { kind: 'settled'; record: GatewayVideoSettlementRecord; session: ReturnType<typeof recordMediaSpend> };

export function updateVideoSettlementTurn(db: Database.Database, binding: GatewayVideoSettlementBinding): void {
  if (!binding.sessionId || !binding.userClientId) return;
  const rows = db.prepare(`SELECT model, state, currency, charged_amount AS chargedAmount FROM video_settlements
    WHERE owner = ? AND session_id = ? AND user_client_id = ? ORDER BY created_at, ref`)
    .all(binding.owner, binding.sessionId, binding.userClientId);
  db.prepare(`UPDATE messages SET agent_meta = json_set(
    CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END, '$.videoSettlements', json(?))
    WHERE session_id = ? AND client_id = ? AND role = 'user'`).run(JSON.stringify(rows), binding.sessionId, binding.userClientId);
}

export interface VideoSettlementTxDeps {
  plan: typeof planGatewayVideoSettlementWrite;
  fromRow: typeof videoSettlementFromRow;
  updateTurn: typeof updateVideoSettlementTurn;
  recordSpend: typeof recordMediaSpend;
}

export function writeVideoSettlement(db: Database.Database, args: VideoSettlementWriteArgs, deps: VideoSettlementTxDeps): VideoSettlementWriteResult {
  return db.transaction((): VideoSettlementWriteResult => {
    const ref = args.incoming.mode === 'final' ? args.incoming.settlement?.ref ?? null : null;
    const rows = db.prepare(`SELECT * FROM video_settlements
      WHERE ref = ? OR (owner = ? AND gateway_origin = ? AND poll_path = ?)`)
      .all(ref, args.binding.owner, args.binding.gatewayOrigin, args.binding.pollPath) as VideoSettlementRow[];
    if (rows.length > 1) return { kind: 'conflict', reason: 'ref' };
    const previous = rows[0] ? deps.fromRow(rows[0]) : null;
    const plan = deps.plan({ ...args, previous });
    if (plan.kind === 'ignore' || plan.kind === 'conflict') return plan;
    const { binding, settlement, observedAt, attempt, nextCheckAt } = plan.record;
    const complete = settlement.state === 'complete' ? settlement : null;
    if (plan.kind === 'insert') {
      db.prepare(`INSERT INTO video_settlements (ref, owner, task_id, gateway_origin, poll_path, model,
        provider_name, session_id, user_client_id, schedule_id, created_at, observed_at, attempt,
        next_check_at, currency, state, charged_amount, settlement_id, outcome)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        settlement.ref, binding.owner, binding.taskId, binding.gatewayOrigin, binding.pollPath,
        binding.model, binding.providerName ?? null, binding.sessionId ?? null,
        binding.userClientId ?? null, binding.scheduleId ?? null, binding.createdAt,
        observedAt, attempt, nextCheckAt, settlement.currency, settlement.state,
        complete?.chargedAmount ?? null, complete?.settlementId ?? null, complete?.outcome ?? null,
      );
    } else {
      const result = db.prepare(`UPDATE video_settlements SET state = 'complete', charged_amount = ?,
        settlement_id = ?, outcome = ?, observed_at = ?, next_check_at = NULL
        WHERE ref = ? AND owner = ? AND state = 'pending'`).run(
        complete!.chargedAmount, complete!.settlementId, complete!.outcome, observedAt,
        settlement.ref, binding.owner,
      );
      if (result.changes !== 1) throw new Error('Video settlement update lost original binding');
    }
    if (!complete) {
      deps.updateTurn(db, binding);
      return { kind: 'pending', record: plan.record };
    }
    const amount = Number(complete.chargedAmount);
    const session = amount === 0 ? null : deps.recordSpend(db, {
      day: args.day, model: binding.model, providerName: binding.providerName,
      amount, currency: complete.currency, sessionId: binding.sessionId,
      userClientId: binding.userClientId, now: observedAt,
    });
    deps.updateTurn(db, binding);
    return { kind: 'settled', record: plan.record, session };
  })();
}

export function postponeVideoSettlementCheck(
  db: Pick<DbClient, 'exec'>,
  record: GatewayVideoSettlementRecord,
  next: { nextCheckAt: number; observedAt: number },
  assertCurrent: () => void,
) {
  return db.exec(`UPDATE video_settlements SET next_check_at = ?, observed_at = ?
    WHERE owner = ? AND ref = ? AND state = 'pending' AND attempt = ? AND next_check_at = ?`,
  [next.nextCheckAt, next.observedAt, record.binding.owner, record.settlement.ref, record.attempt, record.nextCheckAt],
  assertCurrent);
}

export function recordVideoSettlementRetry(
  db: Pick<DbClient, 'exec'>,
  record: GatewayVideoSettlementRecord,
  next: { attempt: number; nextCheckAt: number | null; observedAt: number },
  assertCurrent: () => void,
) {
  return db.exec(`UPDATE video_settlements SET attempt = ?, next_check_at = ?, observed_at = ?
    WHERE owner = ? AND ref = ? AND state = 'pending' AND attempt = ? AND next_check_at = ?`,
  [next.attempt, next.nextCheckAt, next.observedAt, record.binding.owner, record.settlement.ref, record.attempt, record.nextCheckAt],
  assertCurrent);
}

export function reopenPendingVideoSettlements(
  db: Pick<DbClient, 'exec'>,
  input: { owner: string; sessionId: string; nextCheckAt: number; attempt: number; createdAfter: number; observedAtOrBefore: number },
  assertCurrent: () => void,
) {
  return db.exec(`UPDATE video_settlements SET next_check_at = ?, attempt = ?
    WHERE owner = ? AND session_id = ? AND state = 'pending' AND next_check_at IS NULL AND created_at > ? AND observed_at <= ?`,
  [input.nextCheckAt, input.attempt, input.owner, input.sessionId, input.createdAfter, input.observedAtOrBefore],
  assertCurrent);
}
