import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { readPluginTaskConfig, writePluginTaskConfig } from '../../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { pluginTaskRetirementSql } from '../../../../desktop/src/main/maker-ipc/pluginTaskWriterCore.js';
import { transportCloseSql } from '../../../../desktop/src/main/sharedTaskRetirementProofCore.js';
import { measurePreferenceWrite } from '../../test-support/plugin-write-latency.js';
import { admitRetiredPluginWriter, capturePluginTaskWriter } from './pluginTaskRetirementCore.js';

async function retire(root: string, scenario: string) {
  const loaders = ['--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs'];
  if (process.env.CINDY_TEST_SLOW_FS === '1') loaders.push('--import', './src/loaders/test-slow-fs.ts');
  const child = fork(new URL('../../test-support/plugin-writer-retire.ts', import.meta.url), [root, scenario], {
    execArgv: loaders, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const [code, signal] = await once(child, 'exit');
  assert.equal(signal, null);
  assert.equal(code, 0);
  return child.pid;
}

test('a retired desktop writer admits one owner on the original exclusive lease only', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'task-writer-')));
  const cleanup: Array<() => void> = [() => rmSync(root, { recursive: true, force: true })];
  t.after(() => {
    const errors: unknown[] = [];
    for (const dispose of cleanup) {
      try { dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Failed to retire plugin writer fixture');
  });
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'A', true);
  const nativeReceipt = process.platform === 'darwin';
  if (nativeReceipt) {
    const refused = await retire(root, 'replace');
    const accepted = await retire(root, 'drain');
    t.diagnostic(JSON.stringify({ refused, accepted, host: process.pid }));
  } else {
    writePluginTaskConfig('plugin', { model: 'kept', permissionMode: 'ask' });
  }
  const db = new DatabaseSync(join(root, 'handover-reboot.sqlite'));
  cleanup.unshift(() => db.close());
  const occupancy = await acquireHostAdmission(root, {
    async verifyRetirement(profile) { assert.equal(profile, root); },
    async fenceDatabases(profile) { assert.equal(profile, root); },
  }, true);
  cleanup.unshift(() => occupancy.release());
  const lease = occupancy.admission!;
  let valid = true;
  let owner = { dataOwnerId: 'A', ownerGeneration: 17 };
  const current = () => owner;
  const verify = () => { if (!valid) throw Error('retired'); };
  if (!nativeReceipt) {
    db.exec(transportCloseSql(['id', 'boot', 'scope', 'identity', 'A'], 8, undefined));
    db.exec(pluginTaskRetirementSql());
  }
  db.exec('SAVEPOINT legacy; DROP TABLE plugin_task_retirement');
  admitRetiredPluginWriter(lease, db, 'A', verify);
  assert.equal(capturePluginTaskWriter(lease, current), null);
  db.exec('ROLLBACK TO legacy; RELEASE legacy');
  admitRetiredPluginWriter(lease, db, 'B', verify);
  assert.equal(capturePluginTaskWriter(lease, current), null);
  admitRetiredPluginWriter(lease, db, 'A', verify);
  assert.throws(() => admitRetiredPluginWriter(lease, db, 'A', verify));
  const check = capturePluginTaskWriter(lease, current);
  assert.ok(check);
  const config = readPluginTaskConfig('plugin', { allowMigrate: false });
  assert.deepEqual(config, { model: 'kept', permissionMode: 'ask' });
  const latency = measurePreferenceWrite(t, 'handover-pref');
  check();
  latency.measure(() => writePluginTaskConfig('plugin', { ...config, permissionMode: 'acceptEdits' }));
  latency.verify();
  assert.equal(readPluginTaskConfig('plugin', { allowMigrate: false }).permissionMode, 'acceptEdits');
  for (const field of ['id', 'boot', 'scope', 'identity', 'owner', 'generation']) {
    db.exec(`SAVEPOINT altered; UPDATE plugin_task_retirement SET ${field}='other'`);
    assert.throws(check);
    db.exec('ROLLBACK TO altered; RELEASE altered');
  }
  db.exec('SAVEPOINT duplicate; INSERT INTO plugin_task_retirement SELECT * FROM plugin_task_retirement');
  assert.throws(check);
  db.exec('ROLLBACK TO duplicate; RELEASE duplicate');
  valid = false;
  assert.throws(check);
  valid = true;
  owner = { dataOwnerId: 'B', ownerGeneration: 18 };
  assert.throws(check);
  assert.equal(capturePluginTaskWriter(lease, current), null);
  owner = { dataOwnerId: 'A', ownerGeneration: 19 };
  assert.throws(check);
  assert.throws(() => capturePluginTaskWriter(lease, current));
});
