import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { DB_SLIMMING_SCAN_SQL } from '../../../../desktop/src/main/localDb/dbSlimmingScan.js';
import type { DbSlimmingScanRequest, ScanAggregateRow } from '../../../../desktop/src/main/localDb/dbSlimmingProcessProtocol.js';
import { isSqliteCorruption } from '../../../../desktop/src/main/localDb/client/sqliteCorruption.js';

const phase = channel('cindy.host.database-scan');
const driver = createRequire(import.meta.url);
const program = String.raw`
const fs = require('node:fs');
process.once('message', ({ driver, file, identity, sql, cutoff, active }) => {
  function check() {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || fs.realpathSync.native(file) !== file ||
        [stat.dev, stat.ino, stat.birthtimeNs].join('/') !== identity) throw Error();
  }
  try {
    const Database = require(driver);
    check();
    const db = new Database(file, { readonly: true, fileMustExist: true });
    let row;
    try {
      check();
      db.pragma('trusted_schema = OFF');
      db.pragma('query_only = ON');
      const statement = db.prepare(sql);
      if (!statement.readonly || !db.readonly) throw Error();
      process.send('reading');
      row = statement.get(cutoff, cutoff, active, cutoff);
    } finally { db.close(); }
    check();
    process.send({ row });
  } catch (error) {
    process.send({ code: error?.code ?? 'FAILED' });
  }
});
process.send('ready');
`;

function valid(row: ScanAggregateRow | undefined): row is ScanAggregateRow {
  return !!row && [row.activeTaskCount, row.archivedTaskCount, row.deletedTaskCount,
    row.messageCount, row.estimatedMessageBytes].every(n => Number.isSafeInteger(n) && n >= 0);
}

let busy = false;

export async function runHostDatabaseScan(
  input: DbSlimmingScanRequest, identity: string, signal: AbortSignal, check: () => void,
  reportCorruption: () => void,
): Promise<ScanAggregateRow> {
  check();
  signal.throwIfAborted();
  if (busy) throw createIpcError('PRECONDITION_FAILED', 'Database scan already in progress');
  const sqlite = driver.resolve('better-sqlite3');
  const cwd = tmpdir();
  busy = true;
  try {
    return await new Promise<ScanAggregateRow>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=commonjs', '-e', program], {
        cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { SystemRoot: process.env.SystemRoot, TMPDIR: cwd, TMP: cwd, TEMP: cwd },
      });
      let sent = false;
      let reading = false;
      let row: ScanAggregateRow | undefined;
      let failure: Error | undefined;
      const failed = createIpcError('INTERNAL', 'Database scan failed');
      const stop = (error: Error) => {
        if (failure) return;
        failure = error;
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { failure = failed; }
        }
      };
      const abort = () => stop(createIpcError('PRECONDITION_FAILED', 'Database scan retired'));
      const current = () => {
        if (failure) return false;
        try { check(); return !failure; } catch { abort(); return false; }
      };
      const poll = setInterval(current, 500);
      const timeout = setTimeout(() => stop(createIpcError('DB_SCAN_TIMEOUT', 'Database scan timed out')), 5 * 60_000);
      child.on('error', () => stop(failed));
      child.on('message', (message: 'ready' | 'reading' | { row?: ScanAggregateRow; code?: string }) => {
        if (!current()) return;
        if (message === 'ready' && !sent) {
          sent = true;
          try {
            child.send({
              driver: sqlite, file: input.dbFilePath, identity, sql: DB_SLIMMING_SCAN_SQL,
              cutoff: input.archivedBeforeMs, active: input.includeActiveTasks ? 1 : 0,
            }, error => { if (error) stop(failed); });
          } catch { stop(failed); }
        } else if (message === 'reading' && sent && !reading) {
          reading = true;
          phase.publish({ phase: 'reading', pid: child.pid });
        } else if (sent && message && typeof message === 'object' && !row) {
          if (isSqliteCorruption(message)) {
            try { reportCorruption(); } catch { return stop(failed); }
            stop(failed);
          } else if (reading && valid(message.row)) row = message.row;
          else stop(failed);
        } else stop(failed);
      });
      child.once('close', code => {
        clearTimeout(timeout);
        clearInterval(poll);
        signal.removeEventListener('abort', abort);
        phase.publish({ phase: 'closed', pid: child.pid });
        if (code === 0 && !failure && row && current()) resolve(row);
        else reject(failure ?? failed);
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  } finally { busy = false; }
}
