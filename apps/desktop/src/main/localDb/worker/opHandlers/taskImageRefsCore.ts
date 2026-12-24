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
