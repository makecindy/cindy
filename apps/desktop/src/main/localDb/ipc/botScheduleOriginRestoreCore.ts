import { createHash } from 'node:crypto';
import type { ScheduleReplyOrigins } from '../../scheduler-host/replyOrigin.js';
import type { CanonicalScheduleOrigin } from '../client/tx/types.js';
import type { BotCanonicalRotationPorts } from './botCanonicalRotationCore.js';

export interface ScheduleOriginRestorePorts {
  onScheduleChanged(scheduleId: string): void;
  getScheduleReplyOrigins(): Pick<ScheduleReplyOrigins, 'snapshotForRestore' | 'restoreCanonicalTarget'>;
}

type Ports = BotCanonicalRotationPorts & ScheduleOriginRestorePorts;
const replayed = new WeakSet<Ports['client']>();

export async function captureScheduleOrigins(ports: Ports, previousIds: string[]): Promise<CanonicalScheduleOrigin[]> {
  const rows = await ports.client.query<{ scheduleId: string; previousSessionId: string }>(
    `SELECT id AS scheduleId, target_session_id AS previousSessionId FROM schedules
      WHERE status IN ('active', 'paused') AND target_session_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(previousIds)],
  );
  if (rows.length) replayed.delete(ports.client);
  const snapshots: CanonicalScheduleOrigin[] = [];
  for (const row of rows) {
    ports.assertCurrent();
    try {
      const snapshot = await ports.getScheduleReplyOrigins().snapshotForRestore(row.scheduleId, row.previousSessionId);
      if (snapshot) snapshots.push({ ...row, ...snapshot });
    } catch (error) {
      ports.assertCurrent();
      if (!(error instanceof SyntaxError) && !(error instanceof Error && error.message === 'CHANNEL_REPLY_SOURCE_INVALID')) {
        throw error;
      }
      ports.log?.warn?.('Skipped unreadable schedule reply origin during canonical restore');
    }
  }
  return snapshots;
}

interface OriginMove {
  scheduleId: string;
  previousSessionId: string;
  targetSessionId: string;
  digest: string;
  messageId: string | null;
  inputDigest: string | null;
  botId: string;
}

async function resolveMovedInput(ports: Ports, move: OriginMove, original: string | null) {
  ports.assertCurrent();
  const row = await ports.client.queryOne<{ clientId: string | null; meta: string | null }>(
    `SELECT m.client_id AS clientId, m.agent_meta AS meta FROM schedules s
       JOIN bot_session_links l ON l.session_id = s.target_session_id AND l.role = 'canonical'
       JOIN bot_profiles b ON b.id = l.bot_id AND b.canonical_session_id = l.session_id AND b.status = 'active'
       LEFT JOIN messages m ON m.session_id = l.session_id AND m.id = ? AND m.role = 'user' AND m.rewind_at IS NULL
      WHERE s.id = ? AND s.status IN ('active', 'paused') AND s.target_session_id = ? AND l.bot_id = ?`,
    [move.messageId, move.scheduleId, move.targetSessionId, move.botId],
  );
  ports.assertCurrent();
  if (!row) return undefined;
  if (original === null) return move.messageId === null && move.inputDigest === null ? null : undefined;
  if (!move.messageId || !row.meta || createHash('sha256').update(row.meta).digest('hex') !== move.inputDigest) {
    return undefined;
  }
  const im = JSON.parse(row.meta)?.imSource?.im;
  if (typeof im !== 'string' || !im.trim()) return undefined;
  if (row.clientId !== original && row.clientId !== `restored:${move.previousSessionId}:${move.messageId}:${original}`) {
    return undefined;
  }
  return row.clientId;
}

export async function replayScheduleOriginMoves(ports: Ports, changed: ReadonlySet<string>): Promise<void> {
  ports.assertCurrent();
  if (changed.size === 0 && replayed.has(ports.client)) return;
  replayed.delete(ports.client);
  let retry = false;
  const moves = await ports.client.query<OriginMove>(
    `SELECT e.bot_id AS botId, e.session_id AS targetSessionId,
            json_extract(j.value, '$.scheduleId') AS scheduleId,
            json_extract(j.value, '$.previousSessionId') AS previousSessionId,
            json_extract(j.value, '$.digest') AS digest,
            json_extract(j.value, '$.messageId') AS messageId,
            json_extract(j.value, '$.inputDigest') AS inputDigest
       FROM bot_profiles b JOIN bot_lifecycle_events e
         ON e.bot_id = b.id AND e.session_id = b.canonical_session_id,
            json_each(CASE WHEN json_valid(e.payload_json) THEN e.payload_json END, '$.replyOriginMoves') j
      WHERE e.event_type = 'canonical-rotation-reverted' AND j.type = 'object'`,
  );
  const check = () => { ports.assertCurrent(); ports.assertWritable?.(); };
  for (const move of moves) {
    check();
    if (typeof move.scheduleId !== 'string' || typeof move.previousSessionId !== 'string' ||
        !move.scheduleId || !move.previousSessionId || !move.targetSessionId || !move.digest ||
        move.previousSessionId === move.targetSessionId) continue;
    try {
      await ports.getScheduleReplyOrigins().restoreCanonicalTarget(
        move.scheduleId, move.previousSessionId, move.targetSessionId, move.digest,
        clientId => resolveMovedInput(ports, move, clientId), check,
      );
    } catch {
      check();
      retry = true;
      ports.log?.warn?.('Schedule reply origin synchronization postponed after canonical restore');
    }
  }
  if (!retry) replayed.add(ports.client);
  for (const scheduleId of changed) {
    ports.assertCurrent();
    ports.onScheduleChanged(scheduleId);
  }
}
