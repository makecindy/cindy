import { DatabaseSync } from 'node:sqlite';
import type { MigrationRuntimeIdentity } from './migrationRunner';

interface Inspection {
  uri: string;
  migrations: MigrationRuntimeIdentity[];
  schema: number;
}

function inspect({ uri, migrations, schema }: Inspection): boolean {
  const db = new DatabaseSync(uri, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const core = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type='table' AND rootpage>0 AND name IN ('migration_meta','migration_history','sessions','messages')`).get();
    if (core?.n !== 4) return false;
    db.prepare('SELECT sessions.id, messages.id FROM sessions JOIN messages ON messages.session_id=sessions.id LIMIT 0').get();
    const value = db.prepare("SELECT value FROM migration_meta WHERE key='schema_version'").get()?.value;
    if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) return false;
    const version = Number(value);
    if (version > schema || migrations[version]?.seq !== version) return false;
    let count = 0;
    for (const row of db.prepare('SELECT seq, file_name, content_hash FROM migration_history ORDER BY seq').iterate()) {
      const expected = migrations[count++];
      if (!expected || count > version + 1 || row.seq !== expected.seq ||
          row.file_name !== expected.fileName || row.content_hash !== expected.sqlHash) return false;
    }
    return count === version + 1 && db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok';
  } finally {
    db.close();
  }
}

interface ProbePort {
  once(event: 'message', listener: (event: { data: Inspection }) => void): void;
  postMessage(message: boolean | 'ready' | 'error'): void;
}

const port = (process as unknown as { parentPort: ProbePort }).parentPort;
port.once('message', ({ data }) => {
  try {
    port.postMessage(inspect(data));
  } catch (error) {
    const sqlite = error as { errcode?: number; message?: string };
    const invalid = [11, 26].includes((sqlite.errcode ?? 0) & 255) || /^no such (table|column): /.test(sqlite.message ?? '');
    port.postMessage(invalid ? false : 'error');
  }
});
port.postMessage('ready');
