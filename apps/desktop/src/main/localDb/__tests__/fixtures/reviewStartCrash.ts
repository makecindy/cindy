import fs from 'node:fs';
import Database from 'better-sqlite3';
import { tx } from '../../worker/opHandlers/tx.js';

const [file, action, encoded] = process.argv.slice(2);
const db = new Database(file, { fileMustExist: true });
const reservation = JSON.parse(encoded);
db.function('terminate_here', () => {
  fs.writeSync(2, 'inside SQLite write\n');
  process.kill(process.pid, 'SIGKILL');
});
const reserving = action === 'reserve';
const table = reserving ? 'review_start_receipts' : 'messages';
db.exec('CREATE TEMP TRIGGER crash BEFORE INSERT ON ' + table + ' BEGIN SELECT terminate_here(); END');
const args = reserving ? reservation : {
  ...reservation, action, revision: 0, messageId: 'card', targetKind: 'task', agentKind: 'cc',
  token: db.prepare('SELECT original_token FROM review_start_receipts').pluck().get(),
};
tx(db, { name: 'reviewStart.receipt', args });
throw new Error('Crash point was not reached');
