import type Database from 'better-sqlite3';

export function applyRestoredModelRoute(
  db: Database.Database, sessionId: string, route: Record<string, unknown>, expectedSdkSessionId: string,
  expectedClearedAt: number | null, updatedAt: number,
): number {
  const { from, to, agentKind, providerId, model } = route;
  const physical = (value: unknown) => typeof value === 'string' && value !== 'local' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!physical(from) || !physical(to) || from === to || !expectedSdkSessionId ||
      (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi') ||
      typeof model !== 'string' || !model || typeof providerId !== 'string' || !providerId) {
    throw new TypeError('Invalid restored model route');
  }
  const last = db.prepare('SELECT MAX(created_at) AS last FROM messages WHERE session_id = ?')
    .get(sessionId) as { last: number | null };
  const timestamp = Math.max(updatedAt, (expectedClearedAt ?? -1) + 1, (last.last ?? -1) + 1);
  const result = db.prepare(`UPDATE sessions SET agent_device_id = ?, sdk_session_id = NULL,
    context_tokens = 0, updated_at = ?, list_message_count = NULL
    WHERE id = ? AND status = 'active' AND source = 'desktop' AND remote_host_id IS NULL AND orca_role IS NULL
      AND cleared_at IS ? AND sdk_session_id = ? AND agent_device_id = ? AND agent_kind = ? AND model = ? AND provider_id = ?`)
    .run(to, timestamp, sessionId, expectedClearedAt, expectedSdkSessionId, from, agentKind, model, providerId);
  if (result.changes !== 1 || !Number.isSafeInteger(timestamp)) {
    throw Object.assign(new Error('Original model route changed'), { code: 'PRECONDITION_FAILED' });
  }
  return timestamp;
}
