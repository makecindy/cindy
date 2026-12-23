import type Database from 'better-sqlite3';
import { readReviewRunMeta, type ReviewRunMeta, type ReviewDelivery } from '../../../../shared/reviewRun.js';
import type { ReviewStartReceipt } from './reviewStartReceiptTx.js';

export type ReviewRunStep =
  | { step: 'link' }
  | { step: 'accept'; prompt: string; basis: { version: 1; [field: string]: unknown } }
  | { step: 'dispatch' }
  | { step: 'delivery'; result: Exclude<ReviewDelivery, 'unknown'> }
  | { step: 'finish'; needsDelivery?: boolean; status: 'completed' | 'failed'; result: string; completedAt: number; failureCode?: ReviewRunMeta['failureCode']; error?: string }
  | { step: 'interrupt'; completedAt: number; inactiveChildOnly?: boolean }
  | { step: 'recover'; completedAt: number }
  | { step: 'release' };

function dropListMessageCount(db: Database.Database, sessionId: string): void {
  db.prepare('UPDATE sessions SET list_message_count = NULL WHERE id = ?').run(sessionId);
}

export function transitionReviewRun(db: Database.Database, r: ReviewStartReceipt, cmd: ReviewRunStep, leaseKey: string) {
  const key = [r.sourceSessionId, r.operationId];
  const terminal = ['completed', 'failed', 'interrupted'].includes(r.phase);
  if (cmd.step === 'release') {
    if (!terminal || !r.holderToken) return false;
    if (db.prepare('DELETE FROM messages WHERE session_id=? AND client_id=? AND content=?').run(key[0], leaseKey, r.holderToken).changes > 0) {
      dropListMessageCount(db, key[0]);
    }
    db.prepare('UPDATE review_start_receipts SET holder_token=NULL, revision=revision+1 WHERE source_session_id=? AND operation_id=?').run(...key);
    return true;
  }
  if (cmd.step === 'delivery') {
    if (r.phase !== 'completed' || (cmd.result !== 'delivered' && cmd.result !== 'not-sent')) return false;
    const changed = db.prepare(`UPDATE messages SET agent_meta=json_set(agent_meta,'$.reviewRun.delivery',?)
      WHERE session_id=? AND client_id=? AND role='assistant' AND rewind_at IS NULL
      AND json_extract(agent_meta,'$.reviewRun.runId')=? AND json_extract(agent_meta,'$.reviewRun.startedAt')=?
      AND json_extract(agent_meta,'$.reviewRun.sourceSessionId')=? AND json_extract(agent_meta,'$.reviewRun.reviewerSessionId')=?
      AND json_extract(agent_meta,'$.reviewRun.status')='completed' AND json_extract(agent_meta,'$.reviewRun.delivery')='unknown'`)
      .run(cmd.result, r.sourceSessionId, r.cardId, r.operationId, r.createdAt, r.sourceSessionId, r.childId);
    if (!changed.changes) return false;
    db.prepare("UPDATE review_start_receipts SET outcome=json_set(outcome,'$.transfer',?),revision=revision+1 WHERE source_session_id=? AND operation_id=?")
      .run(cmd.result, ...key);
    return true;
  }
  if (terminal) return false;
  if (cmd.step !== 'recover' && !db.prepare('SELECT 1 FROM messages WHERE session_id=? AND client_id=? AND content=?')
    .get(key[0], leaseKey, r.originalToken)) return false;
  const row = db.prepare('SELECT id,role,agent_meta,rewind_at FROM messages WHERE session_id=? AND client_id=?')
    .get(key[0], r.cardId) as { id: string; role: string; agent_meta: string | null; rewind_at: number | null } | undefined;
  const card = row?.role === 'assistant' ? row : undefined;
  const cardDeleted = !row || row.role === 'message_tombstone';
  const cardVisible = Boolean(card && card.rewind_at == null);
  const meta = card && readReviewRunMeta(JSON.parse(card.agent_meta ?? 'null')?.reviewRun);
  if (r.phase !== 'reserved' && !cardDeleted && (!meta || meta.runId !== key[1] || meta.sourceSessionId !== key[0] ||
      meta.startedAt !== r.createdAt || meta.status !== 'running')) return false;
  const childExists = () => db.prepare("SELECT 1 FROM sessions WHERE id=? AND source='review' AND parent_session_id=? AND status='active'").get(r.childId, key[0]);
  let phase: string;
  if (cmd.step === 'link' || cmd.step === 'accept' || cmd.step === 'dispatch') {
    if (!cardVisible || !meta || !childExists()) return false;
    if (cmd.step !== 'link' && meta.reviewerSessionId !== r.childId) return false;
    if (cmd.step === 'link') {
      if (r.phase !== 'card-created') return false;
      db.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.reviewRun.reviewerSessionId',?) WHERE id=?").run(r.childId, card.id);
      db.prepare('UPDATE sessions SET user_send_at=?,updated_at=? WHERE id=?').run(r.createdAt, r.createdAt, r.childId);
      phase = 'linked';
    } else if (cmd.step === 'accept') {
      if (r.phase !== 'linked') return false;
      const origin = { kind: 'session', senderSessionId: r.sourceSessionId, senderMessageClientId: r.cardId, displayText: cmd.prompt };
      db.prepare(`INSERT INTO messages (id,session_id,client_id,role,content,created_at,agent_meta)
        VALUES (lower(hex(randomblob(16))),?,?,'user',?,?,?)`).run(r.childId, 'review-prompt:' + r.operationId, cmd.prompt, r.createdAt, JSON.stringify({ origin }));
      dropListMessageCount(db, r.childId);
      db.prepare('UPDATE review_start_receipts SET publish_basis=? WHERE source_session_id=? AND operation_id=?').run(JSON.stringify(cmd.basis), ...key);
      phase = 'accepted';
    } else {
      if (r.phase !== 'accepted') return false;
      phase = 'dispatch-intent';
    }
  } else {
    if (cmd.step === 'finish') {
      if (cmd.status === 'completed' && r.phase !== 'dispatch-intent') return false;
      if ((cmd.status === 'completed' || cmd.result) && (!cardVisible || !childExists())) cmd = { step: 'interrupt', completedAt: cmd.completedAt };
      else if (cmd.status === 'completed' && meta?.reviewerSessionId !== r.childId) return false;
    }
    if (cmd.step === 'interrupt') {
      if (r.holderToken !== r.originalToken || (cmd.inactiveChildOnly && childExists())) return false;
      if (db.prepare('DELETE FROM messages WHERE session_id=? AND client_id=? AND content=?').run(key[0], leaseKey, r.originalToken).changes > 0) {
        dropListMessageCount(db, key[0]);
      }
      db.prepare('UPDATE review_start_receipts SET holder_token=NULL WHERE source_session_id=? AND operation_id=?').run(...key);
    }
    phase = cmd.step === 'finish' ? cmd.status : cmd.step === 'interrupt' ? 'failed' : 'interrupted';
    if (r.phase !== 'reserved' && card && meta) {
      const terminalMeta: ReviewRunMeta = { ...meta, completedAt: cmd.completedAt,
        status: phase === 'completed' ? 'completed' : 'failed',
        ...(cmd.step === 'finish' && cmd.needsDelivery && phase === 'completed' ? { delivery: 'unknown' } : {}),
        ...(cmd.step === 'finish' ? { failureCode: cmd.failureCode, error: cmd.error } : { failureCode: 'interrupted' }) };
      db.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.reviewRun',json(?)), content=? WHERE id=?")
        .run(JSON.stringify(terminalMeta), cmd.step === 'finish' ? cmd.result : '', card.id);
    }
    db.prepare('UPDATE review_start_receipts SET outcome=? WHERE source_session_id=? AND operation_id=?')
      .run(JSON.stringify({ version: 1, owner: r.ownerJson && JSON.parse(r.ownerJson), phase, priorPhase: r.phase, transfer: cmd.step === 'finish' && cmd.needsDelivery && phase === 'completed' ? 'unknown' : 'not-sent' }), ...key);
  }
  db.prepare('UPDATE review_start_receipts SET phase=?,revision=revision+1 WHERE source_session_id=? AND operation_id=?').run(phase, ...key);
  return true;
}
