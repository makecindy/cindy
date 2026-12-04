/** Offline F3 probe through Cindy's production DbClient fork.session transaction. */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { WorkerThreadTransport } from '../../src/main/localDb/client/WorkerThreadTransport.js';

const require = createRequire(import.meta.url);
const schema = `
CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT 'New Maker', working_dir TEXT, project_dir TEXT,
  model TEXT NOT NULL DEFAULT 'claude', provider_id TEXT, effort TEXT NOT NULL DEFAULT 'high',
  permission_mode TEXT NOT NULL DEFAULT 'ask', status TEXT NOT NULL DEFAULT 'active', sdk_session_id TEXT,
  total_token_usage INTEGER NOT NULL DEFAULT 0, total_cost_usd REAL NOT NULL DEFAULT 0,
  context_tokens INTEGER NOT NULL DEFAULT 0, context_window INTEGER NOT NULL DEFAULT 0,
  context_window_runtime INTEGER, fast_mode INTEGER NOT NULL DEFAULT 0, cleared_at INTEGER,
  pinned_at INTEGER, user_send_at INTEGER, agent_kind TEXT NOT NULL DEFAULT 'cc',
  workspace_kind TEXT NOT NULL DEFAULT 'project', codex_history_has_product_prompt INTEGER,
  parent_session_id TEXT, forked_at_message_id TEXT, agent_device_id TEXT, source TEXT NOT NULL DEFAULT 'desktop',
  extra_dirs TEXT NOT NULL DEFAULT '[]', writable_dirs TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
  created_at INTEGER NOT NULL, rewind_at INTEGER
);
CREATE INDEX idx_messages_session_created ON messages(session_id, created_at);
`;

type Options = { rows: number; bodyBytes: number; runs: number; out: string };
type Sample = {
  kind: 'warmup' | 'measured';
  sourceRows: number;
  sourceBytes: number;
  workerReadyMs: number;
  forkTxMs: number;
  firstChildQueryMs: number;
  childRows: number;
  childBytes: number;
  sourceUnchanged: boolean;
};

export function parseOptions(args: string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !['--rows', '--body-bytes', '--runs', '--out'].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--') ||
      values.has(args[i])
    ) {
      throw new Error(
        'Expected --rows 10..5000 --body-bytes 64..4096 --runs 1..20 --out NEW_DIRECTORY',
      );
    }
    values.set(args[i], args[i + 1]);
  }
  const integer = (name: string, min: number, max: number) => {
    const value = Number(values.get(name));
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
  };
  if (values.size !== 4 || !values.get('--out')) throw new Error('Missing fork benchmark option');
  return {
    rows: integer('--rows', 10, 5000),
    bodyBytes: integer('--body-bytes', 64, 4096),
    runs: integer('--runs', 1, 20),
    out: path.resolve(values.get('--out')!),
  };
}

async function sample(dir: string, options: Options, kind: Sample['kind']): Promise<Sample> {
  const dbPath = path.join(dir, 'synthetic.sqlite');
  const drizzleDir = path.join(dir, 'drizzle');
  await mkdir(drizzleDir);
  await writeFile(path.join(drizzleDir, '0000_init.sql'), schema, { flag: 'wx' });
  const content = 'x'.repeat(options.bodyBytes);
  const db = new Database(dbPath);
  try {
    db.exec(schema);
    db.prepare("INSERT INTO migration_meta (key, value) VALUES ('schema_version', '0')").run();
    db.prepare(
      "INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('source', 'Synthetic source', 1, 1)",
    ).run();
    const insert = db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'source', 'user', ?, ?)",
    );
    db.transaction(() => {
      for (let i = 0; i < options.rows; i++)
        insert.run(`source-${i}`, `source-client-${i}`, content, 100 + i);
    })();
  } finally {
    db.close();
  }
  const client = new WorkerThreadTransport({
    userId: 'synthetic-fork-benchmark',
    dbPath,
    drizzleDir,
    useInlineWorker: true,
    betterSqliteModulePath: require.resolve('better-sqlite3'),
  });
  try {
    const readyStart = performance.now();
    await client.send('queryOne', { sql: 'SELECT 1 AS ready', params: [] });
    const workerReadyMs = performance.now() - readyStart;
    const newMessageIds = Array.from({ length: options.rows }, (_, index) => ({
      id: `child-${index}`,
      clientId: `child-client-${index}`,
    }));
    const txStart = performance.now();
    const result = await client.send<{ messageCount: number }>('tx', {
      name: 'fork.session',
      args: {
        sourceSessionId: 'source',
        sourceClearedAt: null,
        targetCreatedAt: 100 + options.rows,
        newSession: {
          id: 'child',
          title: 'Synthetic child',
          workingDir: null,
          model: 'claude',
          providerId: null,
          effort: 'high',
          permissionMode: 'ask',
          status: 'active',
          sdkSessionId: null,
          totalTokenUsage: 0,
          totalCostUsd: 0,
          contextTokens: 0,
          contextWindow: 0,
          contextWindowRuntime: null,
          fastMode: false,
          clearedAt: null,
          pinnedAt: null,
          userSendAt: null,
          agentKind: 'cc',
          workspaceKind: 'project',
          parentSessionId: 'source',
          forkedAtMessageId: null,
          agentDeviceId: null,
          createdAt: 100 + options.rows,
          updatedAt: 100 + options.rows,
        },
        uuidMap: [],
        newMessageIds,
      },
    });
    const forkTxMs = performance.now() - txStart;
    const queryStart = performance.now();
    const child = await client.send<{ count: number; bytes: number }>('queryOne', {
      sql: 'SELECT COUNT(*) AS count, SUM(length(CAST(content AS BLOB))) AS bytes FROM messages WHERE session_id = ?',
      params: ['child'],
    });
    const firstChildQueryMs = performance.now() - queryStart;
    const source = await client.send<{ count: number; bytes: number }>('queryOne', {
      sql: 'SELECT COUNT(*) AS count, SUM(length(CAST(content AS BLOB))) AS bytes FROM messages WHERE session_id = ?',
      params: ['source'],
    });
    const sample: Sample = {
      kind,
      sourceRows: options.rows,
      sourceBytes: options.rows * Buffer.byteLength(content),
      workerReadyMs,
      forkTxMs,
      firstChildQueryMs,
      childRows: child?.count ?? -1,
      childBytes: child?.bytes ?? -1,
      sourceUnchanged:
        source?.count === options.rows &&
        source.bytes === options.rows * Buffer.byteLength(content),
    };
    if (
      result.messageCount !== options.rows ||
      sample.childRows !== options.rows ||
      sample.childBytes !== sample.sourceBytes ||
      !sample.sourceUnchanged
    ) {
      throw new Error('fork.session child or source integrity check failed');
    }
    await writeFile(path.join(dir, 'report.json'), JSON.stringify(sample, null, 2), { flag: 'wx' });
    return sample;
  } finally {
    await client.close();
  }
}

export async function run(options: Options): Promise<void> {
  await mkdir(options.out); // Exclusive; never replace evidence.
  const samples: Sample[] = [];
  for (let i = -1; i < options.runs; i++) {
    const dir = path.join(options.out, i < 0 ? 'warmup' : `run-${i + 1}`);
    await mkdir(dir);
    samples.push(await sample(dir, options, i < 0 ? 'warmup' : 'measured'));
  }
  const files = [
    fileURLToPath(import.meta.url),
    fileURLToPath(
      new URL('../../src/main/localDb/client/WorkerThreadTransport.ts', import.meta.url),
    ),
  ];
  const hash = createHash('sha256');
  for (const file of files) hash.update(await readFile(file));
  const measured = samples.filter((entry) => entry.kind === 'measured');
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  await writeFile(
    path.join(options.out, 'summary.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: 'cindy-desktop-offline-fork-benchmark',
        scope: 'WorkerThreadTransport-inline-worker-fork.session-synthetic-schema',
        excluded: [
          'Electron IPC',
          'Renderer',
          'native SDK fork',
          'first model turn',
          'OS durable fsync',
        ],
        workload: {
          rows: options.rows,
          bodyBytes: options.bodyBytes,
          runs: options.runs,
          warmupRuns: 1,
        },
        environment: {
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          cpuCount: os.cpus().length,
          sourceSha256: hash.digest('hex'),
        },
        samples: measured,
        medianForkTxMs: median(measured.map((entry) => entry.forkTxMs)),
        medianFirstChildQueryMs: median(measured.map((entry) => entry.firstChildQueryMs)),
      },
      null,
      2,
    ),
    { flag: 'wx' },
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(parseOptions(process.argv.slice(2)))
    .then(() => console.log('DESKTOP_FORK_BENCHMARK=passed'))
    .catch((error: unknown) => {
      console.error(
        'DESKTOP_FORK_BENCHMARK=failed',
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    });
}
