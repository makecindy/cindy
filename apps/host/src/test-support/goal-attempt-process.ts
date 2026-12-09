// Each invocation is a separate Host lifetime. The vendor database is only an
// observer of calls; the recovering process never uses it to decide what to do.
import Database from 'better-sqlite3';
import path from 'node:path';
import { dispatchGoalAttempt, recoverGoalAttempt } from '../../../desktop/src/main/goal-host/goalRecoveryCore.ts';

const [root, phase] = process.argv.slice(2);
const db = new Database(path.join(root, 'owner.db'));
const vendor = new Database(path.join(root, 'vendor.db'));
db.exec("CREATE TABLE IF NOT EXISTS goal (status TEXT, marker INTEGER, record TEXT, lifecycle TEXT)");
db.exec("INSERT INTO goal SELECT 'paused', 10, NULL, 'goal-1' WHERE NOT EXISTS (SELECT 1 FROM goal)");
vendor.exec('CREATE TABLE IF NOT EXISTS sends (kind TEXT)');
const attempt = {
  databaseId: 'owner-db-1', sessionId: 'task', lifecycleId: 'goal-1',
  operationId: 'edit-1', interruptedAt: 10, turnStartedAt: 20,
};
db.exec(`CREATE TABLE IF NOT EXISTS audit (action TEXT);
  CREATE TRIGGER IF NOT EXISTS observed_activation AFTER UPDATE OF status ON goal WHEN new.status='active'
    BEGIN INSERT INTO audit VALUES ('activated'); END;
  CREATE TRIGGER IF NOT EXISTS observed_cleanup AFTER UPDATE OF record ON goal WHEN old.record IS NOT NULL AND new.record IS NULL
    BEGIN INSERT INTO audit VALUES ('cleaned'); END;`);
type GoalRow = { status: string; marker: number; record: string | null; lifecycle: string };
const owned = "lifecycle = json_extract(record,'$.lifecycleId') AND json_extract(record,'$.operationId') = ?";
function requireOne(write: Database.RunResult, operation: string) {
  if (write.changes !== 1) throw new Error(operation + ' lost ownership');
}
function activate(id: string) {
  db.transaction(() => {
    const row = db.prepare<[string], Pick<GoalRow, 'status'>>("SELECT status FROM goal WHERE " + owned + " AND json_extract(record,'$.phase')='accepted'").get(id);
    if (!row) throw new Error('activation lost ownership');
    if (row.status === 'active') return;
    requireOne(db.prepare("UPDATE goal SET status='active' WHERE status='paused' AND " + owned).run(id), 'activation');
  })();
  if (phase === 'after-activation') process.exit(74);
}
function remove(id: string) {
  requireOne(db.prepare('UPDATE goal SET record=NULL WHERE ' + owned).run(id), 'cleanup');
}
if (phase === 'replace-before-receipt') {
  db.exec(`CREATE TRIGGER replace_attempt AFTER UPDATE OF marker ON goal
    BEGIN UPDATE goal SET record=json_set(record,'$.operationId','new-operation'); END;`);
}
if (phase === 'replace-before-active') {
  db.exec(`CREATE TRIGGER replace_goal AFTER UPDATE OF record ON goal WHEN json_extract(new.record,'$.phase')='accepted'
    BEGIN UPDATE goal SET lifecycle='replacement'; END;`);
}
if (phase === 'replace-before-cleanup') {
  db.exec(`CREATE TRIGGER replace_active_attempt AFTER UPDATE OF status ON goal WHEN new.status='active'
    BEGIN UPDATE goal SET status='paused', record=json_set(record,'$.operationId','new-operation','$.phase','attempting'); END;`);
}
if (phase === 'restart') {
  const row = db.prepare<[], GoalRow>('SELECT * FROM goal').get();
  if (!row) throw new Error('Missing goal fixture');
  const record = row.record === null ? null : JSON.parse(row.record);
  const action = recoverGoalAttempt({ ...attempt, lifecycleId: row.lifecycle, interruptedAt: row.marker }, record);
  if (action === 'settle-accepted') {
    activate(record.operationId);
    remove(record.operationId);
  }
  if (action === 'ordinary' && row.status === 'paused') {
    vendor.exec("INSERT INTO sends VALUES ('ordinary')");
    db.exec("UPDATE goal SET status = 'active'");
  }
} else if (phase !== 'untouched') {
  await dispatchGoalAttempt(attempt, {
    assertCurrent() {},
    async claim(record) {
      requireOne(db.prepare('UPDATE goal SET record=? WHERE record IS NULL AND lifecycle=?')
        .run(JSON.stringify(record), record.lifecycleId), 'claim');
    },
    async send(marker) {
      db.prepare('UPDATE goal SET marker=?').run(marker);
      if (phase === 'before-send') process.exit(71);
      vendor.exec("INSERT INTO sends VALUES ('goal')");
      if (phase === 'after-send') process.exit(72);
      return 'accepted';
    },
    async markAccepted(id) {
      requireOne(db.prepare("UPDATE goal SET record=json_set(record,'$.phase','accepted') WHERE "
        + owned + " AND json_extract(record,'$.phase')='attempting'").run(id), 'receipt');
      if (phase === 'after-receipt') process.exit(73);
    },
    async activate(id) { activate(id); },
    async remove(id) { remove(id); },
  });
}
vendor.close();
db.close();
