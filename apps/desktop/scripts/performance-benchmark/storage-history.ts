/**
 * Offline F2 probe: synthetic SQLite rows through Cindy's production history
 * page reader. This excludes Electron IPC, image recovery, imports and Renderer.
 */
import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createHistoryViewReader } from '../../src/main/localDb/ipc/historyViewReader';
import type { HistoryMessageSource } from '@cindy/maker-shared/message-window';

type Options = { rows: number; bodyBytes: number; runs: number; out: string };
type DbRow = {
  rowid: number;
  id: string;
  client_id: string;
  role: string;
  content: string;
  created_at: number;
  tool_use_id: string | null;
  agent_meta: string | null;
};
type Measurement = {
  pageMs: number;
  queryMs: number;
  decodeMs: number;
  resultSerializeMs: number;
  listCalls: number;
  rowsRead: number;
  pageItems: number;
  workMessageCount: number;
  hasMore: boolean;
  pageBytes: number;
};

export function parseStorageOptions(args: string[]): Options {
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--rows', '--body-bytes', '--runs', '--out'].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      raw.has(args[i])
    ) {
      throw new Error(
        'Expected --rows 100..1800 --body-bytes 64..4096 --runs 1..20 --out NEW_DIRECTORY',
      );
    }
    raw.set(args[i], args[i + 1]);
  }
  const number = (name: string, min: number, max: number) => {
    const value = Number(raw.get(name));
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
  };
  if (raw.size !== 4 || !raw.get('--out')) throw new Error('Missing storage benchmark option');
  return {
    rows: number('--rows', 100, 1800),
    bodyBytes: number('--body-bytes', 64, 4096),
    runs: number('--runs', 1, 20),
    out: path.resolve(raw.get('--out')!),
  };
}

function createSyntheticDatabase(file: string, rows: number, bodyBytes: number): Database.Database {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT,
      agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER
    );
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
    CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
    CREATE INDEX idx_messages_created_at ON messages(created_at, id);
    CREATE INDEX idx_messages_rewind_at ON messages(rewind_at);
  `);
  const insert = db.prepare(`INSERT INTO messages
    (id, client_id, session_id, role, content, agent_meta, created_at)
    VALUES (?, ?, 'synthetic-session', ?, ?, ?, ?)`);
  const body = 'x'.repeat(bodyBytes);
  db.transaction(() => {
    db.prepare("INSERT INTO sessions(id) VALUES ('synthetic-session')").run();
    for (let i = 0; i < rows; i++) {
      const role = i === 0 ? 'user' : i === rows - 1 ? 'assistant' : 'thinking';
      insert.run(
        `synthetic-${i}`,
        `client-${i}`,
        role,
        JSON.stringify(role === 'thinking' ? body : 'Synthetic fixture'),
        role === 'assistant' ? JSON.stringify({ turnCompleted: true }) : null,
        1_700_000_000_000 + i,
      );
    }
  })();
  return db;
}

export async function measureStorageHistory(db: Database.Database): Promise<Measurement> {
  let queryMs = 0;
  let decodeMs = 0;
  let listCalls = 0;
  let rowsRead = 0;
  const decode = (row: DbRow): HistoryMessageSource => ({
    id: row.id,
    clientId: row.client_id,
    role: row.role,
    content: JSON.parse(row.content),
    agentMeta: row.agent_meta ? JSON.parse(row.agent_meta) : null,
    createdAt: new Date(row.created_at).toISOString(),
    rowid: row.rowid,
    toolUseId: row.tool_use_id,
  });
  const timed = (sql: string, params: unknown[]): DbRow[] => {
    const start = performance.now();
    const rows = db.prepare(sql).all(...params) as DbRow[];
    queryMs += performance.now() - start;
    return rows;
  };
  const list = async (
    sessionId: string,
    opts: { limit: number; before?: string },
  ): Promise<HistoryMessageSource[]> => {
    listCalls++;
    let cursor: DbRow | undefined;
    if (opts.before)
      cursor = timed('SELECT rowid, created_at FROM messages WHERE session_id = ? AND id = ?', [
        sessionId,
        opts.before,
      ])[0];
    const where = cursor ? 'AND (created_at < ? OR (created_at = ? AND rowid < ?))' : '';
    const rows = timed(
      `SELECT rowid, id, client_id, role, content, tool_use_id, agent_meta, created_at
      FROM messages WHERE session_id = ? AND rewind_at IS NULL ${where}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      cursor
        ? [sessionId, cursor.created_at, cursor.created_at, cursor.rowid, opts.limit]
        : [sessionId, opts.limit],
    );
    rowsRead += rows.length;
    const started = performance.now();
    const decoded = rows.map(decode);
    decodeMs += performance.now() - started;
    return decoded;
  };
  const anchor = async (sessionId: string, id: string): Promise<HistoryMessageSource> => {
    const row = timed(
      `SELECT rowid, id, client_id, role, content, tool_use_id, agent_meta, created_at
      FROM messages WHERE session_id = ? AND id = ? AND rewind_at IS NULL`,
      [sessionId, id],
    )[0];
    if (!row) throw new Error('Synthetic history anchor missing');
    const started = performance.now();
    const decoded = decode(row);
    decodeMs += performance.now() - started;
    return decoded;
  };
  const reader = createHistoryViewReader({ list, anchor, running: () => false });
  const started = performance.now();
  const page = await reader.page('synthetic-session');
  const pageMs = performance.now() - started;
  if (page.hasMore || page.items.length !== 3 || page.items[1].type !== 'work') {
    throw new Error('Synthetic history did not project into expected user, work, answer page');
  }
  const serializeStarted = performance.now();
  const serializedPage = JSON.stringify(page);
  const resultSerializeMs = performance.now() - serializeStarted;
  return {
    pageMs,
    queryMs,
    decodeMs,
    resultSerializeMs,
    listCalls,
    rowsRead,
    pageItems: page.items.length,
    workMessageCount: page.items[1].summary.messageCount,
    hasMore: page.hasMore,
    pageBytes: Buffer.byteLength(serializedPage, 'utf8'),
  };
}

export async function runStorageHistory(options: Options): Promise<void> {
  await mkdir(options.out); // Exclusive: never overwrite an earlier evidence set.
  let db: Database.Database | undefined;
  try {
    const dbFile = path.join(options.out, 'synthetic.sqlite');
    db = createSyntheticDatabase(dbFile, options.rows, options.bodyBytes);
    db.pragma('wal_checkpoint(TRUNCATE)');
    const warmup = await measureStorageHistory(db);
    const samples: Measurement[] = [];
    for (let n = 0; n < options.runs; n++) samples.push(await measureStorageHistory(db));
    if (
      [warmup, ...samples].some(
        (sample) =>
          sample.rowsRead !== options.rows || sample.workMessageCount !== options.rows - 2,
      )
    ) {
      throw new Error('Synthetic history scan lost or duplicated rows');
    }
    const sqliteVersion = (
      db.prepare('SELECT sqlite_version() AS version').get() as { version: string }
    ).version;
    db.close();
    db = undefined;
    const databaseBytes = (await stat(dbFile)).size;
    // Reopen the same synthetic database for every first-read sample. This
    // distinguishes connection reuse from connection setup, not OS-cold I/O.
    const freshConnectionSamples: Array<{ connectionOpenMs: number; page: Measurement }> = [];
    for (let n = 0; n < options.runs; n++) {
      const openedAt = performance.now();
      const fresh = new Database(dbFile, { readonly: true, fileMustExist: true });
      const connectionOpenMs = performance.now() - openedAt;
      try {
        freshConnectionSamples.push({ connectionOpenMs, page: await measureStorageHistory(fresh) });
      } finally {
        fresh.close();
      }
    }
    const values = samples.map((item) => item.pageMs).sort((a, b) => a - b);
    const report = {
      schemaVersion: 1,
      kind: 'cindy-synthetic-sqlite-history-benchmark',
      scope: 'sqlite-keyset-query-plus-production-history-reader',
      cacheState: 'warm-same-sqlite-connection',
      freshConnectionCacheState: 'new-readonly-connection-os-cache-uncontrolled',
      environment: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        sqlite: sqliteVersion,
      },
      excluded: [
        'Desktop IPC',
        'database worker',
        'imports',
        'image/media restoration',
        'Renderer',
        'cold OS page cache',
      ],
      workload: {
        rows: options.rows,
        bodyBytes: options.bodyBytes,
        rowPattern: 'one user, thinking rows, one completed assistant',
        databaseBytes,
      },
      warmup,
      samples,
      freshConnectionSamples,
      medianPageMs:
        values.length % 2
          ? values[Math.floor(values.length / 2)]
          : (values[values.length / 2 - 1] + values[values.length / 2]) / 2,
      integrity: {
        sampleCount: samples.length,
        workloadDigest: createHash('sha256')
          .update(`${options.rows}:${options.bodyBytes}:one-user-thinking-answer`)
          .digest('hex'),
      },
    };
    await writeFile(path.join(options.out, 'report.json'), JSON.stringify(report, null, 2), {
      flag: 'wx',
    });
  } finally {
    db?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStorageHistory(parseStorageOptions(process.argv.slice(2)))
    .then(() => console.log('STORAGE_HISTORY_BENCHMARK=passed'))
    .catch(() => {
      // Filesystem errors may embed the operator's path. Keep CLI output bounded.
      console.error(
        'STORAGE_HISTORY_BENCHMARK=failed: invalid options, storage unavailable or history projection failed',
      );
      process.exitCode = 1;
    });
}
