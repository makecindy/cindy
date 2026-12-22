import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { admitHostProfile } from '../agent/handover-admission.js';
import { importLinuxProfileOnce } from '../agent/linux-profile-import.js';

const [root, operation] = process.argv.slice(2);
const source = join(root, 'legacy');
if (operation === 'desktop') {
  const db = new DatabaseSync(join(source, 'cindy-owner.db'));
  db.exec('PRAGMA wal_autocheckpoint=0; CREATE TABLE attachments(data BLOB); INSERT INTO attachments VALUES (zeroblob(65536))');
  db.prepare('PRAGMA wal_checkpoint(RESTART)').get();
  db.exec("INSERT INTO messages VALUES ('committed in WAL')");
  process.kill(process.pid, 'SIGKILL');
} else {
  const target = join(root, 'CindyHost', 'global');
  let checks = 0;
  await admitHostProfile(target, join(root, 'drizzle'), {
    target, importSource: source,
    assertCurrent() {},
    prepareProfile: () => importLinuxProfileOnce(source, target, () => {}),
    async verifyRetirement(profile) {
      if (++checks === 2) process.kill(process.pid, 'SIGKILL');
      return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  });
}
