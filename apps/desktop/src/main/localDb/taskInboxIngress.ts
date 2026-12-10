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

const BODY = "COALESCE(json_extract(payload, '$[0].value'), '')";
const SELECT = `SELECT source, message_id AS messageId, authority, ${BODY} AS payload, phase, updated_at AS acceptedAt FROM agent_input_queue_snapshots`;
const encode = (payload: string) => payload ? JSON.stringify([{ type: 'task-inbox-ingress', value: payload }]) : '[]';
const MAX_PENDING_BYTES = 128 * 1024 * 1024;

export class TaskInboxIngress {
  constructor(private readonly owner: CurrentDbClientSnapshot) {}

  private assertCurrent = (): void => {
    if (getCurrentDbClientSnapshot()?.clientEpoch !== this.owner.clientEpoch) throw new Error('Task inbox owner changed');
  };

  async read(source: string, messageId: string): Promise<InboxIngressRecord | undefined> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<InboxIngressRecord>(`${SELECT} WHERE source = ? AND message_id = ?`, [source, messageId]);
    this.assertCurrent();
    return row;
  }

  async backgroundReportTarget(sessionId: string, scheduleId: string): Promise<{ status: string; clientId?: string } | undefined> {
    this.assertCurrent();
    const row = await this.owner.client.queryOne<{ status: string; clientId?: string }>(`SELECT status,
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
