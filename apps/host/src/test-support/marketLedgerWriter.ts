import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PluginMarketLedger, type PluginMarketInstallationRecord } from '../../../desktop/src/main/plugin-market/ledger.ts';

const [file, action, barrier, payload] = process.argv.slice(2) as [string, string, string, string];
const record: PluginMarketInstallationRecord = JSON.parse(payload);
const ledger = new PluginMarketLedger(file);
const notify = (event: string) => fs.writeSync(1, event + '\n');
function pause() {
  notify('paused');
  const result = spawnSync(process.execPath, ['-e', "process.stdin.once('data', () => process.exit(0))"], {
    stdio: [0, 'ignore', 'inherit'], timeout: 20_000,
  });
  if (result.status !== 0) throw new Error('Writer was not released');
}
if (barrier === 'snapshot') {
  const read = ledger.read.bind(ledger);
  let first = true;
  ledger.read = () => {
    const snapshot = read();
    if (first) { first = false; pause(); }
    return snapshot;
  };
} else if (barrier === 'publication') {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (path.basename(String(to)) === 'ns-ledger.v1.json') pause();
  };
} else if (barrier === 'contend') {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql) {
    if (sql === 'BEGIN IMMEDIATE') {
      exec.call(this, 'PRAGMA busy_timeout = 0');
      try { return exec.call(this, sql); }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        notify('blocked');
        exec.call(this, 'PRAGMA busy_timeout = 10000');
      }
    }
    return exec.call(this, sql);
  };
}
if (action === 'remove') {
  if (!ledger.markRemovedRecordIfUnchanged(record, 'owner')) throw new Error('Original installation changed');
} else {
  ledger.upsertInstallationAndClearOptOut(record, 'owner');
}
notify('done');
