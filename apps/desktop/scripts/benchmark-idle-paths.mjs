import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import Database from 'better-sqlite3';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const require = createRequire(import.meta.url);
const dir = mkdtempSync(path.join(tmpdir(), 'idle-release-'));
const base = process.argv.slice(2).find(arg => arg !== '--sqlite-stats') ?? 'HEAD';

async function load(label) {
  const outfile = path.join(dir, label + '.cjs');
  await build({
    stdin: { resolveDir: repo, contents: `
      export { drizzle } from 'drizzle-orm/better-sqlite3';
      export { Scheduler } from './packages/maker-scheduler/src/engine/scheduler';
      export { createPiIdleReleaseCandidateQueries } from './apps/desktop/src/main/maker-ipc/piIdleReleaseWatcher';
      export { createOrcaIdleReleaseWorkerStore } from './apps/desktop/src/main/maker-ipc/orcaIdleReleaseWatcher';
    ` },
    outfile, platform: 'node', format: 'cjs', target: 'node22', bundle: true, logLevel: 'silent',
    plugins: label === 'before' ? [{ name: 'base', setup(b) {
      b.onLoad({ filter: /(?:(?:pi|orca)IdleReleaseWatcher|[\\/]engine[\\/]scheduler)\.ts$/ }, ({ path: file }) => ({
        contents: execFileSync('git', ['show', base + ':' + path.relative(repo, file).split(path.sep).join('/')], { cwd: repo, encoding: 'utf8' }),
        resolveDir: path.dirname(file), loader: 'ts',
      }));
    } }] : [],
  });
  return require(outfile);
}

function populate(db, count) {
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_kind TEXT, status TEXT, source TEXT, orca_role TEXT,
      hidden_at INTEGER, remote_host_id TEXT, agent_device_id TEXT, updated_at INTEGER,
      last_turn_ended_at INTEGER, user_send_at INTEGER);
    CREATE INDEX idx_sessions_orca_role ON sessions(orca_role);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE INDEX idx_orca_teams_status ON orca_teams(status);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, team_id TEXT, status TEXT,
      idle_since INTEGER, updated_at INTEGER, execution_device_id TEXT);
    CREATE INDEX idx_orca_workers_team_id ON orca_workers(team_id);
    CREATE INDEX idx_orca_workers_status ON orca_workers(status);
    WITH RECURSIVE groups(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM groups WHERE i + 1 < ${count} / 20)
    INSERT INTO orca_teams SELECT 'team' || i, 'lead', 'active' FROM groups;
    WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ${count})
    INSERT INTO sessions SELECT 's' || i, 'pi', 'active', 'desktop', CASE WHEN i % 5 = 0 THEN 'worker' END,
      NULL, NULL, NULL, 10, 10, 10 FROM seq;
    INSERT INTO orca_workers SELECT 'w' || id, id, 'team' || (CAST(substr(id, 2) AS INTEGER) / 20),
      'done', NULL, 10, NULL FROM sessions WHERE orca_role = 'worker';
  `);
}

function coldReadStats(db, file, { sql, params }, rowCount) {
  const quote = db.prepare('SELECT quote(?)').pluck();
  let i = 0;
  const statement = sql.replace(/\?/g, () => quote.get(params[i++]));
  assert.equal(i, params.length);
  const result = execFileSync('sqlite3', ['-readonly', file, '.stats on', statement], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.match(/^w?s\d+\|/gm)?.length ?? 0, rowCount);
  const misses = /Page cache misses:\s*(\d+)/.exec(result);
  assert.ok(misses);
  return { pageSize: db.pragma('page_size', { simple: true }), pageMisses: Number(misses[1]) };
}

const medians = samples => samples.map(list => +list.sort((a, b) => a - b)[Math.floor(list.length / 2)].toFixed(5));

async function compareIdleRelease(modules, count) {
  let query;
  const file = path.join(dir, count + '.db');
  const db = new Database(file);
  const logger = { logQuery(sql, params) { query = { sql, params }; } };
  try {
    populate(db, count);
    for (const residents of [0, 10]) {
      const live = Array.from({ length: residents }, (_, i) => ({ id: 's' + (i * 9973 % count), agentKind: 'pi' }));
      const ids = new Set(live.map(session => session.id));
      const probes = modules.map(m => {
        const client = { drizzle: m.drizzle(db, { logger }) };
        const args = [() => client, () => live];
        return {
          pi: m.createPiIdleReleaseCandidateQueries(...args),
          orca: m.createOrcaIdleReleaseWorkerStore(...args),
        };
      });
      for (const kind of ['pi', 'orca']) {
        const samples = [[], []];
        const rows = [], plans = [], coldReads = [];
        for (let round = 0; round < 10; round++) {
          for (const index of round % 2 ? [1, 0] : [0, 1]) {
            query = null;
            const start = performance.now();
            const result = await probes[index][kind].listCandidates(1000);
            const elapsed = performance.now() - start;
            if (round === 0) {
              rows[index] = result;
              plans[index] = query && db.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params).map(row => row.detail);
              if (process.argv.includes('--sqlite-stats')) {
                coldReads[index] = query && coldReadStats(db, file, query, result.length);
              }
            } else samples[index].push(elapsed);
          }
        }
        const key = row => row.sessionId ?? row.id;
        const sort = (a, b) => key(a).localeCompare(key(b));
        assert.deepEqual(rows[1].slice().sort(sort), rows[0].filter(row => ids.has(key(row))).sort(sort));
        assert.equal(rows[1].length, kind === 'pi' ? residents * 4 / 5 : residents / 5);
        if (!residents) assert.equal(plans[1], null);
        const medianMs = medians(samples);
        console.log(JSON.stringify({ count, residents, kind, rows: rows.map(list => list.length), medianMs, plans, coldReads }));
      }
    }
  } finally {
    db.close();
  }
}

async function compareScheduler(modules, count) {
  const start = Date.UTC(2026, 0, 1);
  const active = Array.from({ length: count }, (_, i) => ({
    id: String(i), status: 'active', manual: true, recurring: false, createdAt: start, updatedAt: start,
    expireAt: i % 10 === 1 ? start + 86_400_000 : undefined,
  }));
  const probes = modules.map(({ Scheduler }) => {
    let now = start, reads = 0;
    const scheduler = new Scheduler({
      clock: { now: () => now }, runner: {}, createBackgroundInterval: () => null,
      storage: { listActive: async () => { reads++; return active; }, markRunningAsInterrupted: async () => [] },
    });
    return { scheduler, reads: () => reads, advance: () => { now += 31_000; } };
  });
  try {
    for (const { scheduler } of probes) await scheduler.start();
    for (const sync of [false, true]) {
      const samples = [[], []];
      const iterations = sync ? 5 : Math.ceil(100_000 / (count + 100));
      for (let round = 0; round < 12; round++) {
        for (const index of round % 2 ? [1, 0] : [0, 1]) {
          const probe = probes[index];
          const reads = probe.reads();
          const t = performance.now();
          for (let i = 0; i < iterations; i++) {
            if (sync) probe.advance();
            await probe.scheduler.tick();
          }
          if (round >= 3) samples[index].push((performance.now() - t) / iterations);
          assert.equal(probe.reads() - reads, sync ? iterations : 0);
        }
      }
      console.log(JSON.stringify({ kind: 'scheduler', count, sync, medianMs: medians(samples) }));
    }
  } finally {
    for (const { scheduler } of probes) await scheduler.stop();
  }
}

try {
  const modules = [await load('before'), await load('after')];
  for (const count of [1000, 100000]) await compareIdleRelease(modules, count);
  for (const count of [0, 1000, 10000]) await compareScheduler(modules, count);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
