import { DatabaseSync } from 'node:sqlite';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Only query benchmark session aggregates. Never open identity stores or export content.
export async function sessionStorage(profile, sid) {
  const result = [];
  for (const file of await readdir(profile, { withFileTypes: true })) {
    if (!file.isFile() || !/^cindy-[a-z0-9_-]+\.db$/i.test(file.name)) continue;
    let db;
    try {
      db = new DatabaseSync(path.join(profile, file.name), { readOnly: true });
      const item = db
        .prepare(
          'select count(*) as rows, coalesce(sum(length(cast(content as blob))),0) as contentBytes from messages where session_id=?',
        )
        .get(sid);
      result.push({ file: createHash('sha256').update(file.name).digest('hex'), ...item });
    } catch (e) {
      result.push({ error: e.code ?? 'sqlite-unavailable' });
    } finally {
      db?.close();
    }
  }
  return result;
}
