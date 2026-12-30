import type Database from 'better-sqlite3';

export interface TaskImageRef {
  id: string;
  hash: string;
  ext: string;
  mimeType: string;
  bytes: number;
}

export function insertTaskImageRefs(db: Database.Database, session: string, refs: TaskImageRef[]) {
  if (!Array.isArray(refs) || !refs.length || refs.length > 128) throw new Error('MIGRATION_ID_CONFLICT');
  const insert = db.prepare(
    "INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, origin_kind, created_at) " +
    "SELECT ?, hash, 'session-attachment', ?, ?, 'user', ? FROM media_blobs " +
    "WHERE hash=? AND ext=? AND mime_type=? AND bytes=? AND is_cache=0",
  );
  const seen = new Set<string>();
  for (const { id, hash, ext, mimeType, bytes } of refs) {
    if (seen.has(hash) || insert.run(id, session, session, Date.now(), hash, ext, mimeType, bytes).changes !== 1)
      throw new Error('MIGRATION_ID_CONFLICT');
    seen.add(hash);
  }
}

export function copyForkedImageRefs(
  db: Database.Database, source: string, fork: string,
  messages: ReadonlyArray<{ content: string; agent_meta: string | null }>,
) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_refs'").get()) return;
  const owned = "FROM media_refs WHERE ref_kind IN ('session-attachment', 'import') AND ref_id = ?";
  if (!db.prepare('SELECT 1 ' + owned).get(source)) return;
  const used = new Set<string>();
  for (const message of messages) {
    for (const text of [message.content, message.agent_meta ?? '']) {
      for (const match of text.matchAll(/(?:[\\/]|%2F|%5C)([0-9a-f]{64})\./g)) used.add(match[1]);
    }
  }
  const copy = db.prepare(
    'INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, origin_kind, origin_id, label, created_at) ' +
    'SELECT lower(hex(randomblob(16))), hash, ref_kind, ?, CASE WHEN origin_session_id IS NULL THEN NULL ELSE ? END, ' +
    'origin_kind, origin_id, label, ? ' + owned + ' AND hash = ?',
  );
  for (const hash of used) copy.run(fork, fork, Date.now(), source, hash);
}
