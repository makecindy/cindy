import { createDbClientForHandle } from '../client/createDbClientForHandle';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../schema';
import { applyAgentSwitchToSessionRowWithPorts } from '../agentSwitchRows';
import { createSessionModelChoiceStore, finalizeAppliedSessionModelChoice } from '../sessionModelChoice';
import { afterEach, describe, expect, it } from 'vitest';

import { installDeletedTaskVectorCleanup } from '../deletedTaskVectors';
import { listAllPrRefs, listPrRefs, managePrRefs } from '../../git-context/prRefsStore';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import type { DbClient } from '../client/DbClient';
import {
  checkMigrationCompatibility,
  listMigrations,
  migrationRuntimeManifestPath,
  prepareMigrationRuntimeManifest,
  readSchemaVersion,
  runMigrationReplay,
} from '../migrationRunner';
import { reconcileStrandedOrcaLeads } from '../orcaStrandedLeadReconcile';
import { initializeTaskTagPresets } from '../taskTagPresets';
import { tx as runDbTransaction } from '../worker/opHandlers/tx';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const describeMigrationReplay = supportsBundledSqliteVec ? describe : describe.skip;

afterEach(async () => { await setImmediate(); });

function desktopRoot(): string {
  return path.resolve(__dirname, '../../../..');
}

function drizzleDir(): string {
  return path.join(desktopRoot(), 'drizzle');
}

function createTempDb(): { db: Database.Database; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'xdmaker-migration-replay-'));
  const dbPath = path.join(dir, 'replay.db');
  const db = createBetterSqliteDatabase(dbPath);
  loadSqliteVec(db);
  return {
    db,
    cleanup: () => {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createTempDrizzleDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'xdmaker-drizzle-replay-'));
  writeFileSync(
    path.join(dir, '0000_create_marker.sql'),
    'CREATE TABLE migrated_marker (id TEXT PRIMARY KEY);\n',
    'utf-8',
  );
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function maxMigrationSeq(): number {
  return Math.max(...listMigrations(drizzleDir()).map((migration) => migration.seq));
}

describeMigrationReplay('deleted task history', () => {
  it('commits the model choice receipt with the runtime row and clears terminal choices', async () => {
    const { db, cleanup } = createTempDb();
    const connection = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    try {
      runMigrationReplay(db, { drizzleDir: drizzleDir() });
      db.prepare('INSERT INTO sessions(id,model,created_at,updated_at) VALUES (?,?,1,1)')
        .run('picked', 'model-a');
      const store = createSessionModelChoiceStore(() => connection);
      const selection = { type: 'route' as const, id: 'r1' };
      const route = { kind: 'route' as const, selection, options: {} };
      const older = await store.write('picked', route);
      const newer = await store.write('picked', route);
      const commit = (expected: string) => applyAgentSwitchToSessionRowWithPorts('picked', {
        agentKind: 'pi', model: 'model-b', providerId: 'b', agentDeviceId: 'remote',
      }, { captureOwnerScope: () => null, isOwnerScopeCurrent: () => true, broadcastSessionPatched: () => {} },
      { expected, binding: { selection, pickedKey: 'pi\0b\0model-b\0remote' } });
      setCurrentDbClient(connection, 'test-owner');
      expect(await store.clear('picked', older)).toBe(false);
      await expect(commit(older)).rejects.toThrow('Model selection changed');
      expect(db.prepare('SELECT model FROM sessions WHERE id=?').pluck().get('picked')).toBe('model-a');
      await commit(newer);

      const reopened = createBetterSqliteDatabase(db.name);
      try {
        const recovered = createSessionModelChoiceStore(() => ({ drizzle: drizzle(reopened, { schema }) }));
        expect(await recovered.read('picked')).toMatchObject({ choice: { kind: 'applied', binding: { selection } } });
        expect(reopened.prepare('SELECT model FROM sessions WHERE id=?').pluck().get('picked')).toBe('model-b');
        expect(await recovered.clear('picked', newer)).toBe(false);
        const applied: unknown[] = [];
        await finalizeAppliedSessionModelChoice(recovered, 'picked', (binding) => applied.push(binding));
        await finalizeAppliedSessionModelChoice(recovered, 'picked', (binding) => applied.push(binding));
        expect(applied).toEqual([{ selection, pickedKey: 'pi\0b\0model-b\0remote' }]);
        expect(await recovered.read('picked')).toBeNull();
        const last = await recovered.write('picked', route);
        runDbTransaction(db, { name: 'sessions.setTerminalStatus', args: { sessionId: 'picked', status: 'archived' } });
        db.prepare("UPDATE sessions SET status='active' WHERE id=?").run('picked');
        expect(await recovered.clear('picked', last)).toBe(false);
        expect(await recovered.read('picked')).toBeNull();
      } finally { reopened.close(); }
    } finally {
      clearCurrentDbClient(connection);
      cleanup();
    }
  });

  it('purges historical and newly deleted tasks while preserving archived chats', () => {
    const { db, cleanup } = createTempDb();
    try {
      const staged = mkdtempSync(path.join(tmpdir(), 'cindy-deleted-task-upgrade-'));
      try {
        mkdirSync(path.join(staged, 'scripts'));
        for (const item of listMigrations(drizzleDir())) {
          if (item.fileName.endsWith('_purge_deleted_task_history.sql')) break;
          copyFileSync(item.sqlPath, path.join(staged, item.fileName));
          if (item.tsScriptPath) copyFileSync(item.tsScriptPath, path.join(staged, 'scripts', path.basename(item.tsScriptPath)));
        }
        db.transaction(() => runMigrationReplay(db, { drizzleDir: staged }))();
      } finally { rmSync(staged, { recursive: true, force: true }); }
      db.transaction(() => {
        for (const id of ['old', 'new', 'offline', 'archive']) {
          db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES (?,?,1,1)').run(id, id);
          db.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES (?,?,?,'user',?,1)")
            .run(id, id, id, JSON.stringify(id + 'searchable'));
          db.prepare('UPDATE sessions SET list_preview = ?, summary = ? WHERE id = ?').run(id, id, id);
          db.prepare('INSERT INTO agent_input_queue_snapshots(session_id,payload,updated_at) VALUES (?,?,1)').run(id, id);
          const { lastInsertRowid } = db.prepare("INSERT INTO embedding_jobs(source,source_id,model_id,vec_table,scheduled_at) VALUES ('chat',?,'model','chat_messages_vec_v1',1)").run(id);
          db.prepare('INSERT INTO chat_messages_vec_v1(rowid,embedding) VALUES (?,?)').run(BigInt(lastInsertRowid), new Float32Array(1024));
        }
        db.exec("UPDATE sessions SET status='deleted' WHERE id='old'");
      })();
      runMigrationReplay(db, { drizzleDir: drizzleDir() });

      const setStatus = (sessionId: string, status: 'archived' | 'deleted') =>
        runDbTransaction(db, { name: 'sessions.setTerminalStatus', args: { sessionId, status } });
      const plainWriter = createBetterSqliteDatabase(db.name);
      try {
        for (const [id, status] of [['archive', 'archived'], ['offline', 'deleted']]) {
          runDbTransaction(plainWriter, { name: 'sessions.setTerminalStatus', args: { sessionId: id, status } });
        }
      } finally {
        plainWriter.close();
      }
      expect(db.prepare("SELECT id FROM messages WHERE session_id='offline'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM embedding_jobs WHERE source_id='offline'").get()).toBeUndefined();
      expect(db.prepare('SELECT count(*) FROM deleted_chat_vector_rows').pluck().get()).toBe(1);
      installDeletedTaskVectorCleanup(db);
      expect(db.prepare('SELECT count(*) FROM deleted_chat_vector_rows').pluck().get()).toBe(0);
      setStatus('new', 'deleted');
      db.prepare("INSERT OR IGNORE INTO embedding_jobs(source,source_id,model_id,vec_table,scheduled_at) VALUES ('chat','new','model','chat_messages_vec_v1',2)").run();
      expect(() => db.prepare("INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES ('late','late','new','user','secret',2)").run()).toThrow('deleted task');
      db.exec("UPDATE sessions SET list_preview='late preview' WHERE id='new'");
      expect(db.prepare('SELECT id,status,title,list_preview,summary FROM sessions ORDER BY id').all()).toEqual([
        { id: 'archive', status: 'archived', title: 'archive', list_preview: 'archive', summary: 'archive' },
        ...['new', 'offline', 'old'].map(id => ({ id, status: 'deleted', title: '', list_preview: null, summary: null })),
      ]);
      expect(db.prepare('SELECT id FROM messages').pluck().all()).toEqual(['archive']);
      expect(db.prepare('SELECT payload FROM agent_input_queue_snapshots').pluck().all()).toEqual(['archive']);
      expect(db.prepare('SELECT source_id FROM embedding_jobs').pluck().all()).toEqual(['archive']);
      expect(db.prepare('SELECT count(*) FROM chat_messages_vec_v1').pluck().get()).toBe(1);
      expect(db.prepare('SELECT message_id FROM messages_fts').pluck().all()).toEqual(['archive']);
      const search = db.prepare('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?').pluck();
      expect(search.all('newsearchable OR oldsearchable OR offlinesearchable')).toEqual([]);
      expect(search.all('archivesearchable')).toEqual(['archive']);
    } finally { cleanup(); }
  });
});

describe('native usage currency upgrade', () => {
  it('repairs only supported estimates and reconciles the matching model bucket once', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, agent_kind TEXT,
          agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
        CREATE TABLE daily_model_usage (day TEXT,agent_kind TEXT,model TEXT,cost_currency TEXT,
          cost_amount REAL,cost_usd REAL DEFAULT 0,cost_is_approximate INTEGER,input_tokens INTEGER,
          output_tokens INTEGER,cache_read_tokens INTEGER,cache_create_tokens INTEGER,updated_at INTEGER,
          PRIMARY KEY(day,agent_kind,model,cost_currency));
      `);
      const at = Date.UTC(2026, 10, 12, 12);
      const price = { amount: 6.7, currency: 'CNY', kind: 'value-estimate', approximate: true,
        estimateReasons: ['reference-price'] };
      const insert = db.prepare("INSERT INTO messages VALUES (?, 'task', 'assistant', 'codex', ?, ?, NULL)");
      const records = [];
      for (const id of ['projected', 'native', 'stale', 'charge']) {
        const model = id + '-model';
        const money = id === 'charge' ? { ...price, kind: 'actual-cost' } : price;
        insert.run(id, JSON.stringify({turnCost: money,userTurnCost: money,turnUsageDetails: {
          providerId: 'test-provider', billingSource: 'subscription', perModelCost: [{model,money}],
        }}), at);
        if (id !== 'native') records.push({id,amount: id === 'stale' ? 20 : 6.7,createdAt: at,provider: 'test-provider',models: [model]});
      }
      writeFileSync(db.name + '.native-usd-estimates.json', JSON.stringify({version: 1,records}));
      db.prepare(`INSERT INTO daily_model_usage VALUES
        (date(? / 1000,'unixepoch','localtime'),'codex','projected-model#billing=subscription','CNY',6.7,0,1,3,4,0,0,?),
        (date(? / 1000,'unixepoch','localtime'),'codex','projected-model#billing=subscription','USD',2,0,1,2,1,0,0,?)`).run(at,at,at,at);
      const replay = () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'cindy-usage-currency-migration-'));
        try {
          mkdirSync(path.join(dir, 'scripts'));
          const migration = listMigrations(drizzleDir()).find((item) => item.seq === 159)!;
          copyFileSync(migration.sqlPath, path.join(dir, migration.fileName));
          copyFileSync(migration.tsScriptPath!, path.join(dir, 'scripts', path.basename(migration.tsScriptPath!)));
          runMigrationReplay(db, { drizzleDir: dir, currentVersion: 158 });
        } finally { rmSync(dir, { recursive: true, force: true }); }
      };
      replay();
      const read = (id: string) => JSON.parse(db.prepare('SELECT agent_meta FROM messages WHERE id=?').pluck().get(id) as string);
      const restored = {currency: 'USD',amount: 1,kind: 'value-estimate'};
      expect(read('projected')).toMatchObject({turnCost: restored,userTurnCost: restored,
        turnUsageDetails: {perModelCost: [{money: restored}]}});
      for (const id of ['native','stale','charge']) expect(read(id).turnCost).toMatchObject({currency: 'CNY',amount: 6.7});
      replay();
      expect(db.prepare('SELECT cost_currency,cost_amount,input_tokens,output_tokens FROM daily_model_usage').all())
        .toEqual([{cost_currency: 'USD',cost_amount: 3,input_tokens: 5,output_tokens: 5}]);
    } finally { cleanup(); }
  });
});

describeMigrationReplay('existing side-chat teams', () => {
  it('rejects a development database that already ran the unpublished migration at 0156', () => {
    const { db, cleanup } = createTempDb();
    const oldMigrations = mkdtempSync(path.join(tmpdir(), 'cindy-previous-side-chat-migration-'));
    try {
      const oldName = '0156_promote_orca_side_chat';
      const newName = '0157_promote_orca_side_chat';
      mkdirSync(path.join(oldMigrations, 'scripts'));
      copyFileSync(path.join(drizzleDir(), newName + '.sql'), path.join(oldMigrations, oldName + '.sql'));
      copyFileSync(
        path.join(drizzleDir(), 'scripts', newName + '.ts'),
        path.join(oldMigrations, 'scripts', oldName + '.ts'),
      );
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY);
        CREATE TABLE schedules (id TEXT PRIMARY KEY);
      `);
      prepareMigrationRuntimeManifest(db.name, oldMigrations, readSchemaVersion(db));
      runMigrationReplay(db, { drizzleDir: oldMigrations });
      const oldManifest = readFileSync(migrationRuntimeManifestPath(db.name), 'utf-8');

      expect(readSchemaVersion(db)).toBe(156);
      expect(() => prepareMigrationRuntimeManifest(db.name, drizzleDir(), readSchemaVersion(db)))
        .toThrow('applied migration runtime identity changed at seq 156 (0156_promote_orca_side_chat.sql)');
      expect(readSchemaVersion(db)).toBe(156);
      expect(readFileSync(migrationRuntimeManifestPath(db.name), 'utf-8')).toBe(oldManifest);
      expect(columnNames(db, 'sessions')).toContain('side_chat_promoted');
      expect(columnNames(db, 'schedules')).not.toContain('primary_host_key');
    } finally {
      rmSync(oldMigrations, { recursive: true, force: true });
      cleanup();
    }
  });

  it.each([false, true])('replays follow-up promotion and retains native identity (column already present: %s)', (columnPresent) => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
        CREATE TABLE schedules (id TEXT PRIMARY KEY);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, sdk_session_id TEXT, orca_role TEXT);
        CREATE TABLE session_goals (session_id TEXT PRIMARY KEY);
        CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
        CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT);
        INSERT INTO sessions VALUES ('live', 'side-chat', 'active', 'native-live', 'lead'),
          ('empty', 'side-chat', 'active', 'native-empty', NULL), ('failed', 'side-chat', 'active', 'native-failed', NULL),
          ('legacy-archive', 'side-chat', 'archived', 'native-legacy-archive', 'lead');
        INSERT INTO orca_teams VALUES ('team-live', 'live', 'active'),
          ('team-empty', 'empty', 'active'), ('team-failed', 'failed', 'failed'), ('team-legacy', 'legacy-archive', 'active');
        INSERT INTO orca_workers VALUES ('worker', 'team-live'), ('failed-worker', 'team-failed'), ('legacy-worker', 'team-legacy');
      `);
      if (columnPresent) db.exec('ALTER TABLE sessions ADD side_chat_promoted integer DEFAULT false NOT NULL');
      const replay = replaySparseFixture(db, 155);
      expect(replay.applied.map(migration => migration.fileName)).toEqual([
        '0156_schedule_primary_host.sql',
        '0157_promote_orca_side_chat.sql',
        '0158_close_linked_side_chat.sql',
        '0159_restore_native_usage_currency.sql',
        '0160_native_usage_amount_metadata.sql',
        '0161_schedule_model_group.sql',
        '0162_schedule_mr_observation.sql',
        '0163_purge_deleted_task_history.sql',
        '0164_flat_prism.sql',
        '0165_whole_nemesis.sql',
        '0166_schedule_revision.sql',
        '0167_token_usage_harness.sql',
        '0168_acp_usage_reference_price.sql',
        '0169_pending-session-model-choice.sql',
        '0170_subagent_transcript_entries.sql',
        '0171_session_title_source.sql',
        '0172_goal_network_recovery_budget.sql',
        '0173_session_im_channel.sql',
        '0174_spicy_secret_warriors.sql',
        '0175_yummy_ozymandias.sql',
        '0176_schedule_group_delivery.sql',
        '0177_review_start_receipts.sql',
        '0178_video_settlements.sql',
        '0179_script_session_source.sql',
        '0180_partial_messages_rewind_at_index.sql',
        '0181_last_turn_inbox_policy.sql',
        '0182_partial_messages_boundary_visible_indexes.sql',
        '0183_partial_messages_authority_index.sql',
        '0184_orca_peer_collab_hub.sql',
        '0185_ghost_cards_session_index.sql',
        '0186_orca_peer_collab_board_sync.sql',
      ]);
      expect(columnNames(db, 'schedules')).toContain('model_group');
      expect(columnNames(db, 'schedules')).toContain('schedule_revision');
      expect(columnNames(db, 'schedules')).toContain('primary_host_key');
      expect(columnNames(db, 'schedules')).toContain('group_delivery');
      const reopened = createBetterSqliteDatabase(db.name);
      try {
        expect(reopened.prepare("SELECT side_chat_promoted FROM sessions WHERE id = 'live'").pluck().get()).toBe(1);
        reopened.exec(`
          ALTER TABLE orca_teams ADD completed_at INTEGER;
          ALTER TABLE orca_teams ADD updated_at INTEGER;
          ALTER TABLE orca_workers ADD session_id TEXT;
          ALTER TABLE orca_workers ADD status TEXT;
          INSERT INTO sessions (id, source, status, sdk_session_id)
            VALUES ('interrupted', 'side-chat', 'active', 'native-interrupted');
          INSERT INTO orca_teams (id, lead_session_id, status) VALUES ('team-interrupted', 'interrupted', 'active');
          INSERT INTO orca_workers (id, team_id) VALUES ('worker-interrupted', 'team-interrupted');
        `);
        reconcileStrandedOrcaLeads(reopened);
        expect(reopened.prepare('SELECT id, source, sdk_session_id, side_chat_promoted FROM sessions ORDER BY id').all())
          .toEqual([
            { id: 'empty', source: 'side-chat', sdk_session_id: 'native-empty', side_chat_promoted: 0 },
            { id: 'failed', source: 'side-chat', sdk_session_id: 'native-failed', side_chat_promoted: 0 },
            { id: 'interrupted', source: 'side-chat', sdk_session_id: 'native-interrupted', side_chat_promoted: 1 },
            { id: 'legacy-archive', source: 'side-chat', sdk_session_id: 'native-legacy-archive', side_chat_promoted: 1 },
            { id: 'live', source: 'side-chat', sdk_session_id: 'native-live', side_chat_promoted: 1 },
          ]);
        expect(reopened.prepare("SELECT status FROM orca_teams WHERE id = 'team-legacy'").pluck().get()).toBe('active');
      } finally {
        reopened.close();
      }
    } finally {
      cleanup();
    }
  });

  it('stops only the confirmed follow-up team after restarting against the archived rows', () => {
    const { db, cleanup } = createTempDb();
    try {
      runMigrationReplay(db, { drizzleDir: drizzleDir() });
      db.exec("INSERT INTO sessions (id, created_at, updated_at) VALUES ('parent', 1, 1)");
      for (const id of ['ordinary', 'confirmed']) {
        db.prepare(`
          INSERT INTO sessions (id, parent_session_id, source, side_chat_promoted, orca_role, created_at, updated_at)
          VALUES (?, 'parent', 'side-chat', 1, 'lead', 1, 1)
        `).run(id);
        db.prepare("INSERT INTO sessions (id, orca_role, created_at, updated_at) VALUES (?, 'worker', 1, 1)").run(id + '-worker');
        db.prepare("INSERT INTO orca_teams (id, lead_session_id, created_at, updated_at) VALUES (?, ?, 1, 1)").run(id, id);
        db.prepare(`
          INSERT INTO orca_workers (id, team_id, session_id, status, created_at, updated_at)
          VALUES (?, ?, ?, 'running', 1, 1)
        `).run(id, id, id + '-worker');
        runDbTransaction(db, {
          name: 'sessions.setTerminalStatus',
          args: { sessionId: id, status: 'archived', ...(id === 'confirmed' && { sideChatCloseParentId: 'parent' }) },
        });
      }
      db.exec(`
        INSERT INTO sessions (id, status, orca_role, created_at, updated_at)
          VALUES ('deleted-worker', 'deleted', 'worker', 1, 1);
        INSERT INTO orca_workers (id, team_id, session_id, status, created_at, updated_at)
          VALUES ('deleted', 'confirmed', 'deleted-worker', 'done', 1, 1);
      `);
      db.close();
      const reopened = createBetterSqliteDatabase(db.name);
      try {
        const readRecoveryState = () => ({
          teams: reopened.prepare('SELECT id, status FROM orca_teams ORDER BY id').all(),
          workers: reopened.prepare('SELECT id, status FROM orca_workers ORDER BY id').all(),
          sessions: reopened.prepare(
            "SELECT id, status, orca_role, side_chat_close_pending FROM sessions WHERE id <> 'parent' ORDER BY id",
          ).all(),
        });
        const beforeRecovery = readRecoveryState();
        expect(beforeRecovery.sessions).toContainEqual({
          id: 'confirmed', status: 'archived', orca_role: 'lead', side_chat_close_pending: 1,
        });
        reopened.exec(`
          CREATE TEMP TRIGGER fail_close_intent_clear BEFORE UPDATE OF side_chat_close_pending ON sessions
          WHEN OLD.id = 'confirmed' AND OLD.side_chat_close_pending = 1 AND NEW.side_chat_close_pending = 0
          BEGIN SELECT RAISE(ABORT, 'close intent clear interrupted'); END;
        `);
        reconcileStrandedOrcaLeads(reopened);
        expect(readRecoveryState()).toEqual(beforeRecovery);
        reopened.exec('DROP TRIGGER fail_close_intent_clear');

        reconcileStrandedOrcaLeads(reopened);
        const completed = readRecoveryState();
        expect(completed).toEqual({
          teams: [
            { id: 'confirmed', status: 'completed' }, { id: 'ordinary', status: 'active' },
          ],
          workers: [
            { id: 'confirmed', status: 'done' }, { id: 'deleted', status: 'done' }, { id: 'ordinary', status: 'running' },
          ],
          sessions: [
            { id: 'confirmed', status: 'archived', orca_role: null, side_chat_close_pending: 0 },
            { id: 'confirmed-worker', status: 'archived', orca_role: 'worker', side_chat_close_pending: 0 },
            { id: 'deleted-worker', status: 'deleted', orca_role: 'worker', side_chat_close_pending: 0 },
            { id: 'ordinary', status: 'archived', orca_role: 'lead', side_chat_close_pending: 0 },
            { id: 'ordinary-worker', status: 'active', orca_role: 'worker', side_chat_close_pending: 0 },
          ],
        });
        reconcileStrandedOrcaLeads(reopened);
        expect(readRecoveryState()).toEqual(completed);
      } finally {
        reopened.close();
      }
    } finally {
      cleanup();
    }
  });
});

describeMigrationReplay('explicit PR association upgrade', () => {
  it.each([140, 143])('keeps existing links visible from schema %i across upgrade and reopen', async (version) => {
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-pr-upgrade-'));
    const staged = path.join(root, 'before'); mkdirSync(staged);
    const filename = path.join(root, 'fixture.db');
    let db = createBetterSqliteDatabase(filename);
    try {
      loadSqliteVec(db);
      for (const migration of listMigrations(drizzleDir()).filter(m => m.seq < 141)) {
        copyFileSync(migration.sqlPath, path.join(staged, migration.fileName));
        if (migration.tsScriptPath) {
          mkdirSync(path.join(staged, 'scripts'), { recursive: true });
          copyFileSync(migration.tsScriptPath, path.join(staged, 'scripts', path.basename(migration.tsScriptPath)));
        }
      }
      db.transaction(() => runMigrationReplay(db, { drizzleDir: staged }))();
      db.prepare('INSERT INTO sessions (id,created_at,updated_at) VALUES (?,1,1)').run('fixture');
      const insert = db.prepare(`INSERT INTO session_pr_refs
        (id,session_id,owner,repo,pr_number,url,first_seen_at,last_seen_at,pinned,priority,manually_added,removed_at)
        VALUES (?, 'fixture', 'example', 'repo', ?, ?, 1, 2, ?, ?, ?, ?)`);
      insert.run('manual', 1, 'https://github.com/example/repo/pull/1', 0, 7, 1, null);
      insert.run('pinned', 2, 'https://github.com/example/repo/pull/2', 1, 9, 0, null);
      insert.run('legacy', 3, 'https://github.com/example/repo/pull/3', 0, 0, 0, null);
      insert.run('removed', 4, 'https://github.com/example/repo/pull/4', 0, 3, 1, 42);
      insert.run('removed-auto', 5, 'https://github.com/example/repo/pull/5', 0, 0, 0, 43);
      if (version === 143) {
        for (const migration of listMigrations(drizzleDir()).filter(m => m.seq >= 141 && m.seq <= 143)) {
          copyFileSync(migration.sqlPath, path.join(staged, migration.fileName));
        }
        runMigrationReplay(db, { drizzleDir: staged });
      }
      runMigrationReplay(db, { drizzleDir: drizzleDir() });
      const read = () => db.prepare('SELECT id,association_source,association_origin,priority,removed_at FROM session_pr_refs ORDER BY id').all();
      const upgraded = read();
      expect(upgraded).toEqual([
        { id: 'legacy', association_source: 'explicit', association_origin: 'upgrade', priority: 0, removed_at: null },
        { id: 'manual', association_source: 'explicit', association_origin: null, priority: 7, removed_at: null },
        { id: 'pinned', association_source: 'explicit', association_origin: null, priority: 9, removed_at: null },
        { id: 'removed', association_source: 'explicit', association_origin: null, priority: 3, removed_at: 42 },
        { id: 'removed-auto', association_source: 'legacy', association_origin: null, priority: 0, removed_at: 43 },
      ]);
      setCurrentDbClient({ drizzle: drizzle(db) } as unknown as DbClient, 'fixture');
      expect((await listPrRefs('fixture')).map(ref => ref.id)).toEqual(['pinned', 'manual', 'legacy']);
      expect((await listAllPrRefs()).map(ref => ref.id)).toEqual(['pinned', 'manual', 'legacy']);
      expect(await listPrRefs('unassociated')).toEqual([]);
      await managePrRefs('fixture', { action: 'remove', id: 'legacy' }, async () => undefined);
      const removed = read();
      db.prepare('INSERT INTO github_observations (key,state,updated_at) VALUES (?,?,?)').run('fixture', '{"sequence":1}', 1);
      db.close(); db = createBetterSqliteDatabase(filename); loadSqliteVec(db);
      setCurrentDbClient({ drizzle: drizzle(db) } as unknown as DbClient, 'fixture');
      expect(runMigrationReplay(db, { drizzleDir: drizzleDir() }).applied).toHaveLength(0);
      expect(read()).toEqual(removed);
      expect((await listPrRefs('fixture')).map(ref => ref.id)).toEqual(['pinned', 'manual']);
      expect(db.prepare('SELECT state FROM github_observations WHERE key = ?').pluck().get('fixture')).toBe('{"sequence":1}');
    } finally { clearCurrentDbClient(); db.close(); rmSync(root, { recursive: true, force: true }); }
  });
});

function seedFixture(db: Database.Database, name: string): void {
  db.exec(readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8'));
}

function tableExists(db: Database.Database, tableName: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName) !==
    undefined
  );
}

function indexExists(db: Database.Database, indexName: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(indexName) !==
    undefined
  );
}

function triggerExists(db: Database.Database, triggerName: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(triggerName) !==
    undefined
  );
}

function columnNames(db: Database.Database, tableName: string): string[] {
  return db
    .prepare(`PRAGMA table_info('${tableName}')`)
    .all()
    .map((row) => String((row as { name: unknown }).name));
}

function replaySparseFixture(db: Database.Database, currentVersion: number, cap = 186) {
  const pending = listMigrations(drizzleDir()).filter(migration => migration.seq > currentVersion && migration.seq <= cap);
  return runMigrationReplay(db, { drizzleDir: drizzleDir(), currentVersion, pending });
}

describeMigrationReplay('migration replay', () => {
  it.each(['missing', 'legacy', 'partial'])(
    'replays remote report persistence with %s Worker schema',
    (shape) => {
      const { db, cleanup } = createTempDb();
      try {
        db.exec("CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY)");
        if (shape !== 'missing') db.exec(`CREATE TABLE orca_workers (id TEXT PRIMARY KEY${shape === 'partial' ? ', pending_remote_report TEXT' : ''}); INSERT INTO orca_workers (id) VALUES ('worker-1');`);
        db.exec("CREATE TABLE bot_delegations (id TEXT PRIMARY KEY)");
        db.exec("INSERT INTO sessions (id) VALUES ('legacy-session')");
        db.exec(readFileSync(path.join(drizzleDir(), '0083_gray_katie_power.sql'), 'utf-8'));
        db.exec(readFileSync(path.join(drizzleDir(), '0088_thankful_captain_midlands.sql'), 'utf-8'));
        db.exec(readFileSync(path.join(drizzleDir(), '0045_living_namor.sql'), 'utf-8'));
        db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY)");
        const result = replaySparseFixture(db, 124);
        expect(result.applied.map((migration) => migration.seq)).toEqual([
          125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142,
          143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186,
        ]);
        expect(columnNames(db, 'chat_cache_rooms')).toEqual(['namespace', 'room_id', 'state', 'version']);
        expect(columnNames(db, 'sessions')).toContain('scheduled_model_baseline');
        expect(columnNames(db, 'auxiliary_usage_receipts')).toContain('receipt_id');
        expect(columnNames(db, 'auxiliary_usage_receipts')).not.toContain('owner_id');
        expect(columnNames(db, 'sessions')).toContain('notifications_muted');
        expect(columnNames(db, 'sessions')).toContain('last_activity_at');
        expect(db.prepare('SELECT last_activity_at FROM sessions').get()).toEqual({ last_activity_at: null });
        expect(tableExists(db, 'plugin_usage_subjects')).toBe(true);
        expect(tableExists(db, 'plugin_usage_events')).toBe(true);
        expect(columnNames(db, 'plugin_usage_events')).toContain('entry_kind');
        expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='plugin_usage_events_pending_idx'").get()).toEqual({ name: 'plugin_usage_events_pending_idx' });
        expect(tableExists(db, 'orca_remote_opens')).toBe(true);
        if (shape !== 'missing') {
          expect(columnNames(db, 'orca_workers')).toEqual(expect.arrayContaining(['pending_remote_report', 'remote_stop_confirmed_at']));
          expect(db.prepare('SELECT id FROM orca_workers').all()).toEqual([{ id: 'worker-1' }]);
        }
      } finally {
        cleanup();
      }
    },
  );
  it.each(['none', 'partial', 'all'])(
    'preserves PR associations when %s management/provider columns already exist',
    (existing) => {
      const { db, cleanup } = createTempDb();
      try {
        db.exec(
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY)',
        );
        db.exec(readFileSync(path.join(drizzleDir(), '0045_living_namor.sql'), 'utf-8'));
        db.exec("INSERT INTO sessions (id) VALUES ('s')");
        db.prepare('INSERT INTO session_pr_refs VALUES (?,?,?,?,?,?,?,?)').run(
          'r',
          's',
          'example',
          'repo',
          1,
          'https://github.com/example/repo/pull/1',
          10,
          20,
        );
        if (existing !== 'none') {
          db.exec('ALTER TABLE session_pr_refs ADD pinned integer DEFAULT false NOT NULL');
          db.exec('ALTER TABLE session_pr_refs ADD priority integer DEFAULT 0 NOT NULL');
          db.exec("ALTER TABLE session_pr_refs ADD provider text DEFAULT 'github' NOT NULL");
        }
        if (existing === 'all') {
          db.exec('ALTER TABLE session_pr_refs ADD manually_added integer DEFAULT false NOT NULL');
          db.exec('ALTER TABLE session_pr_refs ADD removed_at integer');
          db.exec("ALTER TABLE session_pr_refs ADD host text DEFAULT 'github.com' NOT NULL");
        }
        db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY)");
        replaySparseFixture(db, 137);
        expect(db.prepare('SELECT * FROM session_pr_refs').get()).toEqual({
          id: 'r',
          session_id: 's',
          owner: 'example',
          repo: 'repo',
          pr_number: 1,
          url: 'https://github.com/example/repo/pull/1',
          first_seen_at: 10,
          last_seen_at: 20,
          pinned: 0,
          priority: 0,
          manually_added: 0,
          removed_at: null,
          association_source: 'explicit',
          association_origin: 'upgrade',
          provider: 'github',
          host: 'github.com',
        });
      } finally {
        cleanup();
      }
    },
  );

  it('keeps existing tool usage when upgrading the invocation ledger', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec("CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL)");
      db.exec(readFileSync(path.join(drizzleDir(), '0128_demonic_odin.sql'), 'utf-8'));
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
      db.prepare('INSERT INTO plugin_usage_subjects (id,source_kind,ghost_id,display_name,recording_started_at) VALUES (?,?,?,?,?)')
        .run('subject', 'manual', 'plugin', 'Plugin', 100);
      db.prepare('INSERT INTO plugin_usage_events (call_id,subject_id,history_generation,occurred_at,tool_name) VALUES (?,?,?,?,?)')
        .run('legacy-tool', 'subject', 0, 100, 'run');
      db.exec(readFileSync(path.join(drizzleDir(), '0083_gray_katie_power.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0088_thankful_captain_midlands.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0045_living_namor.sql'), 'utf-8'));
      db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY)");
      replaySparseFixture(db, 131);
      expect(db.prepare('SELECT call_id,subject_id,occurred_at,entry_kind FROM plugin_usage_events').all()).toEqual([
        { call_id: 'legacy-tool', subject_id: 'subject', occurred_at: 100, entry_kind: 'tool' },
      ]);
    } finally { cleanup(); }
  });
  it('rolls back migration 131 on failure and safely retries from schema 130', () => {
    const { db, cleanup } = createTempDb();
    try {
      const tempDrizzle = createTempDrizzleDir();
      try {
        copyFileSync(
          path.join(drizzleDir(), '0131_amused_puff_adder.sql'),
          path.join(tempDrizzle.dir, '0131_amused_puff_adder.sql'),
        );
        db.exec(`
          CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO migration_meta (key, value) VALUES ('schema_version', '130');
          CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
          INSERT INTO migration_history VALUES (130, '0130_parallel_devos.sql', 'fixture-hash', 1);
          CREATE TABLE sessions (id TEXT PRIMARY KEY);
          INSERT INTO sessions (id) VALUES ('existing-session');
          CREATE TRIGGER fail_schema_version_131
          BEFORE UPDATE ON migration_meta
          WHEN NEW.key = 'schema_version' AND NEW.value = '131'
          BEGIN
            SELECT RAISE(ABORT, 'injected schema version failure');
          END;
        `);

        expect(() => runMigrationReplay(db, { drizzleDir: tempDrizzle.dir })).toThrow(
          'injected schema version failure',
        );
        expect(columnNames(db, 'sessions')).not.toContain('last_activity_at');
        expect(db.prepare("SELECT value FROM migration_meta WHERE key = 'schema_version'").pluck().get()).toBe('130');
        expect(db.prepare('SELECT count(*) FROM migration_history WHERE seq = 131').pluck().get()).toBe(0);

        db.exec('DROP TRIGGER fail_schema_version_131');
        const retry = runMigrationReplay(db, { drizzleDir: tempDrizzle.dir });

        expect(retry.applied.map((migration) => migration.seq)).toEqual([131]);
        expect(columnNames(db, 'sessions')).toContain('last_activity_at');
        expect(db.prepare("SELECT value FROM migration_meta WHERE key = 'schema_version'").pluck().get()).toBe('131');
        expect(db.prepare('SELECT count(*) FROM migration_history WHERE seq = 131').pluck().get()).toBe(1);
        expect(db.prepare('SELECT id FROM sessions').all()).toEqual([{ id: 'existing-session' }]);
      } finally {
        tempDrizzle.cleanup();
      }
    } finally { cleanup(); }
  });
  it('adds nullable sessions.hidden_at to a populated database without touching existing tasks', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec("CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL)");
      db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, pinned_at INTEGER, updated_at INTEGER NOT NULL); INSERT INTO sessions VALUES ('a', 'Visible', 'active', NULL, 1), ('b', 'Pinned', 'archived', 5, 2);");
      db.exec("CREATE TABLE bot_delegations (id TEXT PRIMARY KEY)");
      db.exec(readFileSync(path.join(drizzleDir(), '0083_gray_katie_power.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0088_thankful_captain_midlands.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0045_living_namor.sql'), 'utf-8'));
      db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY)");
      const result = replaySparseFixture(db, 125);
      expect(result.applied.map((migration) => migration.seq)[0]).toBe(126);
      expect(columnNames(db, 'sessions')).toContain('hidden_at');
      expect(db.prepare('SELECT id, title, status, pinned_at, updated_at, hidden_at FROM sessions ORDER BY id').all()).toEqual([
        { id: 'a', title: 'Visible', status: 'active', pinned_at: null, updated_at: 1, hidden_at: null },
        { id: 'b', title: 'Pinned', status: 'archived', pinned_at: 5, updated_at: 2, hidden_at: null },
      ]);
      db.prepare("UPDATE sessions SET hidden_at = 9 WHERE id = 'a'").run();
      expect(db.prepare("SELECT count(*) AS n FROM sessions WHERE hidden_at IS NULL").get()).toEqual({ n: 1 });
    } finally { cleanup(); }
  });
  it('defaults sessions.notifications_muted to unmuted on a populated database', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec("CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL)");
      db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL); INSERT INTO sessions VALUES ('a', 'Loud', 'active', 1), ('b', 'Archived', 'archived', 2);");
      db.exec("CREATE TABLE plugin_usage_events (call_id TEXT PRIMARY KEY)");
      db.exec(readFileSync(path.join(drizzleDir(), '0083_gray_katie_power.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0088_thankful_captain_midlands.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0045_living_namor.sql'), 'utf-8'));
      db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY)");
      const result = replaySparseFixture(db, 129);
      expect(result.applied.map((migration) => migration.seq)).toEqual([
        130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186,
      ]);
      expect(columnNames(db, 'sessions')).toContain('notifications_muted');
      expect(db.prepare('SELECT id, notifications_muted FROM sessions ORDER BY id').all()).toEqual([
        { id: 'a', notifications_muted: 0 },
        { id: 'b', notifications_muted: 0 },
      ]);
      db.prepare("UPDATE sessions SET notifications_muted = 1 WHERE id = 'a'").run();
      expect(db.prepare('SELECT id FROM sessions WHERE notifications_muted = 0').all()).toEqual([{ id: 'b' }]);
    } finally { cleanup(); }
  });
  it('commits the complete fresh schema and task presets in one outer transaction', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.transaction(() => {
        runMigrationReplay(db, { drizzleDir: drizzleDir() });
        initializeTaskTagPresets(db);
      })();
      expect(
        db.prepare("SELECT value FROM migration_meta WHERE key='schema_version'").pluck().get(),
      ).toBe(String(maxMigrationSeq()));
      expect(
        db.prepare("SELECT count(*) FROM task_tags WHERE id LIKE 'preset:%'").pluck().get(),
      ).toBe(6);
      expect(db.prepare('SELECT count(*) FROM task_tags').pluck().get()).toBe(12);
    } finally {
      cleanup();
    }
  });
  it('adds runtime provenance without certifying or changing legacy context values', () => {
    const { db, cleanup } = createTempDb();
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'cindy-context-provenance-'));
    try {
      db.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, context_tokens INTEGER, context_window INTEGER);
        INSERT INTO sessions VALUES ('legacy', 140500, 1050000);`);
      const migration = listMigrations(drizzleDir()).find((item) => item.fileName.endsWith('_context_window_runtime.sql'))!;
      copyFileSync(migration.sqlPath, path.join(stagedDir, migration.fileName));
      runMigrationReplay(db, { drizzleDir: stagedDir, currentVersion: migration.seq - 1 });
      expect(db.prepare('SELECT * FROM sessions').get()).toEqual({
        id: 'legacy', context_tokens: 140500, context_window: 1050000, context_window_runtime: null,
      });
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      cleanup();
    }
  });

  it.each(['missing table', 'legacy table', 'existing column'] as const)(
    'replays the scheduled Harness migration safely with %s',
    (state) => {
      const { db, cleanup } = createTempDb();
      const stagedDir = mkdtempSync(path.join(tmpdir(), 'xdmaker-drizzle-scheduled-harness-'));
      try {
        db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
        const migration = listMigrations(drizzleDir()).find((item) => item.seq === 104)!;
        copyFileSync(migration.sqlPath, path.join(stagedDir, migration.fileName));
        mkdirSync(path.join(stagedDir, 'scripts'));
        copyFileSync(migration.tsScriptPath!, path.join(stagedDir, 'scripts', path.basename(migration.tsScriptPath!)));
        if (state !== 'missing table') {
          db.exec(`CREATE TABLE schedules (id TEXT PRIMARY KEY, agent_kind TEXT, model TEXT);
            INSERT INTO schedules VALUES ('legacy-schedule', 'codex', 'legacy-model');`);
          if (state === 'existing column') {
            db.exec(`ALTER TABLE schedules ADD model_agent_kind TEXT;
              UPDATE schedules SET model_agent_kind = 'pi';`);
          }
        }
        for (let replay = 0; replay < 2; replay += 1) {
          const result = runMigrationReplay(db, { drizzleDir: stagedDir, currentVersion: 103 });
          expect(result.applied.map((item) => item.seq)).toEqual([104]);
          if (state === 'missing table') {
            expect(tableExists(db, 'schedules')).toBe(false);
          } else {
            expect(db.prepare('SELECT * FROM schedules').all()).toEqual([{
              id: 'legacy-schedule', agent_kind: 'codex', model: 'legacy-model',
              model_agent_kind: state === 'existing column' ? 'pi' : null,
            }]);
          }
          expect(db.prepare("SELECT value FROM migration_meta WHERE key = 'schema_version'").pluck().get()).toBe('104');
        }
      } finally {
        rmSync(stagedDir, { recursive: true, force: true });
        cleanup();
      }
    },
  );

  it.each(['missing table', 'legacy table', 'existing column'])(
    'replays the scheduled Agent location migration with %s', (state) => {
      const { db, cleanup } = createTempDb();
      const stagedDir = mkdtempSync(path.join(tmpdir(), 'cindy-scheduled-agent-location-'));
      try {
        db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
        const migration = listMigrations(drizzleDir()).find((item) => item.fileName.endsWith('_schedule_model_location.sql'))!;
        copyFileSync(migration.sqlPath, path.join(stagedDir, migration.fileName));
        mkdirSync(path.join(stagedDir, 'scripts'));
        copyFileSync(migration.tsScriptPath!, path.join(stagedDir, 'scripts', path.basename(migration.tsScriptPath!)));
        if (state !== 'missing table') {
          db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY, prompt TEXT); INSERT INTO schedules VALUES ('old', 'keep this prompt');");
          if (state === 'existing column') db.exec("ALTER TABLE schedules ADD model_agent_device_id TEXT; UPDATE schedules SET model_agent_device_id = 'shared:owner';");
        }
        for (let replay = 0; replay < 2; replay += 1) {
          runMigrationReplay(db, { drizzleDir: stagedDir, currentVersion: migration.seq - 1 });
          if (state === 'missing table') expect(tableExists(db, 'schedules')).toBe(false);
          else expect(db.prepare('SELECT * FROM schedules').all()).toEqual([{ id: 'old', prompt: 'keep this prompt',
            model_agent_device_id: state === 'existing column' ? 'shared:owner' : null }]);
        }
      } finally {
        rmSync(stagedDir, { recursive: true, force: true });
        cleanup();
      }
    },
  );

  it('replays every drizzle migration into a fresh database', () => {
    const { db, cleanup } = createTempDb();
    try {
      const result = runMigrationReplay(db, { drizzleDir: drizzleDir() });
      const schemaVersion = db
        .prepare("SELECT value FROM migration_meta WHERE key='schema_version'")
        .pluck()
        .get();
      const historyCount = db.prepare('SELECT COUNT(*) FROM migration_history').pluck().get();
      const partialIndexes = db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type='index'
             AND name IN (
               'uniq_active_team_per_lead',
               'uniq_orca_workers_focused_per_team',
               'uniq_wechat_inbox_running_session',
               'uniq_wechat_sync_active'
             )
           ORDER BY name`,
        )
        .pluck()
        .all();
      const unreadRunPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT count(*) FROM schedule_runs
           WHERE read_at IS NULL
             AND status IN ('success', 'failed', 'aborted', 'interrupted')`,
        )
        .all() as Array<{ detail: string }>;

      expect(result.applied.map((migration) => migration.seq)).toEqual(
        listMigrations(drizzleDir()).map((migration) => migration.seq),
      );
      expect(schemaVersion).toBe(String(maxMigrationSeq()));
      expect(historyCount).toBe(result.applied.length);
      expect(partialIndexes).toEqual([
        'uniq_active_team_per_lead',
        'uniq_orca_workers_focused_per_team',
        'uniq_wechat_inbox_running_session',
        'uniq_wechat_sync_active',
      ]);
      expect(tableExists(db, 'wechat_sync_state')).toBe(true);
      expect(tableExists(db, 'wechat_inbox')).toBe(true);
      expect(tableExists(db, 'wechat_outbox')).toBe(true);
      expect(tableExists(db, 'wechat_file_attachments')).toBe(true);
      expect(tableExists(db, 'schedule_session_latest_runs')).toBe(true);
      expect(tableExists(db, 'bot_groups')).toBe(true);
      expect(tableExists(db, 'bot_group_members')).toBe(true);
      expect(tableExists(db, 'bot_group_messages')).toBe(true);
      expect(indexExists(db, 'uniq_bot_group_messages_group_sequence')).toBe(true);
      expect(indexExists(db, 'uniq_bot_group_messages_group_client')).toBe(true);
      expect(indexExists(db, 'idx_bot_group_members_bot')).toBe(true);
      expect(tableExists(db, 'bot_group_plans')).toBe(true);
      expect(tableExists(db, 'bot_group_plan_steps')).toBe(true);
      expect(indexExists(db, 'idx_bot_group_plans_group_created')).toBe(true);
      expect(indexExists(db, 'idx_messages_active_error_tail')).toBe(true);
      expect(columnNames(db, 'schedule_runs')).toContain('mr_observation');
      expect(indexExists(db, 'idx_schedule_runs_mr_observation')).toBe(true);
      expect(indexExists(db, 'idx_schedule_runs_running_schedule')).toBe(true);
      expect(indexExists(db, 'idx_schedule_runs_running_heartbeat')).toBe(true);
      expect(indexExists(db, 'idx_schedule_runs_running_legacy')).toBe(true);
      expect(indexExists(db, 'idx_schedule_runs_unread_terminal')).toBe(true);
      expect(indexExists(db, 'idx_schedule_runs_session_latest')).toBe(true);
      expect(indexExists(db, 'idx_skill_usage_exposures_skill_recent')).toBe(true);
      expect(indexExists(db, 'idx_skill_usage_exposures_skill_recent_any_version')).toBe(true);
      expect(indexExists(db, 'idx_skill_usage_exposures_analyzer_recent_source')).toBe(true);
      expect(triggerExists(db, 'schedule_session_latest_run_insert')).toBe(true);
      expect(triggerExists(db, 'schedule_session_latest_run_delete')).toBe(true);
      expect(triggerExists(db, 'schedule_session_latest_run_update')).toBe(true);
      expect(unreadRunPlan.some((row) => row.detail.includes('idx_schedule_runs_unread_terminal')))
        .toBe(true);

      db.prepare("INSERT INTO sessions (id, created_at, updated_at) VALUES ('s-cjk', 1, 1)").run();
      db.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES ('m-cjk', 'c-cjk', 's-cjk', 'user', '登录报错了', 1)`,
      ).run();
      const indexed = db
        .prepare('SELECT content FROM messages_fts WHERE message_id = ?')
        .get('m-cjk') as { content: string };
      expect(indexed.content).toBe('登 录 报 错 了');
      expect(
        db
          .prepare("SELECT message_id FROM messages_fts WHERE messages_fts MATCH '\"登 录\"'")
          .pluck()
          .all(),
      ).toEqual(['m-cjk']);
    } finally {
      cleanup();
    }
  });

  it('upgrades a schema v39 Orca workflow database through the 0040 script', () => {
    const { db, cleanup } = createTempDb();
    try {
      seedFixture(db, 'schema-v39-orca-workflow.sql');
      db.exec('CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY)');

      const result = replaySparseFixture(db, 39, 184);
      const workerRows = db
        .prepare(
          `SELECT id, team_id, role, focused
           FROM orca_workers
           ORDER BY created_at`,
        )
        .all();
      const expectedSeqs = listMigrations(drizzleDir())
        .filter((migration) => migration.seq > 39 && migration.seq <= 184)
        .map((migration) => migration.seq);

      expect(result.applied.map((migration) => migration.seq)).toEqual(expectedSeqs);
      expect(tableExists(db, 'orca_workflows')).toBe(false);
      expect(tableExists(db, 'orca_teams')).toBe(true);
      expect(columnNames(db, 'orca_workers')).toEqual(
        expect.arrayContaining(['team_id', 'role', 'focused', 'idle_since']),
      );
      expect(columnNames(db, 'orca_workers')).not.toContain('workflow_id');
      expect(workerRows).toEqual([
        { id: 'worker-1', team_id: 'team-1', role: 'developer', focused: 1 },
        { id: 'worker-2', team_id: 'team-1', role: 'developer', focused: 0 },
      ]);
      expect(indexExists(db, 'uniq_active_team_per_lead')).toBe(true);
      expect(indexExists(db, 'uniq_orca_workers_focused_per_team')).toBe(true);
      expect(indexExists(db, 'idx_orca_workers_workflow_id')).toBe(false);
      expect(columnNames(db, 'schedules')).toContain('fast_mode');
    } finally {
      cleanup();
    }
  });

  it('converts legacy permission_mode=plan sessions into plan_mode_enabled via 0060', () => {
    const { db, cleanup } = createTempDb();
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'xdmaker-drizzle-pre0060-'));
    const replay0060Dir = mkdtempSync(path.join(tmpdir(), 'xdmaker-drizzle-only0060-'));
    try {
      for (const migration of listMigrations(drizzleDir())) {
        if (migration.seq >= 60) continue;
        copyFileSync(migration.sqlPath, path.join(stagedDir, migration.fileName));
        if (migration.tsScriptPath) {
          mkdirSync(path.join(stagedDir, 'scripts'), { recursive: true });
          copyFileSync(
            migration.tsScriptPath,
            path.join(stagedDir, 'scripts', path.basename(migration.tsScriptPath)),
          );
        }
      }
      runMigrationReplay(db, { drizzleDir: stagedDir });
      const now = Date.now();
      db.prepare(
        `INSERT INTO sessions (id, permission_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      ).run('legacy-plan-session', 'plan', now, now);
      db.prepare(
        `INSERT INTO sessions (id, permission_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      ).run('plain-session', 'acceptEdits', now, now);

      const result = runMigrationReplay(db, { drizzleDir: drizzleDir() });

      expect(result.applied.map((migration) => migration.seq)).toContain(60);
      expect(columnNames(db, 'sessions')).toContain('plan_mode_enabled');
      const rows = db
        .prepare(
          `SELECT id, permission_mode, plan_mode_enabled FROM sessions ORDER BY id`,
        )
        .all();
      expect(rows).toEqual([
        { id: 'legacy-plan-session', permission_mode: 'ask', plan_mode_enabled: 1 },
        { id: 'plain-session', permission_mode: 'acceptEdits', plan_mode_enabled: 0 },
      ]);

      const migration0060 = listMigrations(drizzleDir()).find((migration) => migration.seq === 60);
      expect(migration0060).toBeDefined();
      copyFileSync(migration0060!.sqlPath, path.join(replay0060Dir, migration0060!.fileName));
      if (migration0060!.tsScriptPath) {
        mkdirSync(path.join(replay0060Dir, 'scripts'), { recursive: true });
        copyFileSync(
          migration0060!.tsScriptPath,
          path.join(replay0060Dir, 'scripts', path.basename(migration0060!.tsScriptPath)),
        );
      }
      const replayResult = runMigrationReplay(db, { drizzleDir: replay0060Dir, currentVersion: 59 });
      expect(replayResult.applied.map((migration) => migration.seq)).toEqual([60]);
      const replayRows = db
        .prepare(
          `SELECT id, permission_mode, plan_mode_enabled FROM sessions ORDER BY id`,
        )
        .all();
      expect(replayRows).toEqual(rows);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      rmSync(replay0060Dir, { recursive: true, force: true });
      cleanup();
    }
  });

  it('bridges the exact legacy migration lineage through 0074 replay up to schema 176', () => {
    const { db, cleanup } = createTempDb();
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'cindy-legacy-lineage-'));
    try {
      mkdirSync(path.join(stagedDir, 'scripts'));
      for (const migration of listMigrations(drizzleDir()).filter(item => item.seq <= 176)) {
        copyFileSync(migration.sqlPath, path.join(stagedDir, migration.fileName));
        if (migration.tsScriptPath) copyFileSync(migration.tsScriptPath, path.join(stagedDir, 'scripts', path.basename(migration.tsScriptPath)));
      }
      db.exec(`
        CREATE TABLE migration_meta (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE migration_history (
          seq INTEGER PRIMARY KEY NOT NULL,
          file_name TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        );
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY NOT NULL,
          permission_mode TEXT
        );
        CREATE TABLE schedule_runs (
          id TEXT PRIMARY KEY NOT NULL
        );
        CREATE TABLE right_sidebar_tabs (
          id TEXT PRIMARY KEY NOT NULL,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL
        );
        INSERT INTO sessions (id, permission_mode) VALUES ('legacy-plan', 'plan');
        INSERT INTO migration_history (seq, file_name, content_hash, applied_at) VALUES
          (47, '0047_add_session_summary.sql', '44c224320ca6f5059d5184deae8f5d074f97bfa6502f3d73a54894a962edaf15', 1047),
          (60, '0060_orange_penance.sql', 'd1dcd9ee1279ef86f5e0a136b8e1b786b11d462373f8ed464476ae3062312ffb', 1060),
          (62, '0062_third_pepper_potts.sql', '8a3ba2f92ebc495995f23a3727a65398fce1a877ffcb08d99df8705f21f49837', 1062),
          (63, '0063_secret_dreaming_celestial.sql', 'd07bdac33796fe1ba80230207f0bf5834d0bf9c9df0c68fe372cbbba42bc7ee8', 1063),
          (64, '0064_amusing_white_tiger.sql', 'ef297d4140b49cb3f6e87d58ea76e7f5a427fc6b3857a02210b9108650dcab23', 1064);
      `);

      db.exec(readFileSync(path.join(drizzleDir(), '0045_living_namor.sql'), 'utf-8'));

      const result = runMigrationReplay(db, {
        drizzleDir: stagedDir,
        currentVersion: 73,
      });

      expect(result.applied.map((migration) => migration.seq)).toEqual(
        listMigrations(drizzleDir()).filter((migration) => migration.seq > 73 && migration.seq <= 176).map((migration) => migration.seq),
      );
      expect(
        db
          .prepare(`SELECT permission_mode, plan_mode_enabled FROM sessions WHERE id = ?`)
          .get('legacy-plan'),
      ).toEqual({ permission_mode: 'ask', plan_mode_enabled: 1 });
      expect(columnNames(db, 'sessions')).toEqual(
        expect.arrayContaining(['active_turn_started_at', 'active_turn_pid']),
      );
      expect(columnNames(db, 'schedule_runs')).toEqual(
        expect.arrayContaining([
          'heartbeat_at',
          'pre_run_hook_result',
          'cost_usd',
          'estimated_value_usd',
          'cost_attribution',
        ]),
      );
      expect(tableExists(db, 'schedules')).toBe(false);
      expect(tableExists(db, 'project_aliases')).toBe(true);
      expect(tableExists(db, 'device_link_ownership')).toBe(true);
      expect(
        db
          .prepare(
            `SELECT seq, file_name
           FROM migration_history
           WHERE seq IN (47, 60, 62, 63, 64, 74, 75, 76, 77, 78)
           ORDER BY seq`,
          )
          .all(),
      ).toEqual([
        { seq: 47, file_name: '0047_lame_malice.sql' },
        { seq: 60, file_name: '0060_orange_penance.sql' },
        { seq: 62, file_name: '0062_flaky_mimic.sql' },
        { seq: 63, file_name: '0063_handy_tenebrous.sql' },
        { seq: 64, file_name: '0064_icy_bruce_banner.sql' },
        { seq: 74, file_name: '0074_bridge_legacy_migration_lineage.sql' },
        { seq: 75, file_name: '0075_complex_strong_guy.sql' },
        { seq: 76, file_name: '0076_melted_post.sql' },
        { seq: 77, file_name: '0077_nebulous_veda.sql' },
        { seq: 78, file_name: '0078_same_juggernaut.sql' },
      ]);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      cleanup();
    }
  });

  it('normalizes duplicate worker labels deterministically before enforcing uniqueness', () => {
    const { db, cleanup } = createTempDb();
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'xdmaker-drizzle-pre0078-'));
    try {
      for (const migration of listMigrations(drizzleDir())) {
        if (migration.seq >= 78) continue;
        copyFileSync(migration.sqlPath, path.join(stagedDir, migration.fileName));
        if (migration.tsScriptPath) {
          mkdirSync(path.join(stagedDir, 'scripts'), { recursive: true });
          copyFileSync(
            migration.tsScriptPath,
            path.join(stagedDir, 'scripts', path.basename(migration.tsScriptPath)),
          );
        }
      }
      runMigrationReplay(db, { drizzleDir: stagedDir });
      const now = Date.now();
      for (const id of ['lead', 'worker-1', 'worker-2', 'worker-3', 'worker-4']) {
        db.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, ?, ?)').run(id, now, now);
      }
      db.prepare(`INSERT INTO orca_teams
        (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run('team-1', 'lead', 'active', now, now);
      const insertWorker = db.prepare(`INSERT INTO orca_workers
        (id, team_id, session_id, status, label, role, focused, created_at, updated_at)
        VALUES (?, 'team-1', ?, 'idle', ?, 'tester', 0, ?, ?)`);
      insertWorker.run('worker-row-1', 'worker-1', 'Tester', 1, 1);
      insertWorker.run('worker-row-2', 'worker-2', 'tester', 2, 2);
      insertWorker.run('worker-row-3', 'worker-3', 'tester-2', 3, 3);

      runMigrationReplay(db, { drizzleDir: drizzleDir() });

      expect(db.prepare('SELECT label FROM orca_workers ORDER BY created_at').pluck().all()).toEqual([
        'tester',
        'tester-3',
        'tester-2',
      ]);
      expect(tableExists(db, 'orca_worker_creation_reservations')).toBe(true);
      expect(indexExists(db, 'uniq_orca_workers_team_label')).toBe(true);
      expect(() => insertWorker.run('worker-row-4', 'worker-4', 'TESTER', 4, 4)).toThrow();
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      cleanup();
    }
  });

  it('keeps migration committed when the history side-write fails', () => {
    const { db, cleanup: cleanupDb } = createTempDb();
    const { dir, cleanup: cleanupDrizzle } = createTempDrizzleDir();
    try {
      db.exec(`
        CREATE TABLE migration_meta (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE migration_history (
          seq INTEGER PRIMARY KEY NOT NULL
        );
      `);

      const historyFailures: Array<{ seq: number; fileName: string; error: unknown }> = [];
      const result = runMigrationReplay(db, {
        drizzleDir: dir,
        onMigrationHistoryWriteFailed: (failure) => {
          historyFailures.push(failure);
        },
      });
      const schemaVersion = db
        .prepare("SELECT value FROM migration_meta WHERE key='schema_version'")
        .pluck()
        .get();

      expect(result.applied.map((migration) => migration.seq)).toEqual([0]);
      expect(tableExists(db, 'migrated_marker')).toBe(true);
      expect(schemaVersion).toBe('0');
      expect(historyFailures).toHaveLength(1);
      expect(historyFailures[0]).toMatchObject({
        seq: 0,
        fileName: '0000_create_marker.sql',
      });
      expect(historyFailures[0]?.error).toBeInstanceOf(Error);
    } finally {
      cleanupDb();
      cleanupDrizzle();
    }
  });

  it.each([false, true])('upgrades archive timestamps and ACP pricing markers without changing existing rows (present=%s)', (alreadyPresent) => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL${alreadyPresent ? ', archived_at INTEGER' : ''});
        INSERT INTO sessions (id, status, updated_at${alreadyPresent ? ', archived_at' : ''})
        VALUES ('a', 'active', 1${alreadyPresent ? ', NULL' : ''}), ('b', 'archived', 2${alreadyPresent ? ', 500' : ''});
        CREATE TABLE schedules (id TEXT PRIMARY KEY${alreadyPresent ? ', schedule_revision INTEGER NOT NULL DEFAULT 0' : ''});
        INSERT INTO schedules VALUES ('scheduled'${alreadyPresent ? ', 5' : ''});
        CREATE TABLE session_goals (session_id TEXT PRIMARY KEY);
        CREATE TABLE daily_model_usage (input_tokens INTEGER, cost_amount REAL${alreadyPresent ? ', acp_missing_price INTEGER' : ''});
        INSERT INTO daily_model_usage VALUES (12, 0.75${alreadyPresent ? ', 1' : ''});
      `);
      const replay = runMigrationReplay(db, { drizzleDir: drizzleDir(), currentVersion: 164 });
      expect(replay.applied.map((migration) => migration.seq)).toEqual([165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187]);
      expect(columnNames(db, 'sessions')).toContain('title_source');
      expect(columnNames(db, 'session_goals')).toContain('network_first_failed_at');
      expect(columnNames(db, 'session_goals')).toContain('network_online_attempts');
      expect(columnNames(db, 'sessions')).toContain('im_channel');
      expect(db.prepare('SELECT schedule_revision FROM schedules').pluck().get()).toBe(alreadyPresent ? 5 : 0);
      expect(db.prepare('SELECT input_tokens, cost_amount, acp_missing_price FROM daily_model_usage').get()).toEqual({
        input_tokens: 12, cost_amount: 0.75, acp_missing_price: alreadyPresent ? 1 : null,
      });
      expect(columnNames(db, 'sessions')).toContain('archived_at');
      expect(db.prepare('SELECT id, status, updated_at, archived_at FROM sessions ORDER BY id').all()).toEqual([
        { id: 'a', status: 'active', updated_at: 1, archived_at: null },
        { id: 'b', status: 'archived', updated_at: 2, archived_at: alreadyPresent ? 500 : null },
      ]);
    } finally {
      cleanup();
    }
  });

  it('migrates populated token attribution and auxiliary receipt rows to harness=unknown and replays idempotently', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active');
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
      `);
      db.exec(readFileSync(path.join(drizzleDir(), '0154_daily_token_attribution.sql'), 'utf-8'));
      db.exec(readFileSync(path.join(drizzleDir(), '0155_account_usage_first_day.sql'), 'utf-8'));
      db.exec(`CREATE TABLE auxiliary_usage_receipts (
        receipt_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model TEXT NOT NULL, source TEXT NOT NULL,
        session_id TEXT, transport TEXT NOT NULL, day TEXT NOT NULL, recorded_at INTEGER NOT NULL,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_create_tokens INTEGER
      )`);
      db.prepare('INSERT INTO daily_token_attribution VALUES(?,?,?,?,?,?,?,?)').run(
        '2026-11-27', 'xd', 'cindy-ai', 'gpt-5.4', 100, 20, 30, 5,
      );
      db.prepare('INSERT INTO token_reporting_first_day VALUES(?,?,?,?,?,?,?,?)').run(
        'xd', 'cindy-ai', 'gpt-5.4', 'gen-1', 10, 2, 3, 1,
      );
      db.prepare('INSERT INTO auxiliary_usage_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
        'aux-1', 'xd', 'gpt-5.4', 'title', null, 'http', '2026-11-27', 1000, 50, 10, 0, 0,
      );
      db.exec("CREATE TABLE schedules (id TEXT PRIMARY KEY)");
      replaySparseFixture(db, 166);
      expect(db.prepare('SELECT * FROM daily_token_attribution').all()).toEqual([{
        day: '2026-11-27', provider: 'xd', billing_source: 'cindy-ai', model: 'gpt-5.4', harness: 'unknown',
        input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, cache_create_tokens: 5,
      }]);
      expect(db.prepare('SELECT * FROM token_reporting_first_day').all()).toEqual([{
        provider: 'xd', billing: 'cindy-ai', model: 'gpt-5.4', harness: 'unknown',
        generation: 'gen-1', input: 10, output: 2, cache_read: 3, cache_write: 1,
      }]);
      expect(db.prepare('SELECT receipt_id, harness FROM auxiliary_usage_receipts').all()).toEqual([
        { receipt_id: 'aux-1', harness: 'unknown' },
      ]);
      db.prepare('INSERT INTO daily_token_attribution VALUES(?,?,?,?,?,?,?,?,?)').run(
        '2026-11-27', 'xd', 'cindy-ai', 'gpt-5.4', 'codex', 40, 8, 12, 0,
      );
      expect(db.prepare('SELECT COUNT(*) FROM daily_token_attribution').pluck().get()).toBe(2);
      replaySparseFixture(db, readSchemaVersion(db));
      expect(db.prepare('SELECT COUNT(*) FROM daily_token_attribution').pluck().get()).toBe(2);
    } finally {
      cleanup();
    }
  });

  it('backfills sessions.im_channel in migration 0173 without misclassifying desktop takeovers or tombstones', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'desktop',
          status TEXT NOT NULL DEFAULT 'active'
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          agent_meta TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE schedules (id TEXT PRIMARY KEY);
        CREATE TABLE plugin_task_requests (
          id TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      const insertSession = db.prepare('INSERT INTO sessions (id, source, status) VALUES (?, ?, ?)');
      const insertMsg = db.prepare('INSERT INTO messages (id, session_id, role, agent_meta, created_at) VALUES (?, ?, ?, ?, ?)');
      const insertReceipt = db.prepare('INSERT INTO plugin_task_requests (id, operation, payload) VALUES (?, ?, ?)');

      insertSession.run('slack-active', 'desktop', 'active');
      insertMsg.run('m1', 'slack-active', 'user', JSON.stringify({ hookSource: { im: 'slack' } }), 10);

      insertSession.run('plugin-wechat', 'plugin', 'archived');
      insertReceipt.run('plugin-wechat', 'create', JSON.stringify({ imProject: 'chat' }));
      insertMsg.run('m2', 'plugin-wechat', 'user', JSON.stringify({ sourcePlugin: { relay: { platform: 'wechat' } } }), 10);

      insertSession.run('plugin-improject', 'plugin', 'active');
      insertReceipt.run('plugin-improject', 'create', JSON.stringify({ imProject: '/repo' }));

      insertSession.run('desktop-takeover', 'desktop', 'active');
      insertMsg.run('m3', 'desktop-takeover', 'user', null, 10);
      insertMsg.run('m4', 'desktop-takeover', 'user', JSON.stringify({ hookSource: { im: 'slack' } }), 20);

      insertSession.run('deleted-slack', 'desktop', 'deleted');
      insertMsg.run('m5', 'deleted-slack', 'user', JSON.stringify({ hookSource: { im: 'slack' } }), 10);

      const replay = runMigrationReplay(db, { drizzleDir: drizzleDir(), currentVersion: 171 });
      expect(replay.applied.map((migration) => migration.seq)).toEqual([172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187]);
      expect(columnNames(db, 'sessions')).toContain('im_channel');

      const readChannels = () =>
        Object.fromEntries(
          (db.prepare('SELECT id, im_channel FROM sessions ORDER BY id').all() as Array<{ id: string; im_channel: string | null }>)
            .map((r) => [r.id, r.im_channel]),
        );

      expect(readChannels()).toEqual({
        'deleted-slack': null,
        'desktop-takeover': null,
        'plugin-improject': 'im',
        'plugin-wechat': 'wechat',
        'slack-active': 'slack',
      });

      replaySparseFixture(db, readSchemaVersion(db));
      expect(readChannels()).toEqual({
        'deleted-slack': null,
        'desktop-takeover': null,
        'plugin-improject': 'im',
        'plugin-wechat': 'wechat',
        'slack-active': 'slack',
      });
    } finally {
      cleanup();
    }
  });

  it('backfills sessions.inbox_handled_at in migration 0175 so upgrading leaves Pending as it was', () => {
    for (const full of [true, false]) {
      const { db, cleanup } = createTempDb();
      try {
        db.exec(`
          CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
          CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL${full ? ', user_send_at INTEGER, last_activity_at INTEGER' : ''});
          CREATE TABLE schedules (id TEXT PRIMARY KEY);
        `);
        if (full) {
          db.exec(`INSERT INTO sessions VALUES
            ('followed', 'active', 10, 20), ('sent-only', 'active', 30, NULL), ('fresh', 'active', NULL, NULL),
            ('archived', 'archived', 10, 20), ('deleted', 'deleted', 10, 20)`);
        } else {
          db.exec("INSERT INTO sessions VALUES ('followed', 'active')");
        }
        const replay = runMigrationReplay(db, { drizzleDir: drizzleDir(), currentVersion: 174 });
        expect(replay.applied.map((migration) => migration.seq)).toEqual([175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187]);
        expect(Object.fromEntries((db.prepare('SELECT id, inbox_handled_at FROM sessions ORDER BY id').all() as
          Array<{ id: string; inbox_handled_at: number | null }>).map(row => [row.id, row.inbox_handled_at])))
          .toEqual(full
            ? { archived: null, deleted: null, followed: 20, fresh: null, 'sent-only': 30 }
            : { followed: null });
      } finally {
        cleanup();
      }
    }
  });
  it('adds resident lifecycle and leases together when upgrading from schema 176', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.pragma('foreign_keys = ON');
      db.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
        INSERT INTO migration_meta VALUES ('schema_version', '176');
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER);
        CREATE TABLE messages (session_id TEXT, client_id TEXT, content TEXT);
        CREATE TABLE schedules (id TEXT PRIMARY KEY, prompt TEXT);
        INSERT INTO schedules VALUES ('saved', 'retain this prompt');`);
      expect(runMigrationReplay(db, { drizzleDir: drizzleDir() }).applied.map(migration => migration.seq)).toEqual([177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187]);
      expect(db.prepare('SELECT * FROM schedules').get()).toEqual({
        id: 'saved', prompt: 'retain this prompt', lifecycle: 'oneshot', resident_config: null, resident_lease: null,
      });
      db.prepare('UPDATE schedules SET resident_lease = ? WHERE id = ?').run('{"generation":1}', 'saved');
      expect(db.prepare('SELECT resident_lease FROM schedules').get()).toEqual({ resident_lease: '{"generation":1}' });
      db.exec("DELETE FROM schedules WHERE id = 'saved'");
      expect(db.prepare('SELECT resident_lease FROM schedules').all()).toEqual([]);
      expect(runMigrationReplay(db, { drizzleDir: drizzleDir() }).applied).toEqual([]);
    } finally { cleanup(); }
  });

  it.each([false, true])('replays group delivery on a populated schedule database (already present: %s)', alreadyPresent => {
    const { db, cleanup } = createTempDb();
    try {
      db.exec(`CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE migration_history (seq INTEGER PRIMARY KEY, file_name TEXT NOT NULL, content_hash TEXT NOT NULL, applied_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER);
        CREATE TABLE schedules (id TEXT PRIMARY KEY, prompt TEXT${alreadyPresent ? ', group_delivery TEXT' : ''});
        INSERT INTO schedules (id, prompt) VALUES ('saved', 'retain this prompt');`);
      if (alreadyPresent) db.prepare('UPDATE schedules SET group_delivery = ?').run('{"sender":"assistant"}');
      const result = replaySparseFixture(db, 175);
      expect(result.applied.map(migration => migration.seq)).toContain(176);
      expect(db.prepare('SELECT prompt, group_delivery FROM schedules WHERE id = ?').get('saved')).toEqual({
        prompt: 'retain this prompt',
        group_delivery: alreadyPresent ? '{"sender":"assistant"}' : null,
      });
    } finally {
      cleanup();
    }
  });

  it('upgrades populated v184 orca_team_messages through upstream 0185 and 0186 with backfill, indexes, ghost_cards coexistence, cascade epoch bumps, legacy guards, and rollback safety', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.pragma('foreign_keys = ON');
      const pre185Migrations = listMigrations(drizzleDir()).filter(m => m.seq <= 184);
      const beforeReplay = runMigrationReplay(db, { drizzleDir: drizzleDir(), pending: pre185Migrations });
      expect(beforeReplay.finalVersion).toBe(184);
      expect(columnNames(db, 'orca_team_messages')).not.toContain('change_seq');
      db.exec(`
        INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
        VALUES
          ('lead-186', 'Lead', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-a', 'A', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-b', 'B', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-c', 'C', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-d', 'D', 'claude-code', '/tmp', 'active', 1, 1);
        INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at)
        VALUES ('team-186', 'lead-186', 'active', 1, 1);
        INSERT INTO orca_workers (id, team_id, session_id, status, label, created_at, updated_at)
        VALUES
          ('w-a', 'team-186', 'sess-a', 'idle', 'A', 1, 1),
          ('w-b', 'team-186', 'sess-b', 'idle', 'B', 1, 1),
          ('w-c', 'team-186', 'sess-c', 'idle', 'C', 1, 1),
          ('w-d', 'team-186', 'sess-d', 'idle', 'D', 1, 1);
        INSERT INTO orca_team_messages
          (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, created_at, updated_at)
        VALUES
          ('m-1', 'team-186', 'sess-a', 'sess-b', 'r1', 'peer', 1, 'request', 1, 'first', 'queue', 'accepted', 1, 100, 100),
          ('m-2', 'team-186', 'sess-a', 'sess-c', 'r2', 'peer', 1, 'request', 1, 'second', 'queue', 'accepted', 1, 101, 101);
      `);

      const replay = replaySparseFixture(db, 184, 186);
      expect(replay.applied.map(m => m.seq)).toEqual([185, 186]);
      expect(columnNames(db, 'orca_team_messages')).toContain('change_seq');
      expect(columnNames(db, 'orca_teams')).toContain('board_change_seq');
      expect(columnNames(db, 'orca_teams')).toContain('board_epoch');
      const indexNames = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
      ).map(r => r.name);
      expect(indexNames).toContain('ghost_cards_session_id_idx');
      expect(indexNames).toContain('idx_orca_team_messages_team_created_id');
      expect(indexNames).toContain('idx_orca_team_messages_team_change_seq');

      const triggerTables = db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_orca_team_messages_%' OR name LIKE 'trg_sessions_orca_%'")
        .all() as Array<{ name: string; tbl_name: string }>;
      expect(triggerTables.map(t => t.tbl_name)).toEqual([
        'orca_team_messages',
        'orca_team_messages',
        'orca_team_messages',
      ]);

      const linkTriggerTables = db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_orca_team_links_%'")
        .all() as Array<{ name: string; tbl_name: string }>;
      expect(linkTriggerTables).toEqual([
        { name: 'trg_orca_team_links_delete_epoch', tbl_name: 'orca_team_links' },
      ]);

      const backfilled = db
        .prepare('SELECT id, change_seq FROM orca_team_messages WHERE team_id = ? ORDER BY change_seq ASC')
        .all('team-186') as Array<{ id: string; change_seq: number }>;
      expect(backfilled.map(r => r.id)).toEqual(['m-1', 'm-2']);
      expect(backfilled[0]!.change_seq).toBeGreaterThan(0);
      expect(backfilled[1]!.change_seq).toBeGreaterThan(backfilled[0]!.change_seq);

      const teamBefore = db
        .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_change_seq: number; board_epoch: number };
      expect(teamBefore.board_change_seq).toBe(backfilled[1]!.change_seq);
      expect(teamBefore.board_epoch).toBe(1);

      db.prepare('DELETE FROM sessions WHERE id = ?').run('sess-d');
      const teamAfterUnrelatedDelete = db
        .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_change_seq: number; board_epoch: number };
      expect(teamAfterUnrelatedDelete.board_epoch).toBe(1);

      db.prepare('DELETE FROM sessions WHERE id = ?').run('sess-c');
      const teamAfterCascade = db
        .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_change_seq: number; board_epoch: number };
      expect(teamAfterCascade.board_change_seq).toBe(teamBefore.board_change_seq);
      expect(teamAfterCascade.board_epoch).toBe(2);

      db.exec(`
        INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
        VALUES ('sess-link-only', 'LinkOnly', 'claude-code', '/tmp', 'active', 1, 1);
        INSERT INTO orca_team_links (id, team_id, member_a_session_id, member_b_session_id, status, decision_source, link_epoch, created_at, updated_at)
        VALUES ('link-only-1', 'team-186', 'sess-a', 'sess-link-only', 'active', 'lead', 1, 101, 101);
      `);
      db.prepare('DELETE FROM sessions WHERE id = ?').run('sess-link-only');
      const teamAfterLinkOnlyCascade = db
        .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_change_seq: number; board_epoch: number };
      expect(teamAfterLinkOnlyCascade.board_change_seq).toBe(teamBefore.board_change_seq);
      expect(teamAfterLinkOnlyCascade.board_epoch).toBe(3);
      expect(db.prepare('SELECT COUNT(*) AS c FROM orca_team_links WHERE id = ?').get('link-only-1')).toEqual({ c: 0 });

      db.prepare(`
        INSERT INTO orca_team_messages
          (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, created_at, updated_at)
        VALUES ('m-legacy', 'team-186', 'sess-a', 'sess-b', 'r-legacy', 'peer', 1, 'request', 1, 'legacy-insert', 'queue', 'accepted', 1, 102, 102)
      `).run();
      const legacyRow = db
        .prepare('SELECT change_seq FROM orca_team_messages WHERE id = ?')
        .get('m-legacy') as { change_seq: number };
      const teamAfterLegacyInsert = db
        .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_change_seq: number; board_epoch: number };
      expect(legacyRow.change_seq).toBe(teamBefore.board_change_seq + 1);
      expect(teamAfterLegacyInsert.board_change_seq).toBe(legacyRow.change_seq);
      expect(teamAfterLegacyInsert.board_epoch).toBe(4);

      const epochBeforeNormalUpdate = teamAfterLegacyInsert.board_epoch;
      db.prepare('UPDATE orca_teams SET board_change_seq = board_change_seq + 1 WHERE id = ?').run('team-186');
      const nextSeq = (
        db.prepare('SELECT board_change_seq FROM orca_teams WHERE id = ?').get('team-186') as { board_change_seq: number }
      ).board_change_seq;
      db.prepare('UPDATE orca_team_messages SET body = ?, change_seq = ? WHERE id = ?').run('normal-update', nextSeq, 'm-legacy');
      const teamAfterNormalUpdate = db
        .prepare('SELECT board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_epoch: number };
      expect(teamAfterNormalUpdate.board_epoch).toBe(epochBeforeNormalUpdate);

      db.prepare('UPDATE orca_team_messages SET body = ? WHERE id = ?').run('legacy-update', 'm-legacy');
      const teamAfterLegacyUpdate = db
        .prepare('SELECT board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_epoch: number };
      expect(teamAfterLegacyUpdate.board_epoch).toBe(epochBeforeNormalUpdate + 1);

      expect(() => {
        db.transaction(() => {
          db.prepare('UPDATE orca_teams SET board_change_seq = board_change_seq + 1 WHERE id = ?').run('team-186');
          const rolledSeq = (
            db.prepare('SELECT board_change_seq FROM orca_teams WHERE id = ?').get('team-186') as { board_change_seq: number }
          ).board_change_seq;
          db.prepare('UPDATE orca_team_messages SET body = ?, change_seq = ? WHERE id = ?').run('rolled-back', rolledSeq, 'm-legacy');
          throw new Error('forced rollback');
        })();
      }).toThrow('forced rollback');
      const afterRollback = db
        .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
        .get('team-186') as { board_change_seq: number; board_epoch: number };
      expect(afterRollback.board_change_seq).toBe(nextSeq);
      expect(afterRollback.board_epoch).toBe(epochBeforeNormalUpdate + 1);
    } finally {
      cleanup();
    }
  });

  it('upgrades an empty-team upstream v185 database through 0186 cleanly and accepts subsequent team writes', () => {
    const { db, cleanup } = createTempDb();
    try {
      db.pragma('foreign_keys = ON');
      const pre186Migrations = listMigrations(drizzleDir()).filter(m => m.seq <= 185);
      const beforeReplay = runMigrationReplay(db, { drizzleDir: drizzleDir(), pending: pre186Migrations });
      expect(beforeReplay.finalVersion).toBe(185);
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ghost_cards_session_id_idx'").get(),
      ).toBeDefined();

      const replay = replaySparseFixture(db, 185, 186);
      expect(replay.applied.map(m => m.seq)).toEqual([186]);
      expect(columnNames(db, 'orca_team_messages')).toContain('change_seq');
      expect(columnNames(db, 'orca_teams')).toContain('board_change_seq');
      expect(columnNames(db, 'orca_teams')).toContain('board_epoch');
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ghost_cards_session_id_idx'").get(),
      ).toBeDefined();

      db.exec(`
        INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
        VALUES
          ('lead-empty-186', 'Lead', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-empty-a', 'A', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-empty-b', 'B', 'claude-code', '/tmp', 'active', 1, 1);
        INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at)
        VALUES ('team-empty-186', 'lead-empty-186', 'active', 1, 1);
      `);
      const teamRow = db
        .prepare('SELECT board_change_seq, board_epoch, peer_collab_disable_epoch FROM orca_teams WHERE id = ?')
        .get('team-empty-186') as { board_change_seq: number; board_epoch: number; peer_collab_disable_epoch: number };
      expect(teamRow.board_change_seq).toBe(0);
      expect(teamRow.board_epoch).toBe(1);
      expect(teamRow.peer_collab_disable_epoch).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('keeps 0186 companion idempotent after newest-row deletion without regressing board_change_seq and backfills zero-seq rows monotonically above max', async () => {
    const { db, cleanup } = createTempDb();
    try {
      db.pragma('foreign_keys = ON');
      const replay = runMigrationReplay(db, { drizzleDir: drizzleDir() });
      expect(replay.finalVersion).toBeGreaterThanOrEqual(186);
      expect(columnNames(db, 'orca_teams')).toContain('peer_collab_disable_epoch');

      db.exec(`
        INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
        VALUES
          ('lead-idem', 'Lead', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-ia', 'A', 'claude-code', '/tmp', 'active', 1, 1),
          ('sess-ib', 'B', 'claude-code', '/tmp', 'active', 1, 1);
        INSERT INTO orca_teams (id, lead_session_id, status, board_change_seq, board_epoch, peer_collab_disable_epoch, created_at, updated_at)
        VALUES ('team-idem', 'lead-idem', 'active', 12, 2, 4, 1, 1);
        INSERT INTO orca_team_messages
          (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
        VALUES
          ('m-i1', 'team-idem', 'sess-ia', 'sess-ib', 'ri1', 'peer', 1, 'request', 1, 'one', 'queue', 'accepted', 1, 10, 100, 100),
          ('m-i2', 'team-idem', 'sess-ia', 'sess-ib', 'ri2', 'peer', 1, 'request', 1, 'two', 'queue', 'accepted', 1, 12, 101, 101);
      `);
      db.prepare('DELETE FROM orca_team_messages WHERE id = ?').run('m-i2');

      const companion = await import('../../../../drizzle/scripts/0186_orca_peer_collab_board_sync') as {
        run?: (db: Database.Database) => void;
        default?: { run?: (db: Database.Database) => void };
      };
      const run0186 = companion.run ?? companion.default?.run;
      expect(typeof run0186).toBe('function');
      run0186!(db);

      const afterFirstRerun = db
        .prepare('SELECT board_change_seq, board_epoch, peer_collab_disable_epoch FROM orca_teams WHERE id = ?')
        .get('team-idem') as { board_change_seq: number; board_epoch: number; peer_collab_disable_epoch: number };
      expect(afterFirstRerun.board_change_seq).toBe(12);
      expect(afterFirstRerun.peer_collab_disable_epoch).toBe(4);

      db.exec('DROP TRIGGER IF EXISTS trg_orca_team_messages_legacy_insert');
      db.prepare(`
        INSERT INTO orca_team_messages
          (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
        VALUES ('m-zero', 'team-idem', 'sess-ia', 'sess-ib', 'ri3', 'peer', 1, 'request', 1, 'zero', 'queue', 'accepted', 1, 0, 102, 102)
      `).run();

      run0186!(db);

      const zeroRow = db
        .prepare('SELECT change_seq FROM orca_team_messages WHERE id = ?')
        .get('m-zero') as { change_seq: number };
      const afterSecondRerun = db
        .prepare('SELECT board_change_seq, peer_collab_disable_epoch FROM orca_teams WHERE id = ?')
        .get('team-idem') as { board_change_seq: number; peer_collab_disable_epoch: number };
      expect(zeroRow.change_seq).toBe(13);
      expect(afterSecondRerun.board_change_seq).toBe(13);
      expect(afterSecondRerun.peer_collab_disable_epoch).toBe(4);
    } finally {
      cleanup();
    }
  });

  it('verifies empty/v183/upstream-v185 upgrades to v186 with ghost_cards coexistence, monotonic cursor across clear+reopen, and refuses misidentifying isolated experimental v185', () => {
    const srcDrizzle = drizzleDir();
    const listIndexes = (database: Database.Database) =>
      (database.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      );
    const listTriggers = (database: Database.Database) =>
      (database.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      );

    {
      const { db, cleanup } = createTempDb();
      try {
        db.pragma('foreign_keys = ON');
        const replay = runMigrationReplay(db, { drizzleDir: srcDrizzle });
        expect(replay.finalVersion).toBe(187);
        expect(listIndexes(db)).toContain('ghost_cards_session_id_idx');
        expect(listIndexes(db)).toContain('idx_orca_team_messages_team_created_id');
        expect(listIndexes(db)).toContain('idx_orca_team_messages_team_change_seq');
        expect(listTriggers(db)).toEqual(
          expect.arrayContaining([
            'trg_orca_team_messages_delete_epoch',
            'trg_orca_team_messages_legacy_insert',
            'trg_orca_team_messages_legacy_update',
            'trg_orca_team_links_delete_epoch',
          ]),
        );

        db.exec(`
          INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
          VALUES ('l-fresh', 'Lead', 'claude-code', '/tmp', 'active', 1, 1),
                 ('w-fresh-a', 'A', 'claude-code', '/tmp', 'active', 1, 1),
                 ('w-fresh-b', 'B', 'claude-code', '/tmp', 'active', 1, 1);
          INSERT INTO ghost_cards (call_id, ghost_id, session_id, html, height, v, updated_at)
          VALUES ('gc-1', 'ghost-1', 'l-fresh', '<div/>', 100, 1, 10);
          INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at)
          VALUES ('t-fresh', 'l-fresh', 'active', 1, 1);
          INSERT INTO orca_team_messages
            (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
          VALUES
            ('mf-1', 't-fresh', 'w-fresh-a', 'w-fresh-b', 'rf-1', 'peer', 1, 'request', 1, 'one', 'queue', 'accepted', 1, 1, 10, 10),
            ('mf-2', 't-fresh', 'w-fresh-a', 'w-fresh-b', 'rf-2', 'peer', 1, 'request', 1, 'two', 'queue', 'accepted', 1, 2, 11, 11);
          UPDATE orca_teams SET board_change_seq = 2 WHERE id = 't-fresh';
        `);
        db.prepare('DELETE FROM orca_team_messages WHERE team_id = ?').run('t-fresh');
        const dbPath = db.name;
        db.close();

        const reopened = createBetterSqliteDatabase(dbPath);
        try {
          loadSqliteVec(reopened);
          const secondReplay = runMigrationReplay(reopened, { drizzleDir: srcDrizzle });
          expect(secondReplay.applied).toEqual([]);
          expect(secondReplay.finalVersion).toBe(187);
          const teamRow = reopened
            .prepare('SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = ?')
            .get('t-fresh') as { board_change_seq: number; board_epoch: number };
          expect(teamRow.board_change_seq).toBe(2);
          expect(teamRow.board_epoch).toBe(3);

          reopened.prepare(`
            INSERT INTO orca_team_messages
              (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, created_at, updated_at)
            VALUES ('mf-3', 't-fresh', 'w-fresh-a', 'w-fresh-b', 'rf-3', 'peer', 1, 'request', 1, 'three', 'queue', 'accepted', 1, 12, 12)
          `).run();
          const thirdSeq = (
            reopened.prepare('SELECT change_seq FROM orca_team_messages WHERE id = ?').get('mf-3') as { change_seq: number }
          ).change_seq;
          expect(thirdSeq).toBe(3);
          expect(
            reopened.prepare('SELECT call_id FROM ghost_cards WHERE session_id = ?').pluck().get('l-fresh'),
          ).toBe('gc-1');
        } finally {
          reopened.close();
        }
      } finally {
        cleanup();
      }
    }

    {
      const { db, cleanup } = createTempDb();
      try {
        db.pragma('foreign_keys = ON');
        const pre184 = listMigrations(srcDrizzle).filter((m) => m.seq <= 183);
        const before = runMigrationReplay(db, { drizzleDir: srcDrizzle, pending: pre184 });
        expect(before.finalVersion).toBe(183);
        db.exec(`
          INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
          VALUES ('s-183', 'Session 183', 'claude-code', '/tmp', 'active', 1, 1);
          INSERT INTO ghost_cards (call_id, ghost_id, session_id, html, height, v, updated_at)
          VALUES ('gc-183', 'ghost-1', 's-183', '<div/>', 100, 1, 10);
        `);

        const upgraded = runMigrationReplay(db, { drizzleDir: srcDrizzle, currentVersion: 183 });
        expect(upgraded.applied.map((m) => m.seq)).toEqual([184, 185, 186, 187]);
        expect(upgraded.finalVersion).toBe(187);
        expect(listIndexes(db)).toContain('ghost_cards_session_id_idx');
        expect(listIndexes(db)).toContain('idx_orca_team_messages_team_created_id');
        expect(listIndexes(db)).toContain('idx_orca_team_messages_team_change_seq');
        expect(db.prepare('SELECT call_id FROM ghost_cards WHERE session_id = ?').pluck().get('s-183')).toBe('gc-183');
      } finally {
        cleanup();
      }
    }

    {
      const expDrizzle = mkdtempSync(path.join(tmpdir(), 'xdmaker-exp-0185-drizzle-'));
      const expDbDir = mkdtempSync(path.join(tmpdir(), 'xdmaker-exp-0185-db-'));
      try {
        mkdirSync(path.join(expDrizzle, 'scripts'), { recursive: true });
        for (const m of listMigrations(srcDrizzle).filter((item) => item.seq <= 184)) {
          copyFileSync(m.sqlPath, path.join(expDrizzle, m.fileName));
          if (m.tsScriptPath) {
            copyFileSync(m.tsScriptPath, path.join(expDrizzle, 'scripts', path.basename(m.tsScriptPath)));
          }
        }
        copyFileSync(
          path.join(srcDrizzle, '0186_orca_peer_collab_board_sync.sql'),
          path.join(expDrizzle, '0185_orca_peer_collab_board_sync.sql'),
        );
        copyFileSync(
          path.join(srcDrizzle, 'scripts', '0186_orca_peer_collab_board_sync.ts'),
          path.join(expDrizzle, 'scripts', '0185_orca_peer_collab_board_sync.ts'),
        );

        const expDbPath = path.join(expDbDir, 'experimental.db');
        const backupV184Path = path.join(expDbDir, 'backup-v184.db');
        const db = createBetterSqliteDatabase(expDbPath);
        try {
          loadSqliteVec(db);
          db.pragma('foreign_keys = ON');
          const at184 = runMigrationReplay(db, {
            drizzleDir: expDrizzle,
            pending: listMigrations(expDrizzle).filter((m) => m.seq <= 184),
          });
          expect(at184.finalVersion).toBe(184);
          db.exec(`
            INSERT INTO sessions (id, title, agent_kind, working_dir, status, created_at, updated_at)
            VALUES ('l-exp', 'Lead', 'claude-code', '/tmp', 'active', 1, 1),
                   ('w-exp-a', 'A', 'claude-code', '/tmp', 'active', 1, 1),
                   ('w-exp-b', 'B', 'claude-code', '/tmp', 'active', 1, 1);
            INSERT INTO ghost_cards (call_id, ghost_id, session_id, html, height, v, updated_at)
            VALUES ('gc-exp', 'ghost-1', 'l-exp', '<div/>', 100, 1, 10);
            INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at)
            VALUES ('t-exp', 'l-exp', 'active', 1, 1);
            INSERT INTO orca_team_messages
              (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, created_at, updated_at)
            VALUES ('m-exp-1', 't-exp', 'w-exp-a', 'w-exp-b', 'r-exp-1', 'peer', 1, 'request', 1, 'pre-0185', 'queue', 'accepted', 1, 100, 100);
          `);
          db.pragma('wal_checkpoint(TRUNCATE)');
          copyFileSync(expDbPath, backupV184Path);

          prepareMigrationRuntimeManifest(expDbPath, expDrizzle, 184);
          const appliedExp = runMigrationReplay(db, { drizzleDir: expDrizzle, currentVersion: 184 });
          expect(appliedExp.finalVersion).toBe(185);
          expect(listIndexes(db)).not.toContain('ghost_cards_session_id_idx');

          expect(() => prepareMigrationRuntimeManifest(expDbPath, srcDrizzle, readSchemaVersion(db))).toThrow(
            'applied migration runtime identity changed at seq 185 (0185_orca_peer_collab_board_sync.sql)',
          );
          const compat = checkMigrationCompatibility(db, srcDrizzle);
          expect(compat.compatible).toBe(false);
          expect(compat.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'history-entry-mismatch',
                seq: 185,
                expectedFileName: '0185_ghost_cards_session_index.sql',
                actualFileName: '0185_orca_peer_collab_board_sync.sql',
              }),
            ]),
          );
        } finally {
          db.close();
        }

        const restoredDb = createBetterSqliteDatabase(backupV184Path);
        try {
          loadSqliteVec(restoredDb);
          restoredDb.pragma('foreign_keys = ON');
          prepareMigrationRuntimeManifest(backupV184Path, srcDrizzle, readSchemaVersion(restoredDb));
          const recovered = runMigrationReplay(restoredDb, { drizzleDir: srcDrizzle });
          expect(recovered.applied.map((m) => m.seq)).toEqual([185, 186, 187]);
          expect(recovered.finalVersion).toBe(187);
          expect(listIndexes(restoredDb)).toContain('ghost_cards_session_id_idx');
          expect(listIndexes(restoredDb)).toContain('idx_orca_team_messages_team_created_id');
          expect(listIndexes(restoredDb)).toContain('idx_orca_team_messages_team_change_seq');
          expect(restoredDb.prepare('SELECT call_id FROM ghost_cards WHERE session_id = ?').pluck().get('l-exp')).toBe('gc-exp');
          expect(restoredDb.prepare('SELECT change_seq FROM orca_team_messages WHERE id = ?').pluck().get('m-exp-1')).toBe(1);
          expect(checkMigrationCompatibility(restoredDb, srcDrizzle, backupV184Path).compatible).toBe(true);
        } finally {
          restoredDb.close();
        }
      } finally {
        rmSync(expDrizzle, { recursive: true, force: true });
        rmSync(expDbDir, { recursive: true, force: true });
      }
    }
  });

});
