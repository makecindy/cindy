import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { createQuietRunArchive } from '../../scheduler-host/quietRunArchiveCore';
import {
  listMessagesForAgentHandoff,
  readAutoReviewHistoryPage,
  readLatestVisibleLeadGuest,
  readReplayHistoryPage,
} from '../agentHandoffHistory';
import {
  findPendingAgentHandoffEntry,
  findPendingForkOrigin,
  hasPendingMessageRewind,
  markLatestAgentHandoffConsumedWithPorts,
} from '../agentHandoffPendingQueries';
import { readAutoReviewProjectionTransaction } from '../autoReviewProjection';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import type { DbClient } from '../client/DbClient';
import { decideMigrationBackupRequirement } from '../migrationBackupPolicy';
import { listMigrations, runMigrationReplay } from '../migrationRunner';
import * as schema from '../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const PARTIAL_AUTHORITY_INDEX_SEQ = 183;

interface CapturedQuery {
  sql: string;
  params: unknown[];
}

interface InstrumentedHarness {
  sqlite: Database.Database;
  client: DbClient;
  captured: CapturedQuery[];
  explain: (entry: CapturedQuery) => string[];
  cleanup: () => void;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function desktopRoot(): string {
  return path.resolve(__dirname, '../../../..');
}

function createTempDb(): { db: Database.Database; drizzleDir: string; cleanup: () => void } {
  const db = createBetterSqliteDatabase(':memory:');
  loadSqliteVec(db);
  const cleanup = () => {
    db.close();
  };
  cleanups.push(cleanup);
  return {
    db,
    drizzleDir: path.join(desktopRoot(), 'drizzle'),
    cleanup,
  };
}

function flattenPrepareArgs(args: unknown[]): unknown[] {
  if (args.length === 1 && Array.isArray(args[0])) return args[0];
  return args;
}

function createInstrumentedHarness(options: { withAuthorityIndex?: boolean } = {}): InstrumentedHarness {
  const { withAuthorityIndex = true } = options;
  const sqlite = createBetterSqliteDatabase(':memory:');
  sqlite.exec(`
    CREATE TABLE migration_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE migration_history (
      seq INTEGER PRIMARY KEY,
      file_name TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'Task',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'desktop',
      parent_session_id TEXT,
      cleared_at INTEGER,
      pinned_at INTEGER,
      hidden_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      working_dir TEXT,
      worktree_path TEXT,
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_role TEXT,
      orca_remote_lead TEXT,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER,
      last_activity_at INTEGER,
      user_send_at INTEGER,
      im_channel TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY,
      target_session_id TEXT,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE session_goals (
      session_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE shared_task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shared_task_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      terminal INTEGER NOT NULL
    );
    CREATE TABLE im_bindings (
      channel TEXT NOT NULL,
      bot_context_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      scope_key TEXT NOT NULL DEFAULT '',
      target_session_id TEXT NOT NULL
    );
    CREATE TABLE orca_teams (
      id TEXT PRIMARY KEY,
      lead_session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      completed_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE orca_workers (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      execution_device_id TEXT,
      remote_session_id TEXT,
      created_at INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE agent_input_queue_snapshots (
      session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages (session_id, client_id);
    CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
    CREATE INDEX idx_messages_created_at ON messages (created_at, id);
    CREATE INDEX idx_messages_rewind_at ON messages (rewind_at)
      WHERE "messages"."rewind_at" IS NOT NULL;
    CREATE INDEX idx_messages_active_error_tail ON messages (session_id, created_at)
      WHERE "messages"."role" = 'error' AND "messages"."rewind_at" IS NULL;
    CREATE INDEX idx_messages_session_boundary ON messages (session_id, created_at)
      WHERE "messages"."role" IN ('context_rebuild', 'agent_switch');
    CREATE INDEX idx_messages_session_visible ON messages (session_id, created_at)
      WHERE "messages"."role" IN ('user', 'assistant') AND "messages"."rewind_at" IS NULL;
  `);
  if (withAuthorityIndex) {
    sqlite.exec(`
      CREATE INDEX idx_messages_session_authority ON messages (session_id, created_at)
        WHERE "messages"."role" IN ('user', 'ask_user', 'plan_review') AND "messages"."rewind_at" IS NULL;
    `);
  }

  const captured: CapturedQuery[] = [];
  const rawPrepare = sqlite.prepare.bind(sqlite);

  const instrumentedPrepare = ((sqlText: string) => {
    const stmt = rawPrepare(sqlText);
    if (!/\bmessages\b/i.test(sqlText) || /^\s*(?:INSERT|UPDATE|DELETE|CREATE|PRAGMA|EXPLAIN)\b/i.test(sqlText)) {
      return stmt;
    }
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = (...args: unknown[]) => {
      captured.push({ sql: sqlText, params: flattenPrepareArgs(args) });
      return origAll(...args);
    };
    stmt.get = (...args: unknown[]) => {
      captured.push({ sql: sqlText, params: flattenPrepareArgs(args) });
      return origGet(...args);
    };
    return stmt;
  }) as Database.Database['prepare'];

  sqlite.prepare = instrumentedPrepare;

  const client = {
    drizzle: drizzle(sqlite, { schema }),
    queryOne: async <T>(sqlText: string, params: unknown[] = []): Promise<T | undefined> => {
      const stmt = sqlite.prepare(sqlText);
      return stmt.get(...params) as T | undefined;
    },
  } as unknown as DbClient;

  setCurrentDbClient(client, 'test-authority-index');

  const explain = (entry: CapturedQuery): string[] => {
    const rows = rawPrepare(`EXPLAIN QUERY PLAN ${entry.sql}`).all(...entry.params) as Array<{ detail: string }>;
    return rows.map((row) => row.detail);
  };

  const cleanup = () => {
    clearCurrentDbClient(client);
    sqlite.close();
  };
  cleanups.push(cleanup);

  return { sqlite, client, captured, explain, cleanup };
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('0183 partial authority message index migration', () => {
  it('classifies 0183 as additive-only, skips backup, and creates idx_messages_session_authority idempotently', () => {
    const { db, drizzleDir } = createTempDb();
    const allMigrations = listMigrations(drizzleDir);
    const before = allMigrations.filter((m) => m.seq < PARTIAL_AUTHORITY_INDEX_SEQ);
    const targetAndAfter = allMigrations.filter((m) => m.seq >= PARTIAL_AUTHORITY_INDEX_SEQ);
    const target = targetAndAfter.find((m) => m.seq === PARTIAL_AUTHORITY_INDEX_SEQ);
    expect(target).toBeDefined();

    expect(
      decideMigrationBackupRequirement({
        currentVersion: PARTIAL_AUTHORITY_INDEX_SEQ - 1,
        pending: [target!],
        betaPinRequired: false,
      }),
    ).toMatchObject({ requiresBackup: false, reason: 'additive-only' });

    runMigrationReplay(db, { drizzleDir, pending: before });
    db.prepare(
      `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
       VALUES ('s-mig', 'Long Task', 'active', 'desktop', 'cc', 1, 100000)`,
    ).run();

    const insertMsg = db.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
       VALUES (?, ?, 's-mig', ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (let i = 1; i <= 5_000; i += 1) {
        let role = i % 2 === 0 ? 'tool_result' : 'tool_use';
        let rewindAt: number | null = null;
        if (i % 500 === 0) role = 'user';
        else if (i % 25 === 0) role = 'assistant';
        else if (i === 1_001) role = 'ask_user';
        else if (i === 2_001) role = 'plan_review';
        if (i === 2_500) rewindAt = i * 10 + 1;
        insertMsg.run(`m-${i}`, `c-${i}`, role, '"payload"', i * 10, rewindAt);
      }
    })();

    const backupSpy = vi.spyOn(db, 'backup');
    runMigrationReplay(db, {
      drizzleDir,
      currentVersion: PARTIAL_AUTHORITY_INDEX_SEQ - 1,
      pending: targetAndAfter,
    });
    expect(backupSpy).not.toHaveBeenCalled();

    const authorityIdx = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_session_authority'")
      .get() as { sql: string } | undefined;
    expect(authorityIdx?.sql).toMatch(/WHERE[\s\S]*user[\s\S]*ask_user[\s\S]*plan_review[\s\S]*rewind_at[\s\S]*IS NULL/i);

    runMigrationReplay(db, {
      drizzleDir,
      currentVersion: PARTIAL_AUTHORITY_INDEX_SEQ,
      pending: [],
    });
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(5_000);
  });
});

describe('partial index query plans for handoff, auto-review, projection, and quiet-archive reads', () => {
  it.each(['pre-0183-stat1', 'analyzed'] as const)(
    'hits partial indexes for all agentHandoffHistory authority and truncated replay queries (%s)',
    async (statsMode) => {
      const { sqlite, client, captured, explain } = createInstrumentedHarness({
        withAuthorityIndex: statsMode === 'analyzed',
      });
      sqlite.prepare("INSERT INTO sessions (id, title, source, created_at) VALUES ('s-long', 'Long', 'desktop', 1)").run();
      sqlite.prepare("INSERT INTO sessions (id, title, source, created_at) VALUES ('s-lead', 'Lead', 'desktop', 1)").run();

      const insertMsg = sqlite.prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      );

      sqlite.transaction(() => {
        insertMsg.run(
          'u-early',
          'u-early',
          's-long',
          'user',
          'Initial owner scope.',
          JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Initial owner scope.' }),
          100,
        );
        insertMsg.run(
          'sw-early',
          'sw-early',
          's-long',
          'agent_switch',
          JSON.stringify({ refusedTurnClientId: 'u-early' }),
          null,
          150,
        );
        insertMsg.run(
          'ask-early',
          'ask-early',
          's-long',
          'ask_user',
          JSON.stringify({ requestId: 'req-1', status: 'answered' }),
          JSON.stringify({ autoReviewUserText: { text: 'Confirmed yes', acceptedAt: 40_000 } }),
          200,
        );
        insertMsg.run(
          'plan-early',
          'plan-early',
          's-long',
          'plan_review',
          JSON.stringify({ status: 'approved' }),
          JSON.stringify({ autoReviewUserText: { text: 'Approved plan', acceptedAt: 40_500 } }),
          250,
        );
        insertMsg.run(
          'err-early',
          'err-early',
          's-long',
          'error',
          JSON.stringify('transient network hiccup'),
          null,
          300,
        );
        insertMsg.run(
          'ans-delivery',
          `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1`,
          's-long',
          'user',
          'Yes proceed',
          JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Yes proceed' }),
          350,
        );
        insertMsg.run(
          'sw-mid',
          'sw-mid',
          's-long',
          'agent_switch',
          JSON.stringify({ refusedTurnClientId: 'u-early' }),
          null,
          400,
        );
        insertMsg.run(
          'u-tie-1',
          'u-tie-1',
          's-long',
          'user',
          'Tie older',
          JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Tie older' }),
          500,
        );
        insertMsg.run(
          'u-tie-2',
          'u-tie-2',
          's-long',
          'user',
          'Tie newer',
          JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Tie newer' }),
          500,
        );
        insertMsg.run(
          'u-delegated-interrupted',
          'u-delegated-interrupted',
          's-long',
          'user',
          'Continue after restart',
          JSON.stringify({
            delivery: 'turn',
            autoReviewUserText: { kind: 'delegated-continuation', interrupted: true },
          }),
          600,
        );

        for (let i = 1; i <= 4_500; i += 1) {
          const role = i % 15 === 0 ? 'assistant' : i % 2 === 0 ? 'tool_result' : 'tool_use';
          insertMsg.run(`tail-${i}`, `tail-${i}`, 's-long', role, '{"ok":true}', null, 1_000 + i * 10);
        }

        insertMsg.run(
          'lead-guest',
          'lead-guest',
          's-lead',
          'user',
          'Guest message',
          JSON.stringify({ sharedTaskAuthor: { memberId: 'guest-1' } }),
          100,
        );
        for (let i = 1; i <= 1_000; i += 1) {
          insertMsg.run(`lead-tool-${i}`, `lead-tool-${i}`, 's-lead', 'tool_result', '{}', null, 200 + i);
        }
      })();

      sqlite.exec('ANALYZE');
      if (statsMode === 'pre-0183-stat1') {
        sqlite.exec("UPDATE sqlite_stat1 SET stat = '6611857 167 1' WHERE tbl = 'messages' AND idx = 'idx_messages_session_created'");
        sqlite.exec("UPDATE sqlite_stat1 SET stat = '434335 33 1' WHERE tbl = 'messages' AND idx = 'idx_messages_session_visible'");
        sqlite.exec('ANALYZE sqlite_schema');
        const drizzleDir = path.join(desktopRoot(), 'drizzle');
        const target = listMigrations(drizzleDir).find((m) => m.seq === PARTIAL_AUTHORITY_INDEX_SEQ)!;
        runMigrationReplay(sqlite, {
          drizzleDir,
          currentVersion: PARTIAL_AUTHORITY_INDEX_SEQ - 1,
          pending: [target],
        });
        const authorityStatRows = sqlite
          .prepare("SELECT COUNT(*) AS n FROM sqlite_stat1 WHERE tbl = 'messages' AND idx = 'idx_messages_session_authority'")
          .get() as { n: number };
        expect(authorityStatRows.n).toBe(0);
      }

      captured.length = 0;
      const authPage = await readAutoReviewHistoryPage('s-long');
      expect(authPage.complete).toBe(true);
      expect(authPage.activeTurnInterrupted).toBe(true);
      expect(authPage.latestTurnStart?.clientId).toBe('u-tie-2');
      expect(authPage.messages.map((m) => m.clientId)).toEqual([
        'u-early',
        `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1`,
        'u-tie-1',
        'u-tie-2',
        'ask-early',
        'plan-early',
      ]);

      const authQueries = captured.splice(0);
      expect(authQueries.length).toBeGreaterThanOrEqual(3);
      for (const entry of authQueries) {
        const plan = explain(entry).join('\n');
        expect(plan).toContain('idx_messages_session_authority');
        expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);
      }

      const guest = await readLatestVisibleLeadGuest(client.drizzle, 's-lead');
      expect(guest?.clientId).toBe('lead-guest');
      const guestQueries = captured.splice(0);
      expect(guestQueries).toHaveLength(1);
      expect(explain(guestQueries[0]!).join('\n')).toContain('idx_messages_session_authority');
      expect(explain(guestQueries[0]!).join('\n')).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);

      const latestUser = await listMessagesForAgentHandoff('s-long', 1, undefined, 'user', undefined, client);
      expect(latestUser.map((m) => m.clientId)).toEqual(['u-delegated-interrupted']);
      const userQueries = captured.splice(0);
      expect(userQueries).toHaveLength(1);
      expect(explain(userQueries[0]!).join('\n')).toContain('idx_messages_session_authority');
      expect(explain(userQueries[0]!).join('\n')).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);

      const replayPage = await readReplayHistoryPage('s-long');
      expect(replayPage.complete).toBe(false);
      expect(replayPage.messages.some((m) => m.clientId === 'ask-early')).toBe(true);
      expect(replayPage.messages.some((m) => m.clientId === 'plan-early')).toBe(true);
      expect(replayPage.messages.some((m) => m.clientId === 'sw-mid')).toBe(true);
      expect(replayPage.messages.some((m) => m.clientId === 'u-tie-2')).toBe(true);

      const replayQueries = captured.splice(0);
      const followUpQueries = replayQueries.slice(1);
      expect(followUpQueries.length).toBeGreaterThanOrEqual(5);

      const plans = followUpQueries.map((entry) => ({
        sql: entry.sql,
        plan: explain(entry).join('\n'),
      }));
      for (const { plan } of plans) {
        expect(plan).not.toMatch(/\bSCAN messages\b/);
        const isPreAnalyzedExactTimestampTieSeek =
          statsMode === 'pre-0183-stat1' &&
          /idx_messages_session_created \(session_id=\? AND created_at=\? AND rowid<\?\)/.test(plan);
        if (!isPreAnalyzedExactTimestampTieSeek) {
          expect(plan).not.toContain('idx_messages_session_created');
          expect(plan).toMatch(
            /idx_messages_session_authority|idx_messages_session_boundary|idx_messages_active_error_tail|uniq_messages_session_client/,
          );
        }
      }
      const unionEarlierPlan = plans.find(({ sql }) => sql.includes('union all'))?.plan;
      expect(unionEarlierPlan).toBeDefined();
      expect(unionEarlierPlan).toContain('MERGE (UNION ALL)');
      expect(unionEarlierPlan).toContain('idx_messages_session_authority');
      expect(unionEarlierPlan).toContain('idx_messages_active_error_tail');
      expect(unionEarlierPlan).not.toContain('TEMP B-TREE');
      expect(plans.some(({ plan }) => plan.includes('idx_messages_session_authority'))).toBe(true);
      expect(plans.some(({ plan }) => plan.includes('idx_messages_session_boundary'))).toBe(true);
      expect(plans.some(({ plan }) => plan.includes('idx_messages_active_error_tail'))).toBe(true);
    },
  );

  it('hits partial indexes for all agentHandoffPendingQueries lookups', async () => {
    const { sqlite, captured, explain } = createInstrumentedHarness();
    sqlite.prepare("INSERT INTO sessions (id, title, source, created_at) VALUES ('s-parent', 'Parent', 'desktop', 1)").run();
    sqlite.prepare(
      "INSERT INTO sessions (id, title, source, parent_session_id, total_token_usage, created_at) VALUES ('s-fork', 'Fork', 'desktop', 's-parent', 50, 100)",
    ).run();

    const insertMsg = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    );
    sqlite.transaction(() => {
      insertMsg.run(
        'b-switch',
        'b-switch',
        's-parent',
        'agent_switch',
        JSON.stringify({ handoff: 'Carry forward context' }),
        200,
      );
      for (let i = 1; i <= 2_000; i += 1) {
        insertMsg.run(`p-tool-${i}`, `p-tool-${i}`, 's-parent', 'tool_result', '{}', 200 + i);
        insertMsg.run(`f-tool-${i}`, `f-tool-${i}`, 's-fork', 'tool_result', '{}', 200 + i);
      }
    })();
    sqlite.exec('ANALYZE');

    captured.length = 0;
    expect(await hasPendingMessageRewind('s-parent', null)).toBe(false);
    expect(await findPendingAgentHandoffEntry('s-parent')).toEqual({ text: 'Carry forward context' });
    expect(await findPendingForkOrigin('s-fork')).toBe('s-parent');

    const updatedBoundaries: Array<{ sessionId: string; clientId: string }> = [];
    await markLatestAgentHandoffConsumedWithPorts(
      {
        captureOwnerBroadcastScope: () => null,
        updateAgentSwitchBoundaryContent: async (sessionId, clientId) => {
          updatedBoundaries.push({ sessionId, clientId });
        },
      },
      's-parent',
    );
    expect(updatedBoundaries).toEqual([{ sessionId: 's-parent', clientId: 'b-switch' }]);

    const queries = captured.splice(0);
    expect(queries).toHaveLength(6);
    const plans = queries.map((entry) => explain(entry).join('\n'));
    for (const plan of plans) {
      expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);
      expect(plan).toMatch(/idx_messages_session_boundary|idx_messages_session_authority|idx_messages_session_visible/);
    }
    expect(plans.some((plan) => plan.includes('idx_messages_session_boundary'))).toBe(true);
    expect(plans.some((plan) => plan.includes('idx_messages_session_authority'))).toBe(true);
    expect(plans.some((plan) => plan.includes('idx_messages_session_visible'))).toBe(true);
  });

  it('hits idx_messages_session_authority for autoReviewProjection rebuild and quietRunArchiveCore owner checks', async () => {
    const { sqlite, captured, explain } = createInstrumentedHarness();
    const migrationSql = fs.readFileSync(
      path.join(desktopRoot(), 'drizzle', '0122_auto_review_projections.sql'),
      'utf8',
    );
    const companionSrc = fs.readFileSync(
      path.join(desktopRoot(), 'drizzle', 'scripts', '0122_auto_review_projections.ts'),
      'utf8',
    );
    sqlite.exec(migrationSql);
    const companionModule = { exports: {} as { run?: (db: Database.Database) => void } };
    new Function('module', companionSrc)(companionModule);
    companionModule.exports.run!(sqlite);

    const insertSess = sqlite.prepare("INSERT INTO sessions (id, title, status, source, created_at) VALUES (?, 'T', 'active', 'desktop', 1)");
    const insertMsg = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    sqlite.transaction(() => {
      insertSess.run('proj-lead');
      insertSess.run('proj-worker');
      for (let i = 1; i <= 500; i += 1) insertSess.run(`other-sess-${i}`);
      insertMsg.run(
        'pl-user',
        'pl-user',
        'proj-lead',
        'user',
        JSON.stringify({ text: 'Run checks only' }),
        JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Run checks only' }),
        100,
      );
      for (let i = 1; i <= 2_000; i += 1) {
        insertMsg.run(`pw-tool-${i}`, `pw-tool-${i}`, 'proj-worker', 'tool_result', '{}', null, 200 + i);
      }
    })();
    sqlite.exec('ANALYZE');

    const projection = readAutoReviewProjectionTransaction(sqlite, {
      sessionId: 'proj-worker',
      leadId: 'proj-lead',
    });
    expect(projection.reviewIntent).toBe('Run checks only');

    const triggerRow = sqlite
      .prepare("SELECT sql FROM temp.sqlite_master WHERE type = 'trigger' AND name = 'auto_review_project'")
      .get() as { sql: string } | undefined;
    expect(triggerRow?.sql).toBeDefined();
    const rebuildMatch = triggerRow!.sql.match(/FROM\s*\((SELECT m\.\*[\s\S]*?m\.rowid)\)/);
    expect(rebuildMatch?.[1]).toBeDefined();
    const projectionRebuildSql = rebuildMatch![1]!
      .replaceAll('NEW.session_id', '?')
      .replaceAll('NEW.lead_id', '?');
    const projectionPlan = explain({
      sql: projectionRebuildSql,
      params: ['proj-worker', 'proj-lead', 'proj-lead'],
    }).join('\n');
    expect(projectionPlan).toContain('idx_messages_session_authority');
    expect(projectionPlan).not.toMatch(/idx_messages_session_created|\bSCAN m\b/);

    captured.length = 0;
    const archived: string[] = [];
    const quietArchive = createQuietRunArchive({
      getLiveSession: () => null,
      lastUserActionAt: () => 0,
      isBusy: () => false,
      hasPendingInput: () => false,
      hasInflightScheduledRun: () => false,
      writeArchive: async (sessionId) => {
        archived.push(sessionId);
      },
    });

    await quietArchive.archiveIfUntouched('proj-worker', 500, 1000);
    await quietArchive.archiveIfUntouched('proj-worker', 500, 1000, undefined, {
      afterCollaboration: true,
      isCurrent: () => true,
      finish: () => {},
    });
    expect(archived).toEqual(['proj-worker', 'proj-worker']);

    const ownerMessageQueries = captured.filter((entry) => entry.sql.includes("role IN ('user', 'ask_user', 'plan_review')"));
    expect(ownerMessageQueries).toHaveLength(2);
    for (const entry of ownerMessageQueries) {
      const plan = explain(entry).join('\n');
      expect(plan).toContain('idx_messages_session_authority');
      expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);
    }
  });

  it('hits partial indexes on truncated replay with over 200 earlier decisions (decisionFloor / missingDecision) and before cursors', async () => {
    const { sqlite, captured, explain } = createInstrumentedHarness();
    sqlite.prepare("INSERT INTO sessions (id, title, source, created_at) VALUES ('s-floor', 'Floor', 'desktop', 1)").run();
    const insertMsg = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
       VALUES (?, ?, 's-floor', ?, ?, ?, ?, NULL)`,
    );
    sqlite.transaction(() => {
      insertMsg.run(
        'u-receipt',
        'u-receipt',
        'user',
        'Owner instruction',
        JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Owner instruction' }),
        10,
      );
      for (let i = 1; i <= 210; i += 1) {
        const isError = i % 3 === 0;
        insertMsg.run(
          `dec-${i}`,
          `dec-${i}`,
          isError ? 'error' : 'ask_user',
          isError ? JSON.stringify('err') : JSON.stringify({ requestId: `r-${i}`, status: 'answered' }),
          isError ? null : JSON.stringify({ autoReviewUserText: { text: `ans ${i}`, acceptedAt: 20 + i } }),
          20 + i,
        );
      }
      for (let i = 1; i <= 2_100; i += 1) {
        insertMsg.run(`t-${i}`, `t-${i}`, 'tool_result', '{}', null, 1_000 + i * 10);
      }
    })();
    sqlite.exec('ANALYZE');

    captured.length = 0;
    const replay = await readReplayHistoryPage('s-floor');
    expect(replay.complete).toBe(false);
    expect(replay.messages.some((m) => m.clientId === 'dec-210')).toBe(true);
    expect(replay.messages.some((m) => m.clientId === 'u-receipt')).toBe(false);

    const followUps = captured.splice(0).slice(1);
    expect(followUps.length).toBeGreaterThanOrEqual(4);
    for (const entry of followUps) {
      const plan = explain(entry).join('\n');
      expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);
      expect(plan).toMatch(
        /idx_messages_session_authority|idx_messages_session_boundary|idx_messages_active_error_tail|uniq_messages_session_client/,
      );
    }

    const tailCursor = { createdAt: 1_000 + 2_050 * 10, rowid: 2_261 };
    const beforeReplay = await readReplayHistoryPage('s-floor', tailCursor);
    expect(beforeReplay.complete).toBe(false);
    const beforeFollowUps = captured.splice(0).slice(1);
    for (const entry of beforeFollowUps) {
      const plan = explain(entry).join('\n');
      expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b/);
    }
  });

  it('uses an indexed rowid seek across tied-timestamp batches in searchReceipts', async () => {
    const { sqlite, captured, explain } = createInstrumentedHarness();
    sqlite.prepare("INSERT INTO sessions (id, title, source, created_at) VALUES ('s-tied', 'Tied', 'desktop', 1)").run();
    const insertMsg = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
       VALUES (?, ?, 's-tied', ?, ?, ?, ?, NULL)`,
    );
    sqlite.transaction(() => {
      insertMsg.run(
        'u-target',
        'u-target',
        'user',
        'Keep original scope',
        JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Keep original scope' }),
        500,
      );
      for (let i = 1; i <= 80; i += 1) {
        insertMsg.run(
          `u-noise-${i}`,
          `u-noise-${i}`,
          'user',
          `noise-${i}`,
          JSON.stringify({ delivery: 'turn', contextRebuild: { reason: 'compaction' } }),
          500,
        );
      }
      for (let i = 1; i <= 2_100; i += 1) {
        insertMsg.run(`t-${i}`, `t-${i}`, 'tool_result', '{}', null, 500 + i);
      }
    })();
    sqlite.exec('ANALYZE');

    captured.length = 0;
    const replay = await readReplayHistoryPage('s-tied');
    expect(replay.complete).toBe(false);
    expect(replay.messages.some((m) => m.clientId === 'u-target')).toBe(true);

    const followUps = captured.splice(0).slice(1);
    const tiedSeekPlans = followUps
      .map((entry) => explain(entry).join('\n'))
      .filter((plan) => /idx_messages_session_authority \(session_id=\? AND created_at=\? AND rowid<\?\)/.test(plan));
    expect(tiedSeekPlans.length).toBeGreaterThanOrEqual(2);
    for (const entry of followUps) {
      const plan = explain(entry).join('\n');
      expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b|TEMP B-TREE/);
    }
  });

  it('buffers authority receipt candidates across error batches without re-scanning', async () => {
    const { sqlite, captured, explain } = createInstrumentedHarness();
    sqlite.prepare("INSERT INTO sessions (id, title, source, created_at) VALUES ('s-err-many', 'ManyErr', 'desktop', 1)").run();
    const insertMsg = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
       VALUES (?, ?, 's-err-many', ?, ?, ?, ?, NULL)`,
    );
    sqlite.transaction(() => {
      insertMsg.run(
        'u-old',
        'u-old',
        'user',
        'Keep original scope',
        JSON.stringify({ delivery: 'turn', autoReviewUserText: 'Keep original scope' }),
        10,
      );
      for (let i = 1; i <= 200; i += 1) {
        insertMsg.run(`early-tool-${i}`, `early-tool-${i}`, 'tool_result', '{}', null, 15);
      }
      for (let i = 1; i <= 260; i += 1) {
        const at = i <= 130 ? 20 : 30;
        insertMsg.run(`err-${i}`, `err-${i}`, 'error', 'network timeout', null, at);
        for (let j = 1; j <= 4; j += 1) {
          insertMsg.run(`noise-${i}-${j}`, `noise-${i}-${j}`, 'tool_result', '{}', null, at);
        }
      }
      for (let i = 1; i <= 2_050; i += 1) {
        insertMsg.run(`tool-${i}`, `tool-${i}`, 'tool_result', '{}', null, 40 + i);
      }
    })();
    sqlite.exec('ANALYZE');

    captured.length = 0;
    const replay = await readReplayHistoryPage('s-err-many');
    expect(replay.complete).toBe(false);
    expect(replay.messages.some((m) => m.clientId === 'u-old')).toBe(true);

    const followUps = captured.splice(0).slice(1);
    const authorityReceiptQueries = followUps.filter((entry) => entry.sql.includes('and json_valid("messages"."agent_meta")'));
    expect(authorityReceiptQueries).toHaveLength(2);
    const errorBatchQueries = followUps.filter(
      (entry) => entry.sql.includes(`"messages"."role" = 'error'`) && !entry.sql.includes('union all'),
    );
    expect(errorBatchQueries.length).toBeGreaterThanOrEqual(8);
    for (const entry of followUps) {
      const plan = explain(entry).join('\n');
      expect(plan).not.toMatch(/idx_messages_session_created|\bSCAN messages\b|TEMP B-TREE/);
    }
  });
});
