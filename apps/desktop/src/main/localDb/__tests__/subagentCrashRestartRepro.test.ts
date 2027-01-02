import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isProfileLockFreeSync } from '../../hostAttachConsistencyCore.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSubagentReadService } from '../ipc/subagentReadService.js';
import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import * as schema from '../schema.js';
import { createSubagentStartupReconciler } from '../subagentStartup.js';
import { persistSubagentTaskUpdate } from '../subagentRuns.js';

describe('Claude and Codex subagent crash recovery', () => {
  let rawDb: Database.Database;
  let client: DbClient;

  beforeEach(() => {
    rawDb = new Database(':memory:');
    rawDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        cleared_at INTEGER,
        sdk_session_id TEXT,
        agent_kind TEXT,
        remote_host_id TEXT,
        agent_device_id TEXT
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_meta TEXT,
        agent_kind TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE TABLE subagent_runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        logical_agent_id TEXT NOT NULL,
        parent_tool_use_id TEXT,
        aliases TEXT NOT NULL DEFAULT '[]',
        provider_run_ids TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'running',
        title TEXT,
        description TEXT,
        summary TEXT,
        returned_result TEXT,
        returned_result_empty INTEGER,
        returned_result_truncated INTEGER,
        model TEXT,
        reasoning_effort TEXT,
        total_tokens INTEGER,
        tool_uses INTEGER,
        duration_ms INTEGER,
        cost_usd REAL,
        capabilities TEXT NOT NULL DEFAULT '{}',
        activity TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER,
        rewind_at INTEGER,
        deleted_at INTEGER
      );
      CREATE INDEX subagent_runs_logical_idx
        ON subagent_runs (session_id, provider, logical_agent_id);
      CREATE INDEX subagent_runs_session_idx
        ON subagent_runs (session_id, rewind_at, deleted_at, started_at);
      CREATE INDEX subagent_runs_parent_tool_use_idx
        ON subagent_runs (session_id, parent_tool_use_id);
      CREATE TABLE subagent_run_aliases (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        alias TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES subagent_runs(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, alias)
      );
      CREATE INDEX subagent_run_aliases_lookup_idx
        ON subagent_run_aliases (session_id, provider, alias, created_at);
    `);
    rawDb.exec(readFileSync(new URL('../../../../drizzle/0170_subagent_transcript_entries.sql', import.meta.url), 'utf8'));
    client = {
      query: async <T = unknown>(sql: string, params: unknown[] = []) =>
        rawDb.prepare(sql).all(...params) as T[],
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
        rawDb.prepare(sql).get(...params) as T | undefined,
      exec: async (sql, params = []) => rawDb.prepare(sql).run(...params),
      tx: async () => {
        throw new Error('tx is not used by this test');
      },
      drizzle: drizzle(rawDb, { schema }),
      vecAvailable: false,
      dispose: async () => {},
    };
    setCurrentDbClient(client, 'subagent-crash-restart-repro');
    rawDb.prepare('INSERT INTO sessions (id) VALUES (?)').run('session-1');
  });

  afterEach(() => {
    clearCurrentDbClient(client);
    rawDb.close();
  });

  function observed(data: Record<string, unknown>): Record<string, unknown> {
    const taskId = typeof data.taskId === 'string' ? data.taskId : 'subagent';
    return {
      ...data,
      subagentObservation: {
        kind: 'spawn',
        logicalSubagentId: taskId,
        parentToolUseId: taskId,
      },
    };
  }

  function insertParentToolUse(taskId: string): void {
    rawDb.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(`parent-${taskId}`, `parent-${taskId}`, 'session-1', 'tool_use', '{}', taskId, 900);
  }

  function readService() {
    return createSubagentReadService({
      getUserDataDir: () => '',
      activeOwnerScopeKey: () => 'owner',
    });
  }

  it.each(['claude-code', 'codex'] as const)(
    'does not keep a %s subagent running after the app restarts',
    async provider => {
      const taskId = `${provider}-crash-restart`;
      insertParentToolUse(taskId);
      const created = await persistSubagentTaskUpdate(
        'session-1',
        observed({ provider, taskId, status: 'running', title: 'long task' }),
        provider,
        1000,
      );
      expect(created).not.toBeNull();

      createSubagentStartupReconciler(2000)(rawDb, () => true);
      const service = readService();
      const listed = await service.list({ sessionId: 'session-1' });
      const run = listed.runs.find(candidate => candidate.id === created!.runId);
      expect(run).toBeDefined();
      expect(run?.status).toBe('stopped');
      expect(run?.endedAt).toBe(1000);

      const detail = await service.detail({
        sessionId: 'session-1',
        provider,
        runIdOrAlias: created!.runId,
      });
      expect(detail.run?.status).toBe('stopped');
    },
  );

  async function seed() {
    insertParentToolUse('child');
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'codex', taskId: 'child', status: 'running',
    }), 'codex', 1000);
  }

  function row() {
    return rawDb.prepare('SELECT status, ended_at FROM subagent_runs').get();
  }

  it.each([
    "UPDATE sessions SET remote_host_id = 'host'",
    "UPDATE sessions SET agent_device_id = 'device'",
    "UPDATE subagent_runs SET provider = 'pi'",
    'UPDATE subagent_runs SET updated_at = 2000',
    'UPDATE subagent_runs SET started_at = 2100',
    'UPDATE subagent_runs SET rewind_at = 1200',
  ])('preserves excluded runs: %s', async sql => {
    await seed();
    rawDb.exec(sql);
    createSubagentStartupReconciler(2000)(rawDb, () => true);
    expect(row()).toEqual({ status: 'running', ended_at: null });
  });

  it('does not stop a running Host child when the desktop starts', async () => {
    await seed();
    const profile = mkdtempSync(join(tmpdir(), 'subagent-startup-'));
    const service = new DatabaseSync(join(profile, 'cindy-host-service.lock.db'));
    try {
      service.exec('BEGIN EXCLUSIVE; CREATE TABLE ownership_lock (id INTEGER PRIMARY KEY)');
      createSubagentStartupReconciler(2000)(rawDb, () => isProfileLockFreeSync(profile));
      expect(row()).toEqual({ status: 'running', ended_at: null });
    } finally {
      service.close();
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it('does not prevent startup when the database rejects reconciliation', () => {
    rawDb.pragma('query_only = ON');
    expect(() => createSubagentStartupReconciler(2000)(rawDb, () => true)).not.toThrow();
  });

  it.each([false, null])('skips a shared or unverifiable runtime until next startup (%s)', async owned => {
    await seed();
    const reconcile = createSubagentStartupReconciler(2000);
    reconcile(rawDb, () => {
      if (owned === null) throw new Error('unreadable service lease');
      return owned;
    });
    reconcile(rawDb, () => true);
    expect(row()).toEqual({ status: 'running', ended_at: null });
  });

  it.each([true, false])('only resumes a Codex run stopped on restart (%s)', async recovered => {
    await seed();
    if (recovered) createSubagentStartupReconciler(2000)(rawDb, () => true);
    else rawDb.exec("UPDATE subagent_runs SET status = 'stopped', ended_at = 1000");
    if (recovered) {
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'codex', taskId: 'child', status: 'running',
      }), 'codex', 1000);
    }
    expect(row()).toEqual({ status: 'stopped', ended_at: 1000 });
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'codex', taskId: 'child', status: 'running',
    }), 'codex', 3000);
    expect(row()).toEqual(recovered
      ? { status: 'running', ended_at: null }
      : { status: 'stopped', ended_at: 1000 });
  });

  function codexEvent(status: 'running' | 'completed' | 'failed' | 'stopped', observedAt: number, summary?: string) {
    return persistSubagentTaskUpdate('session-1', {
      provider: 'codex', taskId: 'child', status, ...(summary ? { summary } : {}),
      subagentObservation: { kind: status === 'running' ? 'progress' : 'terminal', logicalSubagentId: 'child' },
    }, 'codex', observedAt);
  }

  function fullRow() {
    return rawDb.prepare('SELECT status, summary, updated_at, ended_at, capabilities FROM subagent_runs').get();
  }

  async function seedStoppedOnRestart() {
    await seed();
    await codexEvent('running', 1800, 'halfway');
    createSubagentStartupReconciler(2000)(rawDb, () => true);
  }

  function codexSpawnResult(status: 'completed' | 'failed', observedAt: number) {
    return persistSubagentTaskUpdate('session-1', {
      provider: 'codex', taskId: 'child', parentToolUseId: 'child', status,
      subagentObservation: {
        kind: 'spawn', logicalSubagentId: 'child', parentToolUseId: 'child', providerRunIds: ['child-thread'],
      },
    }, 'codex', observedAt);
  }

  it.each(['completed', 'failed'] as const)('resumes after a %s spawn result just before first progress', async status => {
    await seedStoppedOnRestart();

    await codexSpawnResult(status, 3000);
    expect(row()).toEqual({ status: 'stopped', ended_at: 1800 });
    const before = fullRow();
    await expect(codexEvent('running', 2999)).resolves.toBeNull();
    expect(fullRow()).toEqual(before);
    await codexEvent('running', 3000);
    expect(row()).toEqual({ status: 'running', ended_at: null });

    await codexEvent('completed', 3100, 'child finished');
    expect(fullRow()).toMatchObject({ status: 'completed', summary: 'child finished', ended_at: 3100 });
  });

  it.each(['completed', 'failed', 'stopped'] as const)('records a child terminal %s without intermediate progress', async status => {
    await seedStoppedOnRestart();
    await codexSpawnResult('completed', 3000);

    await codexEvent(status, 3000, 'child result');
    expect(fullRow()).toMatchObject({ status, summary: 'child result', ended_at: 3000 });
    if (status !== 'completed') {
      await codexEvent('running', 3100);
      expect(row()).toEqual({ status, ended_at: 3000 });
    }
  });

  it('leaves a manually stopped child stopped after the same Codex sequence', async () => {
    await seed();
    await codexEvent('stopped', 1800);
    await codexSpawnResult('completed', 3000);
    await codexEvent('running', 3000);
    await codexEvent('completed', 3100);
    expect(row()).toEqual({ status: 'stopped', ended_at: 1800 });
  });

  it.each([1500, 1800])('ignores a failure from %s arriving after the restart stop', async stale => {
    await seedStoppedOnRestart();
    const before = fullRow();

    await expect(codexEvent('failed', stale, 'old failure')).resolves.toBeNull();

    expect(fullRow()).toEqual(before);
    await codexEvent('running', 3000);
    expect(row()).toEqual({ status: 'running', ended_at: null });
  });

  it('ignores an old failure arriving after the run already resumed', async () => {
    await seedStoppedOnRestart();
    await codexEvent('running', 3000);
    const before = fullRow();

    await expect(codexEvent('failed', 1500, 'old failure')).resolves.toBeNull();

    expect(fullRow()).toEqual(before);
  });

  it('ignores an old completion summary for an existing run', async () => {
    await seedStoppedOnRestart();
    const before = fullRow();

    await expect(persistSubagentTaskUpdate('session-1', {
      provider: 'codex', taskId: 'child', status: 'completed', summary: 'old result',
    }, 'codex', 1500)).resolves.toBeNull();

    expect(fullRow()).toEqual(before);
  });

  it('records a completion that arrives after the system clock moved back', async () => {
    await seed();
    await codexEvent('running', 1800, 'halfway');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1200);
    try {
      await persistSubagentTaskUpdate('session-1', {
        provider: 'codex', taskId: 'child', status: 'completed', summary: 'done',
        subagentObservation: { kind: 'terminal', logicalSubagentId: 'child' },
      }, 'codex', 1200);
    } finally {
      clock.mockRestore();
    }

    expect(fullRow()).toMatchObject({
      status: 'completed', summary: 'done', updated_at: 1800, ended_at: 1800,
    });
  });

  it('rechecks the run when it changed between the read and the write', async () => {
    await seed();
    const insert = client.drizzle.insert.bind(client.drizzle);
    const spy = vi.spyOn(client.drizzle, 'insert').mockImplementationOnce((table => {
      rawDb.exec("UPDATE subagent_runs SET status = 'stopped', updated_at = 4000, ended_at = 4000");
      return insert(table);
    }) as typeof client.drizzle.insert);

    await expect(codexEvent('running', 3000)).resolves.toBeNull();

    expect(spy).toHaveBeenCalled();
    expect(row()).toEqual({ status: 'stopped', ended_at: 4000 });
  });

  it('reconciles valid and malformed capabilities rows without aborting the batch', async () => {
    for (const item of [
      { id: 'claude-good', provider: 'claude-code' as const, caps: '{"viewActivity":true}' },
      { id: 'codex-good', provider: 'codex' as const, caps: '{"viewActivity":true}' },
      { id: 'codex-bad', provider: 'codex' as const, caps: '{not-json' },
      { id: 'codex-arr', provider: 'codex' as const, caps: '[]' },
    ]) {
      insertParentToolUse(item.id);
      const created = await persistSubagentTaskUpdate(
        'session-1',
        observed({ provider: item.provider, taskId: item.id, status: 'running' }),
        item.provider,
        1000,
      );
      expect(created).not.toBeNull();
      rawDb.prepare('UPDATE subagent_runs SET capabilities = ? WHERE id = ?').run(item.caps, created!.runId);
    }

    createSubagentStartupReconciler(2000)(rawDb, () => true);

    const rows = rawDb.prepare(
      'SELECT logical_agent_id, status, ended_at, capabilities FROM subagent_runs ORDER BY logical_agent_id',
    ).all() as Array<{ logical_agent_id: string; status: string; ended_at: number | null; capabilities: string }>;

    expect(rows.map(r => [r.logical_agent_id, r.status, r.ended_at])).toEqual([
      ['claude-good', 'stopped', 1000],
      ['codex-arr', 'stopped', 1000],
      ['codex-bad', 'stopped', 1000],
      ['codex-good', 'stopped', 1000],
    ]);
    expect(JSON.parse(rows[0]!.capabilities)).toEqual({ viewActivity: true });
    expect(JSON.parse(rows[1]!.capabilities)).toEqual({ stoppedOnRestart: true });
    expect(JSON.parse(rows[2]!.capabilities)).toEqual({ stoppedOnRestart: true });
    expect(JSON.parse(rows[3]!.capabilities)).toEqual({ viewActivity: true, stoppedOnRestart: true });

    await persistSubagentTaskUpdate(
      'session-1',
      observed({ provider: 'codex', taskId: 'codex-bad', status: 'running' }),
      'codex',
      3000,
    );
    const resumed = rawDb.prepare(
      'SELECT status, ended_at FROM subagent_runs WHERE logical_agent_id = ?',
    ).get('codex-bad');
    expect(resumed).toEqual({ status: 'running', ended_at: null });
  });
});
