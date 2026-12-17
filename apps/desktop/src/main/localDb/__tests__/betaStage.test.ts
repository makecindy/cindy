import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  listQueuedOrcaReportSessionIds,
  listResumableQueuedSessionIds,
  loadAgentInputQueueSnapshotState,
} from '../agentInputQueueSnapshots';
import { stageBetaDatabase } from '../betaStage';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { createDbClientForHandle } from '../client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import { checkMigrationCompatibility, listMigrations, readSchemaVersion, runMigrationReplay } from '../migrationRunner';
import { configureMigrationRuntime } from '../migrationRuntime';
import * as tables from '../schema';
import { getTaskInboxIngress } from '../taskInboxIngress';
import { configureSqliteVecExtPath } from '../sqliteVecLoader';
import { loadSqliteVec } from './sqliteVecTestUtils';

const desktop = path.resolve(__dirname, '../../../..');
const drizzleDir = path.join(desktop, 'drizzle');
const migrations = listMigrations(drizzleDir);
const schema = migrations.at(-1)!.seq;
const queued = {
  clientId: 'draft', text: '待发送', persistedContent: '待发送', chatMessage: {}, createOpts: { agentKind: 'pi' },
  origin: { kind: 'orca' }, orcaReportDelivery: { workerId: 'worker' },
};
let root: string;
let template: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cindy-beta-stage-'));
  template = path.join(root, 'before.db');
  configureMigrationRuntime({ drizzleDir, isPackaged: true });
  const ext = process.platform === 'win32' ? 'dll' : process.platform === 'darwin' ? 'dylib' : 'so';
  configureSqliteVecExtPath(path.join(desktop, 'native/sqlite-vec', process.platform + '-' + process.arch, 'vec0.' + ext));
  const db = createBetterSqliteDatabase(template);
  try {
    loadSqliteVec(db);
    db.pragma('journal_mode = WAL');
    db.transaction(() => runMigrationReplay(db, { drizzleDir, pending: migrations.slice(0, 176) }))();
    db.exec(`
      INSERT INTO sessions(id, created_at, updated_at) VALUES('s', 1, 2), ('worker', 1, 2);
      UPDATE sessions SET active_turn_started_at = 10, active_turn_pid = 123 WHERE id = 'worker';
      INSERT INTO messages(id, client_id, session_id, role, content, created_at)
        VALUES('m', 'm', 's', 'user', '"旧消息"', 1);
      INSERT INTO schedules(id, name, prompt, cron_expr, timezone, agent_kind, created_at, updated_at, next_fire_at)
        VALUES('a', '任务', 'prompt', '* * * * *', 'UTC', 'pi', 1, 2, 3);
      INSERT INTO schedule_runs(id, schedule_id, fired_at, status) VALUES('r', 'a', 1, 'running');
      INSERT INTO session_goals(session_id, objective, status, agent_kind, started_at, updated_at)
        VALUES('s', '目标', 'usageLimited', 'pi', 1, 2);
      INSERT INTO orca_teams(id, lead_session_id, created_at, updated_at) VALUES('t', 's', 1, 2);
      INSERT INTO orca_workers(id, team_id, session_id, pending_remote_report, created_at, updated_at)
        VALUES('w', 't', 'worker', 'report', 1, 2);
      INSERT INTO wechat_sync_state(binding_epoch, updated_at) VALUES('e', 1);
      INSERT INTO wechat_inbox(id, binding_epoch, platform_message_id, platform_seq, peer_id, received_at,
        platform_created_at, expires_at, payload_json, context_nonce, context_ciphertext, context_tag, lease_until)
        VALUES('i', 'e', 'msg', 1, 'p', 1, 1, 2, '{}', '', '', '', 2);
      INSERT INTO wechat_outbox(id, binding_epoch, task_id, client_id, kind, chunk_index, text, next_retry_at, created_at)
        VALUES('out', 'e', 'i', 'c', 'final', 1, '不可重发', 3, 1);
    `);
    db.prepare("INSERT INTO agent_input_queue_snapshots VALUES('s', ?, 1)").run(JSON.stringify([queued]));
  } finally {
    db.close();
  }
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const backup = path.join(dir, '旧库.db.bak');
  fs.copyFileSync(template, backup);
  return { dir, backup, target: path.join(dir, '新库.db') };
}

function fingerprint(file: string) {
  const { ino, mode, mtimeNs } = fs.lstatSync(file, { bigint: true });
  return { ino, mode, mtimeNs, hash: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

async function checkQueue(db: Database.Database, paused: boolean) {
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema: tables }) });
  setCurrentDbClient(client, 'test');
  try {
    expect(await listQueuedOrcaReportSessionIds()).toEqual(paused ? [] : ['s']);
    expect(await listResumableQueuedSessionIds()).toEqual(paused ? [] : ['s']);
    const state = await loadAgentInputQueueSnapshotState('s', { repair: false });
    expect(state.items).toEqual([queued]);
    expect(state.orcaReportsStopped).toBe(paused);
    expect(!!state.queuePausedByUser).toBe(paused);
  } finally {
    clearCurrentDbClient(client);
  }
}

it('migrates a cold WAL backup, preserves history, and prevents automatic dispatch', async () => {
  const { dir, target, backup } = fixture();
  const original = new Database(backup);
  try {
    expect(readSchemaVersion(original)).toBe(175);
    await checkQueue(original, false);
  } finally {
    original.close();
  }
  const before = fingerprint(backup);
  await stageBetaDatabase(target, backup, schema);
  expect(fingerprint(backup)).toEqual(before);
  expect(fs.readdirSync(dir).sort()).toEqual([path.basename(backup), path.basename(target)].sort());
  const db = new Database(target, { readonly: true });
  try {
    expect(checkMigrationCompatibility(db, drizzleDir).compatible).toBe(true);
    expect(db.pragma('journal_mode', { simple: true })).toBe('delete');
    expect(db.prepare('SELECT group_delivery, status, next_fire_at FROM schedules').get())
      .toEqual({ group_delivery: null, status: 'paused', next_fire_at: null });
    expect(db.prepare('SELECT status, finished_at FROM schedule_runs').get())
      .toEqual({ status: 'interrupted', finished_at: expect.any(Number) });
    expect(db.prepare('SELECT status FROM session_goals').pluck().get()).toBe('paused');
    expect(db.prepare("SELECT active_turn_pid,active_turn_started_at FROM sessions WHERE id='worker'").get())
      .toEqual({ active_turn_pid: null, active_turn_started_at: null });
    expect(db.prepare('SELECT content FROM messages').pluck().get()).toBe('"旧消息"');
    expect(db.prepare('SELECT pending_remote_report FROM orca_workers').pluck().get()).toBeNull();
    expect(db.prepare('SELECT status,lease_until FROM wechat_inbox').get()).toEqual({ status: 'cancelled', lease_until: null });
    expect(db.prepare('SELECT status,text FROM wechat_outbox').get()).toEqual({ status: 'failed_terminal', text: '不可重发' });
    await checkQueue(db, true);
  } finally {
    db.close();
  }
});

it('creates an empty current database with tag presets, without backups or runtime files', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'empty-'));
  const target = path.join(dir, 'stage.db');
  await stageBetaDatabase(target, null, schema);
  expect(fs.readdirSync(dir)).toEqual(['stage.db']);
  const db = new Database(target, { readonly: true });
  try {
    expect(checkMigrationCompatibility(db, drizzleDir).compatible).toBe(true);
    expect(db.prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM task_tags').pluck().get()).toBeGreaterThan(6);
    expect(db.prepare("SELECT id FROM task_tags WHERE id='default:gray'").get()).toBeUndefined();
  } finally {
    db.close();
  }
});

it('pauses work even at the current version without duplicating markers or changing completed records', async () => {
  const { dir, target, backup } = fixture();
  await stageBetaDatabase(target, backup, schema);
  const previous = new Database(target);
  let payload: unknown;
  try {
    previous.exec(`
      UPDATE schedules SET status = 'active', next_fire_at = 99;
      UPDATE schedule_runs SET status = 'success', finished_at = 100;
      UPDATE session_goals SET status = 'complete';
      UPDATE wechat_inbox SET status = 'completed';
      UPDATE wechat_outbox SET status = 'delivered';
    `);
    payload = previous.prepare('SELECT payload FROM agent_input_queue_snapshots').pluck().get();
  } finally {
    previous.close();
  }
  const before = fingerprint(target);
  const next = path.join(dir, 'next.db');
  await stageBetaDatabase(next, target, schema);
  expect(fingerprint(target)).toEqual(before);
  const db = new Database(next, { readonly: true });
  try {
    expect(db.prepare('SELECT status, next_fire_at FROM schedules').get()).toEqual({ status: 'paused', next_fire_at: null });
    expect(db.prepare('SELECT status, finished_at FROM schedule_runs').get()).toEqual({ status: 'success', finished_at: 100 });
    expect(db.prepare('SELECT status FROM session_goals').pluck().get()).toBe('complete');
    expect(db.prepare('SELECT status FROM wechat_inbox').pluck().get()).toBe('completed');
    expect(db.prepare('SELECT status FROM wechat_outbox').pluck().get()).toBe('delivered');
    expect(db.prepare('SELECT payload FROM agent_input_queue_snapshots').pluck().get()).toEqual(payload);
    await checkQueue(db, true);
  } finally {
    db.close();
  }
});

it.each(['', '-wal', '-shm', '-journal', '.migration-runtime.json', '.native-usd-estimates.json'])(
  'refuses pre-existing targets and sidecars (%s) without modifying them',
  async suffix => {
    const { target, backup } = fixture();
    const occupied = target + suffix;
    fs.writeFileSync(occupied, 'already here');
    const before = fingerprint(occupied);
    await expect(stageBetaDatabase(target, backup, schema)).rejects.toThrow();
    expect(fingerprint(occupied)).toEqual(before);
    if (suffix) expect(fs.existsSync(target)).toBe(false);
  },
);

it('rejects a backup with a sibling journal and never opens the source for recovery', async () => {
  const { target, backup } = fixture();
  fs.writeFileSync(backup + '-journal', 'journal');
  const before = fingerprint(backup);
  await expect(stageBetaDatabase(target, backup, schema)).rejects.toThrow('BETA_RECOVERY_UNSAFE_STAGE');
  expect(fingerprint(backup)).toEqual(before);
  expect(fs.readFileSync(backup + '-journal', 'utf8')).toBe('journal');
});

it('rejects hard linked targets and sources without changing the original inode', async () => {
  const { target, backup } = fixture();
  fs.linkSync(backup, target);
  const before = fingerprint(backup);
  await expect(stageBetaDatabase(target, null, schema)).rejects.toThrow();
  await expect(stageBetaDatabase(target + '.other', backup, schema)).rejects.toThrow('BETA_RECOVERY_UNSAFE_STAGE');
  expect(fingerprint(backup)).toEqual(before);
  expect(fingerprint(target)).toEqual(before);
});

it('refuses to write through a link at the target', async () => {
  const { dir, target, backup } = fixture();
  const destination = path.join(dir, 'destination');
  fs.mkdirSync(destination);
  fs.symlinkSync(destination, target, 'junction');
  await expect(stageBetaDatabase(target, backup, schema)).rejects.toThrow();
  expect(fs.lstatSync(target, { bigint: true }).isSymbolicLink()).toBe(true);
  expect(fs.readdirSync(destination)).toEqual([]);
});

it.each([
  ["UPDATE migration_history SET content_hash = 'wrong' WHERE seq = 120", 'BETA_RECOVERY_UNVERIFIED_MIGRATIONS'],
  ["UPDATE migration_meta SET value = '9999' WHERE key = 'schema_version'", 'BETA_RECOVERY_INVALID_SCHEMA'],
  ["UPDATE schedule_runs SET schedule_id = 'missing'", 'BETA_RECOVERY_INVALID_DATABASE'],
])('rejects a broken source and rolls back any migration (%s)', async (sql, error) => {
  const { target, backup } = fixture();
  const source = new Database(backup);
  try {
    source.pragma('foreign_keys = OFF');
    source.exec(sql);
  } finally {
    source.close();
  }
  const before = fingerprint(backup);
  await expect(stageBetaDatabase(target, backup, schema)).rejects.toThrow(error);
  expect(fingerprint(backup)).toEqual(before);
  const db = new Database(target, { readonly: true });
  try {
    expect(db.prepare("SELECT name FROM pragma_table_info('schedules') WHERE name='group_delivery'").get()).toBeUndefined();
    expect(db.prepare('SELECT status FROM schedules').pluck().get()).toBe('active');
  } finally {
    db.close();
  }
});

it('refuses a requested version different from the installed migration set', async () => {
  const { target, backup } = fixture();
  const before = fingerprint(backup);
  await expect(stageBetaDatabase(target, backup, schema - 1)).rejects.toThrow('BETA_RECOVERY_UNVERIFIED_MIGRATIONS');
  expect(fingerprint(backup)).toEqual(before);
});

it('never treats a corrupt backup as a request for an empty database', async () => {
  const { dir, target } = fixture();
  const backup = path.join(dir, 'corrupt.db');
  fs.writeFileSync(backup, 'invalid database');
  const before = fingerprint(backup);
  await expect(stageBetaDatabase(target, backup, schema)).rejects.toThrow();
  expect(fingerprint(backup)).toEqual(before);
});

it('settles pending and claimed task inbox ingress rows and cancels waits during recovery', async () => {
  const { dir, target, backup } = fixture();
  await stageBetaDatabase(target, backup, schema);
  const previous = new Database(target);
  try {
    previous.exec(`
      INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase)
        VALUES ('im:telegram', '["bot","1"]', 'auth-1', '[{"type":"task-inbox-ingress","value":"{\\"version\\":1}"}]', 10, 'pending');
      INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase, target_session_id, target_client_id)
        VALUES ('im:telegram', '["bot","2"]', 'auth-1', '[{"type":"task-inbox-ingress","value":"{\\"version\\":1}"}]', 11, 'claimed', 's', 'client-2');
      INSERT INTO agent_input_queue_snapshots(source, message_id, authority, payload, updated_at, phase)
        VALUES ('im:telegram', '["bot","3"]', 'auth-1', '[]', 12, 'settled');
      INSERT INTO task_inbox_waits(session_id, wait_id, cleared_at, executor_id, event_type, state, matched_event_id, created_at)
        VALUES ('s', 'w-waiting', NULL, 'exec-1', 'execution:terminal', 'waiting', NULL, 13);
      INSERT INTO task_inbox_waits(session_id, wait_id, cleared_at, executor_id, event_type, state, matched_event_id, created_at)
        VALUES ('s', 'w-matched', NULL, 'exec-2', 'execution:terminal', 'waiting', NULL, 14);
      INSERT INTO task_inbox_observations(session_id, wait_id, event_id, cleared_at, executor_id, event_type, result, received_at)
        VALUES ('s', 'w-matched', 'evt-1', NULL, 'exec-2', 'execution:terminal', '{"outcome":"completed","result":"ok"}', 15);
    `);
  } finally {
    previous.close();
  }
  const next = path.join(dir, 'recovered.db');
  await stageBetaDatabase(next, target, schema);
  const db = new Database(next);
  try {
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema: tables }) });
    setCurrentDbClient(client, 'test');
    try {
      const inbox = getTaskInboxIngress();
      expect(await inbox.pending('im:telegram', true)).toEqual([]);
      expect(await inbox.retainedIdentities('im:telegram', ['["bot","1"]', '["bot","2"]', '["bot","3"]']))
        .toEqual(['["bot","1"]', '["bot","2"]', '["bot","3"]']);
      expect(await inbox.pendingWaitWakes()).toEqual([]);
      expect(db.prepare('SELECT wait_id, state, matched_event_id FROM task_inbox_waits ORDER BY wait_id').all())
        .toEqual([
          { wait_id: 'w-matched', state: 'cancelled', matched_event_id: null },
          { wait_id: 'w-waiting', state: 'cancelled', matched_event_id: null },
        ]);
      expect(db.prepare("SELECT payload FROM agent_input_queue_snapshots WHERE source = 'im:telegram' ORDER BY message_id").pluck().all())
        .toEqual(['[]', '[]', '[]']);
    } finally {
      clearCurrentDbClient(client);
    }
    await checkQueue(db, true);
  } finally {
    db.close();
  }
});
