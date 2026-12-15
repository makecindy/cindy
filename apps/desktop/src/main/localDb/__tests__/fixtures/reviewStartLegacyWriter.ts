import Database from 'better-sqlite3';
import { prepareMigrationRuntimeManifest, readSchemaVersion } from '../../migrationRunner.js';
import { tryAcquireReviewSourceLease, releaseReviewSourceLease } from '../../../reviewer/reviewSourceLease.js';
import { tx } from '../../worker/opHandlers/tx.js';
import type { DbClient } from '../../client/DbClient.js';

const [file, previous] = process.argv.slice(2);
const db = new Database(file, { fileMustExist: true });
prepareMigrationRuntimeManifest(file, previous, readSchemaVersion(db));
const setTitle = db.prepare("UPDATE sessions SET title = ? WHERE id='source'");
const original = { sourceSessionId: 'source', owner: { instanceId: 'old-process', processId: process.pid },
  runId: 'legacy', createdAt: 102 };
const client = { tx: async (name: string, args: unknown) => tx(db, { name, args }) } as Pick<DbClient, 'tx'>;
db.exec('BEGIN');
process.send!({ version: readSchemaVersion(db) });
process.once('message', async () => {
  let code: string | undefined;
  try { setTitle.run('stale'); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
  db.exec('ROLLBACK');
  const changes = setTitle.run('confirmed').changes;
  const acquired = await tryAcquireReviewSourceLease(client, original);
  const released = await releaseReviewSourceLease(client, original);
  db.close();
  process.send!({ code, changes, acquired, released });
  process.disconnect!();
});
