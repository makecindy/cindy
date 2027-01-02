import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import {
  extractToolResultDiagnostics,
  projectToolResultPresentation,
  sanitizeToolResultDiagnostics,
} from '@cindy/maker-shared/tool-result-compaction';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { compactToolCardResultWithProjection } from '../../../../desktop/src/shared/toolResultPersistCap.js';
import {
  DB_SLIMMING_SCAN_SQL,
  DB_SLIMMING_TOOL_RESULT_MIN_BYTES,
} from '../../../../desktop/src/main/localDb/dbSlimmingScan.js';
import type { DbSlimmingScanRequest, ScanAggregateRow } from '../../../../desktop/src/main/localDb/dbSlimmingProcessProtocol.js';
import { isSqliteCorruption } from '../../../../desktop/src/main/localDb/client/sqliteCorruption.js';
import {
  ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES,
  BOT_CONTEXT_BOUNDARIES_CTE_SQL,
  compactStoredToolResult,
} from '../../../../desktop/src/main/localDb/worker/opHandlers/toolResultCompactionTx.js';

const phase = channel('cindy.host.database-scan');
const driver = createRequire(import.meta.url);
const program = `
const fs = require('node:fs');
const __name = (fn, name) => Object.defineProperty(fn, "name", { configurable: true, value: name });
const sanitizeToolResultDiagnostics = ${sanitizeToolResultDiagnostics.toString()};
const extractToolResultDiagnostics = ${extractToolResultDiagnostics.toString()};
const projectToolResultPresentation = ${projectToolResultPresentation.toString()};
const compactToolCardResultWithProjection = ${compactToolCardResultWithProjection.toString()};
const compactToolCardResult = (text, limit, diagnostics, preservePresentation) =>
  compactToolCardResultWithProjection(text, limit, diagnostics, projectToolResultPresentation, preservePresentation);
const ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES = ${ACTIVE_BOT_TOOL_RESULT_COMPACT_MIN_BYTES};
const compactStoredToolResult = ${compactStoredToolResult.toString()};
process.once('message', ({ driver, file, identity, sql, boundariesCte, minBytes, cutoff, active }) => {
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
      const prep = (query) => {
        const statement = db.prepare(query);
        if (!statement.readonly || !db.readonly) throw Error();
        return statement;
      };
      const statement = prep(sql);
      process.send('reading');
      const base = statement.get(cutoff, cutoff, active, cutoff);
      const hasTable = (name) => prep("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
      const hasCol = (table, col) => hasTable(table) && prep("PRAGMA table_info('" + table + "')").all().some(c => c.name === col);
      const readPair = (query, ...params) => {
        const pair = prep(query).get(...params);
        return { count: Number(pair.count ?? 0), bytes: Number(pair.bytes ?? 0) };
      };
      const chatCache = hasTable('chat_cache_messages')
        ? readPair('SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(payload AS BLOB))), 0) AS bytes FROM chat_cache_messages')
        : { count: 0, bytes: 0 };
      const hasBotBoundaryCols = hasCol('sessions', 'source') && hasCol('messages', 'created_at');
      const toolResults = { count: 0, bytes: 0 };
      if (hasBotBoundaryCols) {
        const excludeTargetTasks = active === 1 && hasCol('sessions', 'updated_at');
        const rows = prep(
          boundariesCte +
          " SELECT m.content, length(CAST(m.content AS BLOB)) AS bytes FROM bot_boundaries b CROSS JOIN messages m ON m.session_id = b.session_id " +
          (excludeTargetTasks ? 'JOIN sessions s ON s.id = b.session_id ' : '') +
          "WHERE m.role = 'tool_result' AND m.created_at < b.boundary_at AND length(CAST(m.content AS BLOB)) >= ? AND m.content NOT GLOB '{\\"type\\":\\"tool_result_compacted\\",\\"version\\":1,*'" +
          (excludeTargetTasks ? ' AND s.updated_at > ?' : ''),
        ).iterate(...(excludeTargetTasks ? [minBytes, cutoff] : [minBytes]));
        const compactedAt = Date.now();
        for (const item of rows) {
          const projected = compactStoredToolResult(
            item.content, item.bytes, compactedAt, extractToolResultDiagnostics, true, compactToolCardResult,
          );
          if (projected === null) continue;
          const bytes = item.bytes - Buffer.byteLength(projected, 'utf8');
          if (bytes <= 0) continue;
          toolResults.count += 1;
          toolResults.bytes += bytes;
        }
      }
      const transcripts = hasBotBoundaryCols && hasTable('subagent_runs') && hasTable('subagent_transcript_entries')
        ? readPair(
          boundariesCte +
          " SELECT COUNT(*) AS count, COALESCE(SUM(length(CAST(e.entry AS BLOB))), 0) AS bytes FROM subagent_transcript_entries e JOIN subagent_runs r ON r.id = e.run_id JOIN bot_boundaries b ON b.session_id = r.session_id WHERE r.status IN ('completed', 'failed', 'stopped') AND COALESCE(r.ended_at, r.updated_at) < b.boundary_at",
        )
        : { count: 0, bytes: 0 };
      const auxReclaimableCount = chatCache.count + toolResults.count + transcripts.count;
      const auxReclaimableBytes = chatCache.bytes + toolResults.bytes + transcripts.bytes;
      row = auxReclaimableCount > 0 || auxReclaimableBytes > 0
        ? { ...base, auxReclaimableCount, auxReclaimableBytes }
        : base;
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
  const validCount = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const validOptionalCount = (n: unknown): boolean => n === undefined || validCount(n);
  return !!row && [row.activeTaskCount, row.archivedTaskCount, row.deletedTaskCount,
    row.messageCount, row.estimatedMessageBytes].every(validCount)
    && validOptionalCount(row.auxReclaimableCount)
    && validOptionalCount(row.auxReclaimableBytes);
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
        if (sent && message && typeof message === 'object' && isSqliteCorruption(message)) {
          try { reportCorruption(); } catch { return stop(failed); }
          stop(failed);
          return;
        }
        if (!current()) return;
        if (message === 'ready' && !sent) {
          sent = true;
          try {
            child.send({
              driver: sqlite, file: input.dbFilePath, identity, sql: DB_SLIMMING_SCAN_SQL,
              boundariesCte: BOT_CONTEXT_BOUNDARIES_CTE_SQL, minBytes: DB_SLIMMING_TOOL_RESULT_MIN_BYTES,
              cutoff: input.archivedBeforeMs, active: input.includeActiveTasks ? 1 : 0,
            }, error => { if (error) stop(failed); });
          } catch { stop(failed); }
        } else if (message === 'reading' && sent && !reading) {
          reading = true;
          phase.publish({ phase: 'reading', pid: child.pid });
        } else if (sent && message && typeof message === 'object' && !row) {
          if (reading && valid(message.row)) row = message.row;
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
