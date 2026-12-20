import { createHash } from 'node:crypto';
import { readInputDeliveryReceipts } from './agentInputQueueSnapshots.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from './client/current.js';

export type InboxDeliveryReader = (sessionId: string, clientId: string) => Promise<'accepted' | 'removed' | 'pending' | 'unknown'>;

export const readInboxDeliveryReceipt: InboxDeliveryReader = async (sessionId, clientId) =>
  (await readInputDeliveryReceipts(sessionId, [clientId]))[0]?.state ?? 'unknown';

export interface InboxTarget { sessionId: string; clientId: string }

export interface InboxIngressRecord {
  source: string;
  messageId: string;
  authority: string;
  payload: string;
  phase: 'pending' | 'claimed' | 'settled';
  acceptedAt: number;
}

export interface InboxWaitScope {
  sessionId: string;
  waitId: string;
  clearedAt: number | null;
}

export interface InboxWaitCondition extends InboxWaitScope {
  executorId: string;
  eventType: string;
}

export interface InboxWaitRecord extends InboxWaitCondition {
  state: 'waiting' | 'matched' | 'cancelled';
  matchedEventId: string | null;
}

export interface InboxWaitObservation extends InboxWaitCondition {
  eventId: string;
  result: string;
}

export interface InboxWaitWake {
  row: InboxIngressRecord;
  target: InboxTarget;
  observation: Omit<InboxWaitObservation, 'result'>;
}

export const WAIT_WAKE_SOURCE = 'task-inbox:wait';
const waitAdmissionListeners = new Set<() => void>();
const waitCancellationListeners = new Set<(scope: InboxWaitScope) => void>();

export function onTaskInboxWaitAdmission(listener: () => void): () => void {
  waitAdmissionListeners.add(listener);
  return () => { waitAdmissionListeners.delete(listener); };
}

export function onTaskInboxWaitCancellation(listener: (scope: InboxWaitScope) => void): () => void {
  waitCancellationListeners.add(listener);
  return () => { waitCancellationListeners.delete(listener); };
}

function notifyWaitAdmission(): void {
  for (const listener of waitAdmissionListeners) {
    try { listener(); } catch { }
  }
}
export const EXECUTION_TERMINAL_EVENT_TYPE = 'execution:terminal';
const EXECUTION_TERMINAL_OUTCOMES = ['completed', 'failed', 'timeout', 'cancelled', 'abnormal-exit', 'observation-lost'] as const;
export type InboxExecutionTerminalOutcome = typeof EXECUTION_TERMINAL_OUTCOMES[number];

export type InboxExecutionWaitCondition = Omit<InboxWaitCondition, 'eventType'>;

export interface InboxExecutionTerminal extends InboxExecutionWaitCondition {
  eventId: string;
  outcome: InboxExecutionTerminalOutcome;
  result: string;
}

export type InboxExecutionTerminalFact = Omit<InboxExecutionTerminal, 'waitId'>;

type ExecutionTerminalResult = Pick<InboxExecutionTerminal, 'outcome' | 'result'>;

function parseExecutionTerminalResult(result: string): ExecutionTerminalResult {
  let value: unknown;
  try { value = JSON.parse(result); }
  catch { throw new Error('Invalid execution terminal result'); }
  if (!value || typeof value !== 'object' || !('outcome' in value) || !('result' in value)
    || !EXECUTION_TERMINAL_OUTCOMES.some(outcome => outcome === value.outcome) || typeof value.result !== 'string') {
    throw new Error('Invalid execution terminal result');
  }
  return { outcome: value.outcome as InboxExecutionTerminalOutcome, result: value.result };
}

function executionTerminal(observation: InboxWaitObservation): InboxExecutionTerminal | undefined {
  if (observation.eventType !== EXECUTION_TERMINAL_EVENT_TYPE) return undefined;
  const { sessionId, waitId, clearedAt, executorId, eventId } = observation;
  return { sessionId, waitId, clearedAt, executorId, eventId, ...parseExecutionTerminalResult(observation.result) };
}

const WAIT_SCOPE = 'w.session_id = ? AND w.wait_id = ? AND w.cleared_at IS ?';
const WAIT_OBSERVATION_COLUMNS = `w.session_id AS sessionId, w.wait_id AS waitId,
  w.cleared_at AS clearedAt, w.executor_id AS executorId, w.event_type AS eventType`;
const CURRENT_WAIT_SESSION = `JOIN sessions s ON s.id = w.session_id
  AND s.cleared_at IS w.cleared_at AND s.status <> 'deleted'`;
const waitScopeArgs = (scope: InboxWaitScope) => [scope.sessionId, scope.waitId, scope.clearedAt];
const waitConditionArgs = (condition: InboxWaitCondition) => [...waitScopeArgs(condition), condition.executorId, condition.eventType];
function validateWaitCondition(condition: InboxWaitCondition): void {
  if (!condition.sessionId || !condition.waitId || !condition.executorId || !condition.eventType
    || (condition.clearedAt !== null && !Number.isSafeInteger(condition.clearedAt))) {
    throw new Error('Invalid task inbox wait condition');
  }
}

const BODY = "COALESCE(json_extract(payload, '$[0].value'), '')";
const SELECT = `SELECT source, message_id AS messageId, authority, ${BODY} AS payload, phase, updated_at AS acceptedAt FROM agent_input_queue_snapshots`;
const encode = (payload: string) => payload ? JSON.stringify([{ type: 'task-inbox-ingress', value: payload }]) : '[]';
const MAX_PENDING_BYTES = 128 * 1024 * 1024;

export class TaskInboxIngress {
  constructor(private readonly owner: CurrentDbClientSnapshot) {}

  private assertCurrent = (): void => {
    if (getCurrentDbClientSnapshot()?.clientEpoch !== this.owner.clientEpoch) throw new Error('Task inbox owner changed');
  };

  declareExecutionWait(condition: InboxExecutionWaitCondition, assertAuthorized?: () => void): Promise<InboxWaitRecord | undefined> {
    return this.declareWait({ ...condition, eventType: EXECUTION_TERMINAL_EVENT_TYPE }, assertAuthorized);
  }

  async hasExecutionTerminal(sessionId: string, executorId: string, clearedAt: number | null): Promise<boolean> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<{ found: number }>(
      'SELECT 1 AS found FROM task_inbox_execution_terminals WHERE session_id = ? AND executor_id = ? AND cleared_at IS ? LIMIT 1',
      [sessionId, executorId, clearedAt]);
    this.assertCurrent();
    return !!row;
  }

  async recordExecutionTerminalFact(fact: InboxExecutionTerminalFact): Promise<boolean> {
    const { sessionId, executorId, eventId, clearedAt, outcome, result } = fact;
    if (!sessionId || !executorId || !eventId || (clearedAt !== null && !Number.isSafeInteger(clearedAt))
      || !EXECUTION_TERMINAL_OUTCOMES.includes(outcome) || typeof result !== 'string'
      || Buffer.byteLength(result) > MAX_PENDING_BYTES) throw new Error('Invalid execution terminal fact');
    const body = JSON.stringify({ outcome, result });
    this.assertCurrent();
    await this.owner.client.exec(`INSERT INTO task_inbox_execution_terminals
      (session_id, executor_id, event_id, cleared_at, result, received_at)
      SELECT ?, ?, ?, ?, ?, ? FROM sessions WHERE id = ? AND cleared_at IS ? AND status <> 'deleted'
      ON CONFLICT(session_id, executor_id, event_id) DO NOTHING`,
    [sessionId, executorId, eventId, clearedAt, body, Date.now(), sessionId, clearedAt], this.assertCurrent);
    notifyWaitAdmission();
    const row = await this.owner.client.queryOne<{ clearedAt: number | null; result: string }>(
      `SELECT cleared_at AS clearedAt, result FROM task_inbox_execution_terminals
       WHERE session_id = ? AND executor_id = ? AND event_id = ?`, [sessionId, executorId, eventId]);
    this.assertCurrent();
    if (row && (row.clearedAt !== clearedAt || row.result !== body)) throw new Error('Execution terminal ID already bound to another event');
    return !!row;
  }

  async recordExecutionTerminal(terminal: InboxExecutionTerminal): Promise<InboxExecutionTerminal | undefined> {
    const { outcome, result, ...identity } = terminal;
    const observation = await this.recordWaitObservation({ ...identity, eventType: EXECUTION_TERMINAL_EVENT_TYPE,
      result: JSON.stringify({ outcome, result }) });
    return observation && executionTerminal(observation);
  }

  async readExecutionTerminal(scope: InboxWaitScope, eventId: string): Promise<InboxExecutionTerminal | undefined> {
    const observation = await this.readWaitObservation(scope, eventId);
    return observation && executionTerminal(observation);
  }

  async declareWait(condition: InboxWaitCondition, assertAuthorized?: () => void): Promise<InboxWaitRecord | undefined> {
    validateWaitCondition(condition);
    const check = () => { this.assertCurrent(); assertAuthorized?.(); };
    check();
    await this.owner.client.exec(`INSERT INTO task_inbox_waits
      (session_id, wait_id, cleared_at, executor_id, event_type, state, created_at)
      SELECT ?, ?, ?, ?, ?, 'waiting', ? FROM sessions WHERE id = ? AND cleared_at IS ? AND status = 'active'
      ON CONFLICT(session_id, wait_id) DO NOTHING`,
    [...waitConditionArgs(condition), Date.now(), condition.sessionId, condition.clearedAt], check);
    notifyWaitAdmission();
    const row = await this.readWait(condition);
    check();
    if (row && (row.executorId !== condition.executorId || row.eventType !== condition.eventType)) {
      throw new Error('Task inbox wait ID already bound to another condition');
    }
    return row;
  }

  async readWait(scope: InboxWaitScope): Promise<InboxWaitRecord | undefined> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<InboxWaitRecord>(`SELECT ${WAIT_OBSERVATION_COLUMNS},
      w.state, w.matched_event_id AS matchedEventId FROM task_inbox_waits w ${CURRENT_WAIT_SESSION}
      WHERE ${WAIT_SCOPE}`, waitScopeArgs(scope));
    this.assertCurrent();
    return row;
  }

  async recordWaitObservation(event: InboxWaitObservation): Promise<InboxWaitObservation | undefined> {
    validateWaitCondition(event);
    if (!event.eventId || typeof event.result !== 'string' || Buffer.byteLength(event.result) > MAX_PENDING_BYTES) {
      throw new Error('Invalid task inbox wait observation');
    }
    if (event.eventType === EXECUTION_TERMINAL_EVENT_TYPE) parseExecutionTerminalResult(event.result);
    this.assertCurrent();
    await this.owner.client.exec(`INSERT INTO task_inbox_observations
      (session_id, wait_id, cleared_at, executor_id, event_type, event_id, result, received_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM sessions WHERE id = ? AND cleared_at IS ? AND status <> 'deleted'
      ON CONFLICT(session_id, wait_id, event_id) DO NOTHING`,
    [...waitConditionArgs(event), event.eventId, event.result, Date.now(), event.sessionId, event.clearedAt], this.assertCurrent);
    notifyWaitAdmission();
    const row = await this.readWaitObservation(event, event.eventId);
    if (row && (row.executorId !== event.executorId || row.eventType !== event.eventType || row.result !== event.result)) {
      throw new Error('Task inbox observation ID already bound to another event');
    }
    return row;
  }

  async readWaitObservation(scope: InboxWaitScope, eventId: string): Promise<InboxWaitObservation | undefined> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<InboxWaitObservation>(`SELECT ${WAIT_OBSERVATION_COLUMNS},
      w.event_id AS eventId, w.result FROM task_inbox_observations w ${CURRENT_WAIT_SESSION}
      WHERE ${WAIT_SCOPE} AND w.event_id = ?`, [...waitScopeArgs(scope), eventId]);
    this.assertCurrent();
    return row;
  }

  async readWaitObservations(scope: InboxWaitScope): Promise<InboxWaitObservation[]> {
    this.assertCurrent();
    const rows = await this.owner.client.query<InboxWaitObservation>(`SELECT ${WAIT_OBSERVATION_COLUMNS},
      w.event_id AS eventId, w.result FROM task_inbox_observations w ${CURRENT_WAIT_SESSION}
      WHERE ${WAIT_SCOPE} ORDER BY w.rowid`, waitScopeArgs(scope));
    this.assertCurrent();
    return rows;
  }

  async cancelWait(scope: InboxWaitScope): Promise<boolean> {
    this.assertCurrent();
    for (const listener of waitCancellationListeners) {
      try { listener(scope); } catch { }
    }
    const result = await this.owner.client.exec(`UPDATE task_inbox_waits SET state = 'cancelled'
      WHERE session_id = ? AND wait_id = ? AND cleared_at IS ? AND state <> 'cancelled'`,
    waitScopeArgs(scope), this.assertCurrent);
    this.assertCurrent();
    return result.changes === 1;
  }

  async pendingWaitWakes(messageId?: string): Promise<InboxWaitWake[]> {
    this.assertCurrent();
    const rows = await this.owner.client.query<InboxIngressRecord & InboxWaitWake['observation']>(`SELECT
      i.source, i.message_id AS messageId, i.authority, COALESCE(json_extract(i.payload, '$[0].value'), '') AS payload,
      i.phase, i.updated_at AS acceptedAt, ${WAIT_OBSERVATION_COLUMNS}, w.event_id AS eventId
      FROM agent_input_queue_snapshots i JOIN task_inbox_waits t
        ON i.authority = t.session_id AND i.message_id = json_array(t.session_id, t.wait_id)
      JOIN task_inbox_observations w ON w.session_id = t.session_id AND w.wait_id = t.wait_id
        AND w.event_id = t.matched_event_id AND w.cleared_at IS t.cleared_at
      ${CURRENT_WAIT_SESSION}
      WHERE i.source = ? AND i.phase IN ('pending', 'claimed') AND t.state = 'matched'
        AND (? IS NULL OR i.message_id = ?) ORDER BY i.updated_at, i.rowid`,
    [WAIT_WAKE_SOURCE, messageId ?? null, messageId ?? null]);
    this.assertCurrent();
    return rows.map(({ sessionId, waitId, clearedAt, executorId, eventType, eventId, ...row }) => ({
      row,
      target: { sessionId, clientId: `${WAIT_WAKE_SOURCE}:${createHash('sha256').update(row.messageId).digest('hex')}` },
      observation: { sessionId, waitId, clearedAt, executorId, eventType, eventId },
    }));
  }

  async read(source: string, messageId: string): Promise<InboxIngressRecord | undefined> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<InboxIngressRecord>(`${SELECT} WHERE source = ? AND message_id = ?`, [source, messageId]);
    this.assertCurrent();
    return row;
  }

  async deliveryTarget(source: string, messageId: string): Promise<InboxTarget | undefined> {
    this.assertCurrent();
    const target = await this.owner.client.queryOne<{ sessionId: string | null; clientId: string | null }>(
      'SELECT target_session_id AS sessionId, target_client_id AS clientId FROM agent_input_queue_snapshots WHERE source = ? AND message_id = ?',
      [source, messageId]);
    this.assertCurrent();
    return target?.sessionId && target.clientId ? { sessionId: target.sessionId, clientId: target.clientId } : undefined;
  }

  async backgroundReportTarget(sessionId: string, scheduleId: string): Promise<{ status: string; clearedAt: number | null; clientId?: string } | undefined> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<{ status: string; clearedAt: number | null; clientId?: string }>(`SELECT status, cleared_at AS clearedAt,
      (SELECT client_id FROM messages WHERE session_id = sessions.id AND role IN ('user', 'message_tombstone') AND client_id IS NOT NULL
        AND json_extract(CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END, '$.origin.kind') = 'scheduler'
        AND json_extract(CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END, '$.origin.scheduleId') = ? LIMIT 1) AS clientId
      FROM sessions WHERE id = ?`, [scheduleId, sessionId]);
    this.assertCurrent();
    return row;
  }

  async retain(source: string, messageId: string, authority: string, payload: string, aliases: string[] = []): Promise<InboxIngressRecord> {
    this.assertCurrent();
    if (!source || !messageId || !authority || !payload || Buffer.byteLength(payload) > MAX_PENDING_BYTES) {
      throw new Error('Invalid task inbox message');
    }
    const size = Buffer.byteLength(payload);
    if (aliases.length) {
      const ids = [...new Set(aliases.filter(id => id !== messageId))];
      await this.owner.client.exec(`WITH candidate(id, body, phase) AS (
        SELECT ?, ?, 'pending' UNION ALL SELECT value, '[]', 'settled' FROM json_each(?)
      ), eligible AS MATERIALIZED (
        SELECT * FROM candidate WHERE ? + COALESCE((SELECT SUM(length(CAST(${BODY} AS BLOB)))
          FROM agent_input_queue_snapshots WHERE source IS NOT NULL AND phase <> 'settled'), 0) <= ?
          AND NOT EXISTS (SELECT 1 FROM agent_input_queue_snapshots WHERE source = ?
            AND message_id IN (SELECT id FROM candidate))
      )
      INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase)
      SELECT ?, id, ?, body, ?, phase FROM eligible WHERE true`,
      [messageId, encode(payload), JSON.stringify(ids), size, MAX_PENDING_BYTES, source, source, authority, Date.now()], this.assertCurrent);
    } else await this.owner.client.exec(`INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase)
      SELECT ?, ?, ?, ?, ?, 'pending' WHERE ? + COALESCE((SELECT SUM(length(CAST(${BODY} AS BLOB)))
      FROM agent_input_queue_snapshots WHERE source IS NOT NULL AND phase <> 'settled'), 0) <= ?
      ON CONFLICT(source, message_id) DO NOTHING`,
    [source, messageId, authority, encode(payload), Date.now(), size, MAX_PENDING_BYTES], this.assertCurrent);
    const row = await this.read(source, messageId);
    if (!row) throw new Error('Task inbox capacity exceeded');
    if (row.authority !== authority) throw new Error('Task inbox message authority changed');
    return row;
  }

  async retainResident(source: string, messageId: string, authority: string, payload: string,
    fence: { scheduleId: string; generation: number }, target?: InboxTarget & { clearedAt: number | null },
    assertAuthorized?: () => void): Promise<InboxIngressRecord> {
    this.assertCurrent();
    if (!source || !messageId || !authority || !payload || Buffer.byteLength(payload) > MAX_PENDING_BYTES ||
      !fence.scheduleId || !Number.isSafeInteger(fence.generation) || fence.generation <= 0) {
      throw new Error('Invalid resident task inbox message');
    }
    await this.owner.client.exec(`INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase, target_session_id, target_client_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (? IS NULL OR EXISTS (
        SELECT 1 FROM sessions WHERE id = ? AND status = 'active' AND cleared_at IS ?
      )) AND EXISTS (
        SELECT 1 FROM schedules WHERE id = ? AND status = 'active' AND (expire_at IS NULL OR expire_at > unixepoch('subsec') * 1000) AND json_valid(resident_lease)
          AND json_extract(resident_lease, '$.generation') = ?
          AND json_extract(resident_lease, '$.state') = 'ready'
      ) AND ? + COALESCE((SELECT SUM(length(CAST(${BODY} AS BLOB)))
        FROM agent_input_queue_snapshots WHERE source IS NOT NULL AND phase <> 'settled'), 0) <= ?
      ON CONFLICT(source, message_id) DO NOTHING`,
    [source, messageId, authority, encode(payload), Date.now(), target ? 'claimed' : 'pending', target?.sessionId ?? null,
      target?.clientId ?? null, target?.sessionId ?? null, target?.sessionId ?? null, target?.clearedAt ?? null, fence.scheduleId, fence.generation,
      Buffer.byteLength(payload), MAX_PENDING_BYTES], () => { this.assertCurrent(); assertAuthorized?.(); });
    const row = await this.read(source, messageId);
    if (!row) throw Object.assign(new Error('Resident lease is not current or task inbox capacity exceeded'), { code: 'PRECONDITION_FAILED' });
    if (row.authority !== authority || (!target && row.phase !== 'settled' && row.payload !== payload)) {
      throw new Error('Task inbox message identity changed');
    }
    return row;
  }

  async retainedIdentities(source: string, messageIds: string[]): Promise<string[]> {
    if (!messageIds.length) return [];
    this.assertCurrent();
    const rows = await this.owner.client.query<{ messageId: string }>(
      'SELECT message_id AS messageId FROM agent_input_queue_snapshots WHERE source = ? AND message_id IN (SELECT value FROM json_each(?))',
      [source, JSON.stringify(messageIds)]);
    this.assertCurrent();
    return rows.map(row => row.messageId);
  }

  async rememberIdentity(source: string, messageId: string): Promise<void> {
    this.assertCurrent();
    await this.owner.client.exec(`INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase)
      VALUES (?, ?, 'identity', '[]', ?, 'settled') ON CONFLICT(source, message_id) DO NOTHING`,
      [source, messageId, Date.now()], this.assertCurrent);
    this.assertCurrent();
  }

  async pending(source: string, includeClaimed = false): Promise<InboxIngressRecord[]> {
    this.assertCurrent();
    const rows = await this.owner.client.query<InboxIngressRecord>(`${SELECT} WHERE source = ? AND (phase = 'pending' OR (? = 1 AND phase = 'claimed')) ORDER BY updated_at, rowid`, [source, includeClaimed ? 1 : 0]);
    this.assertCurrent();
    return rows;
  }

  private async transition(row: InboxIngressRecord, phase: InboxIngressRecord['phase'], payload: string,
    assertAuthorized?: () => void, target?: InboxTarget): Promise<boolean> {
    const check = () => { this.assertCurrent(); assertAuthorized?.(); };
    check();
    const result = await this.owner.client.exec(`UPDATE agent_input_queue_snapshots SET phase = ?, payload = ?,
      target_session_id = CASE WHEN ? = 'pending' THEN NULL ELSE COALESCE(?, target_session_id) END,
      target_client_id = CASE WHEN ? = 'pending' THEN NULL ELSE COALESCE(?, target_client_id) END
      WHERE source = ? AND message_id = ? AND authority = ? AND phase = ? AND ${BODY} = ?`,
    [phase, encode(payload), phase, target?.sessionId ?? null, phase, target?.clientId ?? null, row.source, row.messageId, row.authority, row.phase, row.payload], check);
    check();
    return result.changes === 1;
  }

  updatePayload(row: InboxIngressRecord, payload: string, assertAuthorized: () => void): Promise<boolean> {
    return row.phase === 'pending' ? this.transition(row, 'pending', payload, assertAuthorized) : Promise.resolve(false);
  }

  claim(row: InboxIngressRecord, assertAuthorized: () => void, payload = row.payload, target?: InboxTarget): Promise<boolean> {
    return row.phase === 'pending' ? this.transition(row, 'claimed', payload, assertAuthorized, target) : Promise.resolve(false);
  }

  updateClaim(row: InboxIngressRecord, payload: string, assertAuthorized: () => void): Promise<boolean> {
    return row.phase === 'claimed' ? this.transition(row, 'claimed', payload, assertAuthorized) : Promise.resolve(false);
  }

  requeueClaim(row: InboxIngressRecord, payload: string, assertAuthorized: () => void): Promise<boolean> {
    return row.phase === 'claimed' ? this.transition(row, 'pending', payload, assertAuthorized) : Promise.resolve(false);
  }

  settleRecord(row: InboxIngressRecord, assertAuthorized?: () => void): Promise<boolean> {
    return this.transition(row, 'settled', '', assertAuthorized);
  }

  async settleIfDelivered(row: InboxIngressRecord, target: { sessionId: string; clientId: string },
    assertAuthorized: () => void, readReceipt = readInboxDeliveryReceipt): Promise<boolean> {
    if (row.phase !== 'claimed') return false;
    this.assertCurrent(); assertAuthorized();
    const state = await readReceipt(target.sessionId, target.clientId);
    this.assertCurrent(); assertAuthorized();
    return state !== 'unknown' && await this.settleRecord(row, assertAuthorized);
  }

  async settle(source: string, messageId: string, authority?: string): Promise<void> {
    this.assertCurrent();
    await this.owner.client.exec(`UPDATE agent_input_queue_snapshots SET phase = 'settled', payload = '[]'
      WHERE source = ? AND message_id = ? AND (? IS NULL OR authority = ?)`,
    [source, messageId, authority ?? null, authority ?? null], this.assertCurrent);
    this.assertCurrent();
  }
}

export function getTaskInboxIngress(): TaskInboxIngress {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('Task inbox database not ready');
  return new TaskInboxIngress(owner);
}
