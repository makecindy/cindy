import type Database from 'better-sqlite3';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { NativeRewindPoint } from '../../../../desktop/src/main/maker-orchestration/sessionRewindCommitCore.js';

export function writeNativeRewindPoint(db: Database.Database, messageId: string, point: NativeRewindPoint) {
  const { changes } = db.prepare(`UPDATE messages SET agent_meta = json_set(
    CASE WHEN json_valid(agent_meta) AND json_type(agent_meta) = 'object' THEN agent_meta ELSE '{}' END, '$.nativeRewindPoint', json(?))
    WHERE id = ? AND rewind_at IS NOT NULL`).run(JSON.stringify(point), messageId);
  if (changes !== 1) throw new Error('Rewound message changed');
}

export function readNativeRewindPoint(sessionId: string, sdkSessionId: string): string | undefined {
  const client = getCurrentDbClientSnapshot()?.client;
  return client?.withMemberDatabase?.(db => db.prepare(`SELECT json_extract(meta, '$.nativeRewindPoint.uuid') FROM (
    SELECT CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END AS meta, rewind_at, rowid AS position
    FROM messages WHERE session_id = ? AND rewind_at IS NOT NULL AND role = 'user')
    WHERE json_extract(meta, '$.nativeRewindPoint.sdkSessionId') = ?
    ORDER BY rewind_at DESC, position LIMIT 1`).pluck().get(sessionId, sdkSessionId) as string | undefined);
}
