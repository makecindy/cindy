import { botDmThreadAuthoritySql } from '../localDb/botDmThreadAuthorityCore.js';
import type { DbClient } from '../localDb/client/DbClient.js';

const privateTopicTaskReturnSql = `
  SELECT task.created_at AS createdAt, topic.cleared_at AS topicClearedAt,
    json_array(task.created_at, task.cleared_at, task.created_by_session, task.permission_mode, task.plan_mode_enabled,
      topic.created_at, topic.cleared_at, link.id, link.route_key,
      authority.botId, authority.rootSessionId, authority.clearedAt) AS binding
  FROM sessions task
  JOIN sessions topic ON topic.id = ?
  JOIN bot_session_links link ON link.session_id = topic.id AND link.role = 'thread'
  JOIN (${botDmThreadAuthoritySql}) authority ON authority.botId = link.bot_id
  WHERE task.id = ? AND link.bot_id = ?
    AND (task.status = 'active' OR (? AND task.status = 'archived')) AND task.source = 'desktop'
    AND task.remote_host_id IS NULL AND (task.orca_role IS NULL OR task.orca_role = 'lead')
    AND task.parent_session_id IS NULL AND task.forked_at_message_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM bot_session_links WHERE session_id = task.id)
    AND NOT EXISTS (SELECT 1 FROM schedules WHERE target_session_id = task.id)
    AND NOT EXISTS (SELECT 1 FROM schedule_runs WHERE session_id = task.id)
    AND task.created_at > COALESCE(authority.clearedAt, 0)
    AND (? OR CASE WHEN json_valid(task.created_by_session) THEN
      json_extract(task.created_by_session, '$.kind') = 'session'
      AND json_type(task.created_by_session, '$.deviceId') IS NULL
      AND json_type(task.created_by_session, '$.sessionId') = 'text'
      AND json_extract(task.created_by_session, '$.sessionId') = topic.id
      AND (json_type(task.created_by_session, '$.botId') IS NULL
        OR (json_type(task.created_by_session, '$.botId') = 'text'
          AND json_extract(task.created_by_session, '$.botId') = link.bot_id))
    ELSE 0 END)
  LIMIT 1`;

export async function capturePrivateTopicTaskReturn(params: {
  owner(): { client: Pick<DbClient, 'queryOne'> } | null;
  sender: string;
  topic: string;
  botId: string;
  currentReceipt: boolean;
  topicClearBoundary(): number | null;
  shadowed(): boolean;
}) {
  const owner = params.owner();
  if (!owner) return null;
  const { topic, sender, botId, currentReceipt } = params;
  if (sender.includes('::') || topic.includes('::')) return null;
  const read = (phase: 'enqueue' | 'delivery') => owner.client.queryOne<{ createdAt: number; topicClearedAt: number | null; binding: string }>(
    privateTopicTaskReturnSql, [topic, topic, sender, botId, Number(phase === 'delivery'), Number(currentReceipt)],
  );
  const initial = await read('enqueue');
  if (!initial) return null;
  const boundary = Math.max(initial.topicClearedAt ?? 0, params.topicClearBoundary() ?? 0);
  const current = () => owner === params.owner() && !params.shadowed() && (params.topicClearBoundary() ?? 0) <= boundary;
  if (!current() || initial.createdAt <= boundary) return null;
  function assertCurrent() {
    if (!current()) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }
  return {
    assertCurrent,
    async validate(phase: 'enqueue' | 'delivery') {
      assertCurrent();
      if ((await read(phase))?.binding !== initial.binding) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      assertCurrent();
    },
  };
}
