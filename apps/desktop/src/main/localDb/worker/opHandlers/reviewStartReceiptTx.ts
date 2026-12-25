import type Database from 'better-sqlite3';
import type { ReviewRunMeta, ReviewRunOwner, ReviewTargetKind } from '../../../../shared/reviewRun.js';
import type { MessageLeaseMutateArgs } from '../../client/tx/types.js';
import type { ReviewSourceLease } from '../../../reviewer/reviewSourceLease.js';

import { transitionReviewRun, type ReviewRunStep } from './reviewRunTransition.js';

type Key = { sourceSessionId: string; operationId: string; ownerScope: string };
export type ReviewStartTransaction = Key & (
  | { action: 'read' }
  | { action: 'transition'; token: string; revision: number; command: ReviewRunStep }
  | { action: 'reserve'; childId: string; owner: ReviewRunOwner; createdAt: number; messageId: string }
  | { action: 'reserveNew'; childId: string; owner: ReviewRunOwner; createdAt: number; messageId: string }
  | { action: 'createCard'; token: string; revision: number; messageId: string; targetKind: ReviewTargetKind;
      workspace?: ReviewRunMeta['workspace']; agentKind: string }
  | { action: 'abandonReservation'; token: string; revision: number }
);

export interface ReviewStartReceipt {
  sourceSessionId: string;
  operationId: string;
  childId: string;
  cardId: string;
  ownerScope: string;
  originalToken: string;
  holderToken: string | null;
  createdAt: number;
  phase: string;
  revision: number;
  ownerJson: string | null;
}

export function runReviewStartTransaction(
  db: Database.Database,
  raw: unknown,
  mutateLease: (db: Database.Database, args: MessageLeaseMutateArgs) => { changes: number },
  leaseKey: string,
  leaseToken: (lease: ReviewSourceLease) => string,
  readOwner: (value: unknown) => ReviewRunOwner | null,
): ReviewStartReceipt | null {
  const args = raw as ReviewStartTransaction;
  const { sourceSessionId, operationId, ownerScope } = args;
  if (![sourceSessionId, operationId, ownerScope].every(s => typeof s === 'string' && s.length > 0)) {
    throw new Error('Invalid review receipt key');
  }
  const read = db.prepare(`SELECT source_session_id AS sourceSessionId, operation_id AS operationId,
    child_id AS childId, card_id AS cardId, owner_scope AS ownerScope, original_token AS originalToken,
    holder_token AS holderToken, created_at AS createdAt, phase, revision, json_extract(outcome,'$.owner') AS ownerJson FROM review_start_receipts
    WHERE source_session_id = ? AND operation_id = ? AND owner_scope = ?`);
  const key = [sourceSessionId, operationId, ownerScope];
  if (args.action === 'read') return (read.get(...key) as ReviewStartReceipt | undefined) ?? null;
  return db.transaction(() => {
    const receipt = read.get(...key) as ReviewStartReceipt | undefined;
    if (args.action === 'reserve' || args.action === 'reserveNew') {
      const owner = readOwner(args.owner);
      if (!owner || (!args.childId || args.childId === sourceSessionId) || !args.messageId || !Number.isSafeInteger(args.createdAt)) {
        throw new Error('Invalid review reservation');
      }
      const lease: ReviewSourceLease = { version: 1, runId: operationId, owner: {
        instanceId: owner.instanceId, processId: owner.processId,
        ...(owner.liveness ? { liveness: { version: 1, port: owner.liveness.port, token: owner.liveness.token } } : {}),
      } };
      const token = leaseToken(lease);
      if (receipt) return args.action === 'reserve' && receipt.childId === args.childId && receipt.originalToken === token ? receipt : null;
      const source = db.prepare(`SELECT 1 FROM sessions WHERE id = ? AND status = 'active'
        AND (cleared_at IS NULL OR cleared_at < ?)`).get(sourceSessionId, args.createdAt);
      if (!source) return null;
      if (args.action === 'reserveNew' && db.prepare('SELECT 1 FROM sessions WHERE id=?').get(args.childId)) return null;
      const acquired = mutateLease(db, { op: 'insert', sessionId: sourceSessionId, clientId: leaseKey,
        id: args.messageId, content: token, agentMeta: JSON.stringify({ reviewSourceLease: lease }), createdAt: args.createdAt });
      if (acquired.changes !== 1) return null;
      db.prepare(`INSERT INTO review_start_receipts
        (source_session_id, operation_id, owner_scope, child_id, card_id, original_token, holder_token, phase, revision, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', 0, ?)`)
        .run(...key, args.childId, 'host-review-card:' + operationId, token, token, args.createdAt);
      if (args.action === 'reserveNew') db.prepare('UPDATE review_start_receipts SET outcome=? WHERE source_session_id=? AND operation_id=?')
        .run(JSON.stringify({ version: 1, owner: lease.owner }), sourceSessionId, operationId);
    } else if (args.action === 'transition') {
      if (!receipt || receipt.originalToken !== args.token || receipt.revision !== args.revision ||
          !transitionReviewRun(db, receipt, args.command, leaseKey)) return null;
    } else {
      if (!receipt || receipt.phase !== 'reserved' || receipt.holderToken !== args.token ||
          receipt.revision !== args.revision || receipt.originalToken !== args.token) return null;
      const held = db.prepare('SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = ? AND content = ?')
        .get(sourceSessionId, leaseKey, args.token) as { agent_meta: string } | undefined;
      if (!held) return null;
      const abandon = args.action === 'abandonReservation';
      if (!abandon && args.action !== 'createCard') throw new Error('Invalid review receipt action');
      const changed = db.prepare(`UPDATE review_start_receipts SET phase = ?, holder_token = ?, revision = revision + 1
        WHERE source_session_id = ? AND operation_id = ? AND owner_scope = ? AND phase = 'reserved'
        AND revision = ? AND holder_token = ?`).run(abandon ? 'interrupted' : 'card-created',
          abandon ? null : args.token, ...key, args.revision, args.token);
      if (changed.changes !== 1) return null;
      if (args.action === 'createCard') {
        if (!db.prepare("SELECT 1 FROM sessions WHERE id = ? AND status = 'active'").get(sourceSessionId)) {
          throw new Error('Review source is no longer active');
        }
        const lease = JSON.parse(held.agent_meta).reviewSourceLease as ReviewSourceLease;
        if (lease.version !== 1 || lease.runId !== operationId || !readOwner(lease.owner) || leaseToken(lease) !== args.token) {
          throw new Error('Review lease metadata changed');
        }
        if (!['changes', 'artifacts', 'task', 'mixed'].includes(args.targetKind)) throw new Error('Invalid review target');
        const workspace = args.workspace;
        const meta: ReviewRunMeta = { version: 1, runId: operationId, sourceSessionId,
          status: 'running', targetKind: args.targetKind, startedAt: receipt.createdAt, owner: lease.owner,
          ...(workspace ? { workspace: { workingDir: workspace.workingDir, baseRef: workspace.baseRef,
            hasUncommittedChanges: workspace.hasUncommittedChanges, additionalWorkingDirs: workspace.additionalWorkingDirs } } : {}) };
        db.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, agent_kind, created_at)
          VALUES (?, ?, ?, 'assistant', '', ?, ?, ?)`)
          .run(args.messageId, receipt.cardId, sourceSessionId, JSON.stringify({ reviewRun: meta }), args.agentKind, receipt.createdAt);
        db.prepare('UPDATE sessions SET list_message_count = NULL WHERE id = ?').run(sourceSessionId);
      } else if (mutateLease(db, { op: 'deleteByContent', sessionId: sourceSessionId, clientId: leaseKey, content: args.token }).changes !== 1) {
        throw new Error('Review lease changed');
      }
    }
    return read.get(...key) as ReviewStartReceipt;
  }).immediate();
}
