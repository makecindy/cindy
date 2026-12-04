/** Synthetic SQLite append and file-growth probe. It never opens a Cindy profile. */
import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

type Options = { entries: number; bodyBytes: number; runs: number; out: string };
type FileSizes = { databaseBytes: number; walBytes: number; shmBytes: number };
type Snapshot = FileSizes & { committedEntries: number };
type Run = {
  appendMs: number[];
  encodeMs: number[];
  snapshots: Snapshot[];
  checkpointMs: number;
  afterCheckpoint: FileSizes;
  totalRows: number;
};

const warmupEntries = 5;

export function parseStorageWriteOptions(args: string[]): Options {
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--entries', '--body-bytes', '--runs', '--out'].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      raw.has(args[i])
    ) {
      throw new Error('Invalid storage write options');
    }
    raw.set(args[i], args[i + 1]);
  }
  const bounded = (name: string, minimum: number, maximum: number) => {
    const value = Number(raw.get(name));
    if (!Number.isInteger(value) || value < minimum || value > maximum)
      throw new Error(`Invalid ${name}`);
    return value;
  };
  if (raw.size !== 4 || !raw.get('--out')) throw new Error('Missing storage write option');
  return {
    entries: bounded('--entries', 20, 5000),
    bodyBytes: bounded('--body-bytes', 64, 4096),
    runs: bounded('--runs', 1, 20),
    out: path.resolve(raw.get('--out')!),
  };
}

async function size(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

async function fileSizes(file: string): Promise<FileSizes> {
  return {
    databaseBytes: await size(file),
    walBytes: await size(`${file}-wal`),
    shmBytes: await size(`${file}-shm`),
  };
}

export function distribution(values: number[]) {
  if (!values.length || values.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new Error('Invalid storage measurements');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    count: sorted.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    min: sorted[0],
    max: sorted.at(-1)!,
  };
}

async function measureRun(file: string, entries: number, bodyBytes: number): Promise<Run> {
  const db = new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT,
        agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
      CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
    `);
    const insert = db.prepare(`INSERT INTO messages
      (id, client_id, session_id, role, content, created_at)
      VALUES (?, ?, 'synthetic-session', 'user', ?, ?)`);
    const body = 'x'.repeat(bodyBytes);
    const append = (index: number, measure: boolean, appendMs: number[], encodeMs: number[]) => {
      const encodeStarted = performance.now();
      const content = JSON.stringify(body);
      const encoded = performance.now() - encodeStarted;
      const started = performance.now();
      // Each .run() is a separate SQLite autocommit transaction. Completion
      // means SQLite accepted the commit; WAL/NORMAL does not promise fsync.
      insert.run(`synthetic-${index}`, `client-${index}`, content, 1_700_000_000_000 + index);
      if (measure) {
        encodeMs.push(encoded);
        appendMs.push(performance.now() - started);
      }
    };
    const appendMs: number[] = [];
    const encodeMs: number[] = [];
    for (let index = 0; index < warmupEntries; index++) append(index, false, appendMs, encodeMs);
    const snapshots: Snapshot[] = [{ committedEntries: 0, ...(await fileSizes(file)) }];
    const snapshotAt = new Set([
      Math.ceil(entries / 4),
      Math.ceil(entries / 2),
      Math.ceil((entries * 3) / 4),
      entries,
    ]);
    for (let index = 0; index < entries; index++) {
      append(index + warmupEntries, true, appendMs, encodeMs);
      if (snapshotAt.has(index + 1))
        snapshots.push({ committedEntries: index + 1, ...(await fileSizes(file)) });
    }
    const totalRows = (
      db.prepare('SELECT COUNT(*) AS count FROM messages').get() as { count: number }
    ).count;
    if (totalRows !== entries + warmupEntries) throw new Error('Synthetic append count mismatch');
    const checkpointStarted = performance.now();
    db.pragma('wal_checkpoint(TRUNCATE)');
    const checkpointMs = performance.now() - checkpointStarted;
    return {
      appendMs,
      encodeMs,
      snapshots,
      checkpointMs,
      afterCheckpoint: await fileSizes(file),
      totalRows,
    };
  } finally {
    db.close();
  }
}

export async function runStorageWrite(options: Options): Promise<void> {
  await mkdir(options.out); // Exclusive: never overwrite evidence.
  const runs: Run[] = [];
  for (let index = 0; index < options.runs; index++) {
    const runDir = path.join(options.out, `run-${index + 1}`);
    await mkdir(runDir);
    const run = await measureRun(
      path.join(runDir, 'synthetic.sqlite'),
      options.entries,
      options.bodyBytes,
    );
    runs.push(run);
    await writeFile(path.join(runDir, 'report.json'), JSON.stringify(run, null, 2), { flag: 'wx' });
  }
  const report = {
    schemaVersion: 1,
    kind: 'cindy-synthetic-sqlite-append-benchmark',
    scope: 'sqlite-autocommit-wal-normal-synthetic',
    excluded: [
      'production message IPC',
      'database worker queue',
      'Renderer',
      'OS durability fsync',
    ],
    workload: {
      entries: options.entries,
      bodyBytes: options.bodyBytes,
      warmupEntries,
      digest: createHash('sha256')
        .update(`${options.entries}:${options.bodyBytes}:${warmupEntries}`)
        .digest('hex'),
    },
    environment: { platform: process.platform, arch: process.arch, node: process.version },
    runs: options.runs,
    appendMs: distribution(runs.map((run) => distribution(run.appendMs).median)),
    encodeMs: distribution(runs.map((run) => distribution(run.encodeMs).median)),
    checkpointMs: distribution(runs.map((run) => run.checkpointMs)),
    sizeBefore: runs.map((run) => run.snapshots[0]),
    sizeBeforeCheckpoint: runs.map((run) => run.snapshots.at(-1)),
    sizeAfterCheckpoint: runs.map((run) => run.afterCheckpoint),
  };
  await writeFile(path.join(options.out, 'summary.json'), JSON.stringify(report, null, 2), {
    flag: 'wx',
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStorageWrite(parseStorageWriteOptions(process.argv.slice(2)))
    .then(() => console.log('STORAGE_WRITE_BENCHMARK=passed'))
    .catch(() => {
      console.error(
        'STORAGE_WRITE_BENCHMARK=failed: invalid workload, storage or isolated SQLite result',
      );
      process.exitCode = 1;
    });
}
