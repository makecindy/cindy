// Each invocation is a separate Host lifetime. The vendor database is only an
// observer of calls; the recovering process never uses it to decide what to do.
import Database from 'better-sqlite3';
import path from 'node:path';
import { dispatchGoalAttempt, recoverGoalAttempt } from '../../../desktop/src/main/goal-host/goalRecoveryCore.ts';

const [root, phase] = process.argv.slice(2);
const db = new Database(path.join(root, 'owner.db'));
const vendor = new Database(path.join(root, 'vendor.db'));
db.exec("CREATE TABLE IF NOT EXISTS goal (status TEXT, marker INTEGER, record TEXT)");
db.exec("INSERT INTO goal SELECT 'paused', 10, NULL WHERE NOT EXISTS (SELECT 1 FROM goal)");
vendor.exec('CREATE TABLE IF NOT EXISTS sends (kind TEXT)');
const attempt = {
  databaseId: 'owner-db-1', sessionId: 'task', lifecycleId: 'goal-1',
  operationId: 'edit-1', interruptedAt: 10, turnStartedAt: 20,
};
const activate = () => db.exec("UPDATE goal SET status = 'active'");
if (phase === 'restart') {
  const row = db.prepare('SELECT * FROM goal').get();
  const action = recoverGoalAttempt({ ...attempt, interruptedAt: row.marker }, JSON.parse(row.record));
  if (action === 'settle-accepted') activate();
  if (action === 'ordinary' && row.status === 'paused') {
    vendor.exec("INSERT INTO sends VALUES ('ordinary')");
    db.exec("UPDATE goal SET status = 'active'");
  }
} else if (phase !== 'untouched') {
  await dispatchGoalAttempt(attempt, {
    assertCurrent() {},
    async claim(record) { db.prepare('UPDATE goal SET record=?').run(JSON.stringify(record)); },
    async send(marker) {
      db.prepare('UPDATE goal SET marker=?').run(marker);
      if (phase === 'before-send') process.exit(71);
      vendor.exec("INSERT INTO sends VALUES ('goal')");
      if (phase === 'after-send') process.exit(72);
      return 'accepted';
    },
    async markAccepted(id) {
      db.prepare("UPDATE goal SET record=json_set(record,'$.phase','accepted') WHERE json_extract(record,'$.operationId')=?").run(id);
      if (phase === 'after-receipt') process.exit(73);
    },
    activate,
    async remove(id) {
      db.prepare("UPDATE goal SET record=NULL WHERE json_extract(record,'$.operationId')=?").run(id);
    },
  });
}
vendor.close();
db.close();
