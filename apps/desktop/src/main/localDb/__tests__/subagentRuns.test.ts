import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createSubagentReadService } from '../ipc/subagentReadService.js';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import { messageCreateToRow, safeStringify } from '../mapper.js';
import * as schema from '../schema.js';
import {
  getSubagentRunDetail,
  listVisibleSubagentObservationIdentities,
  listSubagentRuns,
  persistSubagentTaskUpdate,
} from '../subagentRuns.js';

describe('durable Subagent runs', () => {
  let rawDb: Database.Database;
  let client: DbClient;
  let walDirectory: string | undefined;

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
        remote_host_id TEXT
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
    const db = drizzle(rawDb, { schema });
    client = {
      query: async <T = unknown>(sql: string, params: unknown[] = []) =>
        rawDb.prepare(sql).all(...params) as T[],
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
        rawDb.prepare(sql).get(...params) as T | undefined,
      exec: async (sql, params = []) => rawDb.prepare(sql).run(...params),
      tx: async () => {
        throw new Error('tx is not used by this test');
      },
      drizzle: db,
      vecAvailable: false,
      dispose: async () => {},
    };
    setCurrentDbClient(client, 'subagent-test');
    rawDb.prepare('INSERT INTO sessions (id) VALUES (?)').run('session-1');
  });

  afterEach(() => {
    clearCurrentDbClient(client);
    rawDb.close();
    if (walDirectory) rmSync(walDirectory, { recursive: true, force: true });
    walDirectory = undefined;
  });

  it('persists every progress update without rewriting unchanged run identity indexes', async () => {
    walDirectory = mkdtempSync(join(tmpdir(), 'subagent-progress-wal-'));
    const dbPath = join(walDirectory, 'progress.db');
    await rawDb.backup(dbPath);
    rawDb.close();
    rawDb = new Database(dbPath);
    client.drizzle = drizzle(rawDb, { schema });
    rawDb.pragma('journal_mode = WAL');
    rawDb.pragma('wal_autocheckpoint = 0');
    insertMessage('parent', 'tool_use', '{}', 'spawn', 1);
    const base = {
      provider: 'claude-code', taskId: 'child', parentToolUseId: 'spawn', status: 'running',
      lastToolName: 'Bash', usage: { toolUses: 100, totalTokens: 10000, durationMs: 10000 },
    };
    const created = await persistSubagentTaskUpdate('session-1', observed(base), undefined, 1000);
    await persistSubagentTaskUpdate('session-1', observed(base, { kind: 'progress' }), undefined, 1001);
    rawDb.pragma('wal_checkpoint(TRUNCATE)');

    for (let step = 1; step <= 30; step += 1) {
      const usage = { toolUses: 100 + step, totalTokens: 10000 + step, durationMs: 10000 + step };
      expect(await persistSubagentTaskUpdate(
        'session-1', observed({ ...base, usage }, { kind: 'progress' }), undefined, 1001 + step,
      )).toEqual({ runId: created!.runId, created: false, firstForSession: false });
      expect(await getSubagentRunDetail('session-1', 'claude-code', 'child')).toMatchObject({
        status: 'running', startedAt: 1000, updatedAt: 1001 + step, usage,
      });
    }

    const wal = readFileSync(`${dbPath}-wal`);
    const pageSize = rawDb.pragma('page_size', { simple: true }) as number;
    const indexPages = new Set(rawDb.prepare(
      "SELECT pageno FROM dbstat WHERE name IN ('subagent_runs_session_idx', 'subagent_runs_parent_tool_use_idx')",
    ).all().map(row => (row as { pageno: number }).pageno));
    const writtenPages: number[] = [];
    for (let offset = 32; offset < wal.length; offset += pageSize + 24) {
      writtenPages.push(wal.readUInt32BE(offset));
    }
    expect(writtenPages.filter(page => indexPages.has(page))).toEqual([]);
    expect(writtenPages).toHaveLength(30);
  });

  it('persists a newly discovered parent identity without changing the original start time', async () => {
    const base = { provider: 'claude-code', taskId: 'child', status: 'running' };
    const created = await persistSubagentTaskUpdate('session-1', observed(base), undefined, 1000);
    insertMessage('parent', 'tool_use', '{}', 'spawn', 1001);
    await persistSubagentTaskUpdate('session-1', observed({
      ...base, parentToolUseId: 'spawn', lastToolName: 'Bash',
    }, { kind: 'progress' }), undefined, 2000);
    expect(await getSubagentRunDetail('session-1', 'claude-code', 'spawn')).toMatchObject({
      id: created!.runId, parentToolUseId: 'spawn', startedAt: 1000, updatedAt: 2000,
    });
    expect(rawDb.prepare('SELECT parent_tool_use_id, started_at FROM subagent_runs WHERE id = ?')
      .get(created!.runId)).toEqual({ parent_tool_use_id: 'spawn', started_at: 1000 });
  });

  it.each(['acp', 'codex'] as const)('reopens, tails and deletes %s child conversations', async provider => {
    const service = () => createSubagentReadService({ getUserDataDir: () => '', activeOwnerScopeKey: () => 'owner' });
    const input = { sessionId: 'session-1', provider, runIdOrAlias: 'spawn' };
    insertMessage('parent', 'tool_use', '{}', 'spawn', 1);
    const base = { provider, taskId: 'spawn', parentToolUseId: 'spawn', status: 'running' };
    const entry = { id: 'message', role: 'subagent', childId: 'child', content: 'hello', occurredAt: 1 };
    await persistSubagentTaskUpdate('session-1', observed({ ...base, subagentTranscript: [entry] }, { providerRunIds: ['child'] }));
    const page = await service().transcript(input);
    expect(page.entries.map(item => item.content)).toEqual(['hello']);
    const changes = [{ ...entry, content: 'hello again' }, { ...entry, childId: 'sibling', content: 'private' }];
    await persistSubagentTaskUpdate('session-1', observed({ ...base, subagentTranscript: changes }, { kind: 'progress' }));
    const tail = await service().transcript({ ...input, cursor: page.tailCursor });
    expect(tail.entries).toEqual([{ ...page.entries[0], content: 'hello again' }]);
    await persistSubagentTaskUpdate('session-1', observed({ ...base, subagentTranscript: changes }, { kind: 'progress' }));
    expect((await service().transcript({ ...input, cursor: tail.tailCursor })).entries).toEqual([]);
    expect((await service().transcript(input)).entries).toEqual(tail.entries);
    rawDb.exec("UPDATE messages SET rewind_at=100 WHERE id='parent'");
    expect((await service().transcript(input)).supported).toBe(false);
    rawDb.exec("DELETE FROM sessions WHERE id='session-1'");
    expect(rawDb.prepare('SELECT count(*) AS count FROM subagent_transcript_entries').get()).toEqual({ count: 0 });
  });

  it.each(['acp', 'codex'] as const)('ignores replayed %s observations after deleting the turn', async provider => {
    const update = observed({
      provider, taskId: 'spawn', parentToolUseId: 'spawn', status: 'running',
      subagentTranscript: [{ id: 'output', childId: 'child', role: 'tool', content: 'result' }],
    }, { providerRunIds: ['child'] });
    await persistSubagentTaskUpdate('session-1', update);
    rawDb.exec('UPDATE subagent_runs SET deleted_at = 100; DELETE FROM subagent_transcript_entries');
    expect(await persistSubagentTaskUpdate('session-1', update)).toBeNull();
    expect(rawDb.prepare('SELECT count(*) AS n FROM subagent_transcript_entries').get()).toEqual({ n: 0 });
    const newLaunch = observed({ provider, taskId: 'next', parentToolUseId: 'next', status: 'running' },
      { providerRunIds: ['child'] });
    expect(await persistSubagentTaskUpdate('session-1', newLaunch)).toMatchObject({ created: true });
  });

  it('persists viewFullTranscript (including remote sessions) and hydrates returnedResult from summary for ACP runs', async () => {
    insertMessage('parent-acp', 'tool_use', '{}', 'acp-spawn-1', 1);
    const transcriptEntry = { id: 'msg-1', role: 'subagent', childId: 'acp-child-1', content: 'Found root cause', occurredAt: 10 };
    await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'acp',
          taskId: 'acp-spawn-1',
          parentToolUseId: 'acp-spawn-1',
          status: 'running',
          title: 'Codebase Researcher',
          model: 'Gemini Neon (High)',
          subagentTranscript: [transcriptEntry],
        },
        { kind: 'spawn', providerRunIds: ['acp-child-1'] },
      ),
    );
    await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'acp',
          taskId: 'acp-spawn-1',
          parentToolUseId: 'acp-spawn-1',
          status: 'completed',
          title: 'Codebase Researcher',
          model: 'Gemini Neon (High)',
          summary: 'Found root cause in acp/subagents.ts',
          usage: { totalTokens: 4200, toolUses: 4, durationMs: 3100 },
        },
        { kind: 'terminal' },
      ),
    );

    const localDetail = await getSubagentRunDetail('session-1', 'acp', 'acp-spawn-1');
    expect(localDetail).toMatchObject({
      provider: 'acp',
      status: 'completed',
      model: 'Gemini Neon (High)',
      returnedResult: 'Found root cause in acp/subagents.ts',
      capabilities: expect.objectContaining({ viewFullTranscript: true }),
    });

    rawDb.exec("UPDATE sessions SET remote_host_id='peer-1' WHERE id='session-1'");
    const remoteDetail = await getSubagentRunDetail('session-1', 'acp', 'acp-spawn-1');
    expect(remoteDetail?.capabilities.viewFullTranscript).toBe(true);
    expect(remoteDetail?.returnedResult).toBe('Found root cause in acp/subagents.ts');

    const child = { provider: 'acp', taskId: 'acp-spawn-1', parentToolUseId: 'acp-spawn-1' };
    await persistSubagentTaskUpdate('session-1', observed({ ...child, status: 'running' }, { providerRunIds: ['acp-child-1'] }));
    await persistSubagentTaskUpdate('session-1', observed({ ...child, status: 'completed' }, { kind: 'terminal' }));
    const reopened = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(reopened?.status).toBe('completed');
    expect(reopened?.summary).toBeUndefined();
    expect(reopened?.returnedResult).toBeUndefined();
    const service = createSubagentReadService({ getUserDataDir: () => '', activeOwnerScopeKey: () => 'owner' });
    const history = await service.transcript({ sessionId: 'session-1', provider: 'acp', runIdOrAlias: child.taskId });
    expect(history.entries.map(entry => entry.content)).toEqual([transcriptEntry.content]);
  });
  it('clears the persisted ACP result on resume while retaining the transcript', async () => {
    insertMessage('parent-acp-resume', 'tool_use', '{}', 'acp-resume', 1);
    const base = { provider: 'acp', taskId: 'acp-resume', parentToolUseId: 'acp-resume' };
    await persistSubagentTaskUpdate('session-1', observed({ ...base, status: 'running',
      subagentTranscript: [{ id: 'old', role: 'subagent', childId: 'child', content: 'old answer', occurredAt: 10 }],
    }, { kind: 'spawn', providerRunIds: ['child'] }));
    await persistSubagentTaskUpdate('session-1', observed({ ...base, status: 'completed', summary: 'old answer' }, { kind: 'terminal' }));
    await persistSubagentTaskUpdate('session-1', observed({ ...base, status: 'running', summary: '' }, { kind: 'spawn', providerRunIds: ['child'] }));
    await persistSubagentTaskUpdate('session-1', observed({ ...base, status: 'completed', summary: '' }, { kind: 'terminal' }));
    const detail = await getSubagentRunDetail('session-1', 'acp', 'acp-resume');
    expect(detail?.summary).toBeUndefined();
    expect(detail?.returnedResult).toBeUndefined();
    const service = createSubagentReadService({ getUserDataDir: () => '', activeOwnerScopeKey: () => 'owner' });
    const transcript = await service.transcript({ sessionId: 'session-1', provider: 'acp', runIdOrAlias: 'acp-resume' });
    expect(transcript.entries.map(entry => entry.content)).toContain('old answer');
  });

  it('clears the ACP effort in run details when a model change explicitly removes it', async () => {
    insertMessage('parent-acp-effort', 'tool_use', '{}', 'acp-effort', 1);
    const child = { provider: 'acp', taskId: 'acp-effort', parentToolUseId: 'acp-effort', status: 'running' };
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, model: 'model-a', reasoningEffort: 'high',
    }, { providerRunIds: ['child'] }));
    await persistSubagentTaskUpdate('session-1', observed(child, { kind: 'progress' }));
    const configured = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(configured).toMatchObject({ model: 'model-a', reasoningEffort: 'high' });

    await persistSubagentTaskUpdate('session-1', observed({
      ...child, model: 'model-b', reasoningEffort: '',
    }, { kind: 'progress' }));
    const updated = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(updated).toMatchObject({ model: 'model-b' });
    expect(updated).not.toHaveProperty('reasoningEffort');
  });

  it('accumulates ACP durationMs and toolUses across restarted instances without double-counting or leaking internal state', async () => {
    insertMessage('parent-acp-epoch', 'tool_use', '{}', 'acp-epoch', 1);
    const baseChild = {
      provider: 'acp',
      taskId: 'acp-epoch',
      parentToolUseId: 'acp-epoch',
      reportedActivity: 'idle',
    };
    const first = await persistSubagentTaskUpdate('session-1', observed({
      ...baseChild, status: 'running', acpMetricEpoch: 'epoch-1', model: 'gpt-5', reasoningEffort: 'high',
      usage: { durationMs: 0, toolUses: 0 },
    }, { providerRunIds: ['child-epoch'] }), 'acp', 1000);
    await persistSubagentTaskUpdate('session-1', observed({
      ...baseChild, status: 'completed', acpMetricEpoch: 'epoch-1',
      usage: { durationMs: 100, toolUses: 1 },
      subagentTranscript: [{ id: 'msg-e1', childId: 'child-epoch', role: 'subagent', content: 'r1', occurredAt: 1050 }],
    }, { kind: 'terminal' }), 'acp', 1100);

    const spawnedAgain = await persistSubagentTaskUpdate('session-1', observed({
      ...baseChild, status: 'running', acpMetricEpoch: 'epoch-2',
      usage: { durationMs: 0, toolUses: 0 },
    }, { providerRunIds: ['child-epoch'] }), 'acp', 2000);
    expect(spawnedAgain?.runId).toBe(first?.runId);
    expect(spawnedAgain?.created).toBe(false);
    const duringR2 = await getSubagentRunDetail('session-1', 'acp', baseChild.taskId);
    expect(duringR2?.usage).toEqual({ durationMs: 100, toolUses: 1 });
    expect(duringR2?.capabilities.viewFullTranscript).toBe(true);

    const r2Idle = observed({
      ...baseChild, status: 'completed', acpMetricEpoch: 'epoch-2',
      usage: { durationMs: 50, toolUses: 1 },
    }, { kind: 'terminal' });
    await persistSubagentTaskUpdate('session-1', r2Idle, 'acp', 2050);
    await persistSubagentTaskUpdate('session-1', r2Idle, 'acp', 2051);
    await persistSubagentTaskUpdate('session-1', observed({
      ...baseChild, status: 'completed', acpMetricEpoch: 'epoch-1',
      usage: { durationMs: 100, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 2060);

    const afterR2 = await getSubagentRunDetail('session-1', 'acp', baseChild.taskId);
    expect(afterR2).toMatchObject({ model: 'gpt-5', reasoningEffort: 'high', usage: { durationMs: 150, toolUses: 2 } });
    expect(afterR2?.usage).not.toHaveProperty('totalTokens');
    expect(afterR2?.capabilities).not.toHaveProperty('_acpMetrics');
    expect(afterR2?.capabilities.viewFullTranscript).toBe(true);
    expect(afterR2?.capabilities.reportedActivity).toBe('idle');

    await persistSubagentTaskUpdate('session-1', observed({
      ...baseChild, status: 'completed', acpMetricEpoch: 'epoch-3',
      usage: { durationMs: 30, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 3030);
    const afterR3 = await getSubagentRunDetail('session-1', 'acp', baseChild.taskId);
    expect(afterR3?.usage).toEqual({ durationMs: 180, toolUses: 3 });

    insertMessage('parent-acp-legacy', 'tool_use', '{}', 'acp-legacy', 2);
    const legacy = { provider: 'acp', taskId: 'acp-legacy', parentToolUseId: 'acp-legacy' };
    await persistSubagentTaskUpdate('session-1', observed({
      ...legacy, status: 'completed', model: 'gpt-5', usage: { durationMs: 250, toolUses: 3 },
    }, { providerRunIds: ['child-legacy'] }), 'acp', 4000);
    await persistSubagentTaskUpdate('session-1', observed({
      ...legacy, status: 'completed', acpMetricEpoch: 'legacy-next', usage: { durationMs: 40, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 4040);
    const afterLegacy = await getSubagentRunDetail('session-1', 'acp', legacy.taskId);
    expect(afterLegacy?.usage).toEqual({ durationMs: 290, toolUses: 4 });
  });

  it('ignores malformed ACP metric epoch state, clamps overflow, and leaves non-ACP providers untouched', async () => {
    insertMessage('parent-acp-malformed', 'tool_use', '{}', 'acp-malformed', 3);
    const child = { provider: 'acp', taskId: 'acp-malformed', parentToolUseId: 'acp-malformed' };
    const created = await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'epoch-ok', model: 'gpt-5',
      usage: { durationMs: 120, toolUses: 2 },
    }, { providerRunIds: ['child-malformed'] }), 'acp', 1000);
    expect(created?.runId).toBeTruthy();

    rawDb.prepare('UPDATE subagent_runs SET capabilities = ? WHERE id = ?').run('{broken-json', created!.runId);
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: '__proto__',
      usage: { durationMs: 10, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 1100);
    const afterReserved = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(afterReserved?.usage).toEqual({ durationMs: 10, toolUses: 1 });

    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 123,
      usage: { durationMs: 25 },
    }, { kind: 'terminal' }), 'acp', 1200);
    const afterBadEpoch = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(afterBadEpoch?.usage).toEqual({ durationMs: 25, toolUses: 1 });

    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'epoch-overflow',
      usage: { durationMs: Number.MAX_SAFE_INTEGER, toolUses: Number.NaN },
    }, { kind: 'terminal' }), 'acp', 1300);
    const afterOverflow = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(afterOverflow?.usage).toEqual({ durationMs: Number.MAX_SAFE_INTEGER, toolUses: 1 });
    expect(afterOverflow?.usage).not.toHaveProperty('totalTokens');
    expect(afterOverflow?.capabilities).not.toHaveProperty('_acpMetrics');

    insertMessage('parent-pi-cost', 'tool_use', '{}', 'pi-cost', 4);
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskType: 'pi_subagent', taskId: 'pi-cost', parentToolUseId: 'pi-cost', status: 'completed',
      acpMetricEpoch: 'pi-epoch-1', usage: { totalTokens: 500, toolUses: 2, durationMs: 300, costUsd: 0.02 },
    }, { providerRunIds: ['pi-gen-1'] }), 'pi', 2000);
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskType: 'pi_subagent', taskId: 'pi-cost', parentToolUseId: 'pi-cost', status: 'completed',
      acpMetricEpoch: 'pi-epoch-2', usage: { totalTokens: 400, toolUses: 1, durationMs: 100, costUsd: 0.01 },
    }, { kind: 'terminal' }), 'pi', 2100);
    const piDetail = await getSubagentRunDetail('session-1', 'pi', 'pi-cost');
    expect(piDetail?.usage).toEqual({ totalTokens: 400, toolUses: 1, durationMs: 100, costUsd: 0.01 });
  });

  it('deduplicates resumed ACP tool calls across restarted epochs while counting new ids', async () => {
    insertMessage('parent-acp-dedup', 'tool_use', '{}', 'acp-dedup', 5);
    const child = { provider: 'acp', taskId: 'acp-dedup', parentToolUseId: 'acp-dedup' };
    const k1 = '0123456789abcdef';
    const k2 = 'fedcba9876543210';
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'ep-a', acpToolUseKeys: [k1],
      usage: { durationMs: 100, toolUses: 1 },
    }, { providerRunIds: ['child-dedup'] }), 'acp', 1000);
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'running', acpMetricEpoch: 'ep-b',
      usage: { durationMs: 0, toolUses: 0 },
    }, { providerRunIds: ['child-dedup'] }), 'acp', 2000);
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'ep-b', acpToolUseKeys: [k1],
      usage: { durationMs: 50, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 2050);
    const afterCompletionOnly = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(afterCompletionOnly?.usage).toEqual({ durationMs: 150, toolUses: 1 });

    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'ep-b', acpToolUseKeys: [k1, k2],
      usage: { durationMs: 80, toolUses: 2 },
    }, { kind: 'terminal' }), 'acp', 2080);
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'ep-a', acpToolUseKeys: [k1],
      usage: { durationMs: 100, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 2090);
    await persistSubagentTaskUpdate('session-1', observed({
      ...child, status: 'completed', acpMetricEpoch: 'ep-c', acpToolUseKeys: [k2],
      usage: { durationMs: 20, toolUses: 1 },
    }, { kind: 'terminal' }), 'acp', 3020);
    const finalDetail = await getSubagentRunDetail('session-1', 'acp', child.taskId);
    expect(finalDetail?.usage).toEqual({ durationMs: 200, toolUses: 2 });
    expect(finalDetail?.capabilities).not.toHaveProperty('_acpMetrics');
  });

  it('reads only the verified native Codex thread and tails a completed UTF-8 line', async () => {
    const parent = '00000000-0000-4000-8000-000000000001';
    const child = '00000000-0000-4000-8000-000000000002';
    insertMessage('parent', 'tool_use', '{}', 'spawn', 1);
    rawDb.prepare("UPDATE sessions SET agent_kind='codex', sdk_session_id=?").run(parent);
    await persistSubagentTaskUpdate('session-1', observed({ provider: 'codex', taskId: 'spawn', parentToolUseId: 'spawn', status: 'running' }, { providerRunIds: [child] }));
    const dir = mkdtempSync(join(tmpdir(), 'cindy-child-history-'));
    const file = join(dir, 'rollout.jsonl');
    const service = createSubagentReadService({ getUserDataDir: () => dir, activeOwnerScopeKey: () => 'owner',
      locateCodexChild: async (root, id) => root === parent && id === child ? { rolloutPath: file } : undefined });
    const input = { sessionId: 'session-1', provider: 'codex', runIdOrAlias: 'spawn' };
    const header = (root: string) => JSON.stringify({ type: 'session_meta', payload: { id: child, source: { subagent: { thread_spawn: { parent_thread_id: root } } } } }) + '\n';
    const msg = (thread: string, text: string) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', thread_id: thread,
      item: { type: 'AgentMessage', id: text, content: [{ type: 'Text', text }] } } });
    try {
      writeFileSync(file, header(child) + msg(child, 'foreign') + '\n');
      expect((await service.transcript(input)).supported).toBe(false);
      writeFileSync(file, header(parent) + msg(parent, 'parent history') + '\n' + msg(child, '进度') + '\n' + msg(child, '结果'));
      const page = await service.transcript(input);
      expect(page.entries.map(entry => entry.content)).toEqual(['进度']);
      appendFileSync(file, '\n');
      expect((await service.transcript({ ...input, cursor: page.tailCursor })).entries.map(entry => entry.content)).toEqual(['结果']);
      expect((await service.transcript(input)).entries.map(entry => entry.content)).toEqual(['进度', '结果']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('preserves legacy and newly encoded literal text in Claude transcripts', async () => {
    insertMessage('launch', 'tool_use', '{}', 'spawn', 1);
    await persistSubagentTaskUpdate('session-1', observed({ provider: 'claude-code', taskId: 'child', parentToolUseId: 'spawn', status: 'running' }));
    const insert = rawDb.prepare(`
      INSERT INTO messages(id, client_id, session_id, role, content, agent_meta, agent_kind, created_at)
      VALUES (@id, @clientId, @sessionId, @role, @content, @agentMeta, @agentKind, @createdAt)
    `);
    const add = (id: string, role: 'assistant' | 'user', content: unknown, legacy = false) => {
      const row = messageCreateToRow(id, 'session-1', {
        clientId: id, role, content, agentKind: 'cc', agentMeta: { parentUuid: 'spawn' },
      }, 2);
      insert.run(legacy ? { ...row, content: safeStringify(content) } : row);
    };
    const json = '{\n  "text": "partial",\n  "id": 7\n}';
    add('large', 'assistant', '1234567890123456789', true);
    add('decimal', 'user', '1.10', true);
    add('json', 'assistant', json, true);
    add('encoded', 'assistant', '1.10');
    add('envelope', 'user', json);
    add('blocks', 'assistant', [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }]);
    const service = createSubagentReadService({ getUserDataDir: () => '', activeOwnerScopeKey: () => 'owner' });
    const page = await service.transcript({ sessionId: 'session-1', provider: 'claude-code', runIdOrAlias: 'spawn' });
    expect(page.entries.map(({ role, content }) => [role, content])).toEqual([
      ['subagent', '1234567890123456789'], ['parent', '1.10'], ['subagent', json],
      ['subagent', '1.10'], ['parent', json], ['subagent', 'one\ntwo'],
    ]);
  });

  it('paginates only the Claude messages and tool results under the selected spawn', async () => {
    insertMessage('launch', 'tool_use', '{}', 'spawn', 1);
    await persistSubagentTaskUpdate('session-1', observed({ provider: 'claude-code', taskId: 'child', parentToolUseId: 'spawn', status: 'running' }));
    const message = rawDb.prepare("INSERT INTO messages(id,client_id,session_id,role,content,tool_use_id,created_at,agent_meta,agent_kind) VALUES(?,?, 'session-1',?,?,?,2,?,'cc')");
    const add = (id: string, role: string, content: unknown, tool: string | null, parentUuid: string) =>
      message.run(id, id, role, JSON.stringify(content), tool, JSON.stringify({ parentUuid }));
    add('progress', 'assistant', 'checking', null, 'spawn');
    add('other', 'assistant', 'sibling', null, 'other-spawn');
    add('call', 'tool_use', { toolName: 'Bash', input: { command: 'expr 17 + 25' } }, 'command', 'spawn');
    add('output', 'tool_result', '42', 'command', 'spawn');
    const service = createSubagentReadService({ getUserDataDir: () => '', activeOwnerScopeKey: () => 'owner' });
    const input = { sessionId: 'session-1', provider: 'claude-code', runIdOrAlias: 'spawn' };
    const page = await service.transcript({ ...input, limit: 1 });
    const revision = (await service.detail(input)).run?.transcriptRevision;
    expect(revision).toEqual(expect.any(String));
    expect(page.entries.map(entry => entry.content)).toEqual(['checking']);
    expect((await service.transcript({ ...input, cursor: page.tailCursor })).entries).toMatchObject([
      { role: 'tool', toolName: 'Bash', toolCallId: 'command', toolPhase: 'start' },
      { role: 'tool', content: '42', toolCallId: 'command', toolPhase: 'end' },
    ]);
    expect((await service.detail(input)).run?.transcriptRevision).toBe(revision);
    const error = '<tool_use_error>Permission denied</tool_use_error>';
    rawDb.prepare("UPDATE messages SET content = ? WHERE id = 'output'").run(JSON.stringify(error));
    expect((await service.detail(input)).run?.transcriptRevision).not.toBe(revision);
    expect((await service.transcript(input)).entries.at(-1)).toMatchObject({ id: 'output', content: error, isError: true });
  });

  it('survives reload, merges aliases, and returns the result sent to the parent', async () => {
    insertMessage('tool-use-1', 'tool_use', '{}', 'parent-tool-1', 900);

    const created = await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'pi',
        taskId: 'pi-child-1',
        parentToolUseId: 'parent-tool-1',
        status: 'running',
        title: 'Research plugins',
        description: 'Survey durable Subagent patterns',
        model: 'anthropic/claude-opus-5',
        updatedAt: '1970-01-01T00:00:01.000Z',
      }, { providerRunIds: ['pi-session-1'] }),
      'pi',
    );
    expect(created).toMatchObject({ created: true, firstForSession: true });

    const merged = await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'pi',
        taskId: 'parent-tool-1',
        parentToolUseId: 'parent-tool-1',
        status: 'completed',
        summary: 'Found the reusable lifecycle contract',
        usage: { totalTokens: 1234, toolUses: 7, durationMs: 8000 },
        updatedAt: '1970-01-01T00:00:02.000Z',
      }, { kind: 'terminal', logicalSubagentId: 'pi-child-1' }),
      'pi',
    );
    expect(merged).toEqual({
      runId: created!.runId,
      created: false,
      firstForSession: false,
    });
    insertMessage(
      'tool-result-1',
      'tool_result',
      JSON.stringify('Durable result returned to the parent'),
      'parent-tool-1',
      2100,
    );

    const listed = (await listSubagentRuns('session-1'))?.runs;
    expect(listed).toHaveLength(1);
    expect(listed?.[0]).toMatchObject({
      id: created!.runId,
      provider: 'pi',
      logicalAgentId: 'pi-child-1',
      parentToolUseId: 'parent-tool-1',
      providerRunIds: ['pi-session-1'],
      status: 'completed',
      title: 'Research plugins',
      summary: 'Found the reusable lifecycle contract',
      usage: { totalTokens: 1234, toolUses: 7, durationMs: 8000 },
    });
    const detail = await getSubagentRunDetail('session-1', 'pi', created!.runId);
    expect(detail?.activity.map((entry) => entry.kind)).toEqual(['started', 'completed']);
    expect(detail?.returnedResult).toBe('Durable result returned to the parent');
    expect(detail?.capabilities).toMatchObject({
      viewActivity: true,
      viewReturnedResult: true,
      viewFullTranscript: false,
      resume: false,
      steer: false,
    });
    expect((await getSubagentRunDetail('session-1', 'pi', 'parent-tool-1'))?.id).toBe(
      created!.runId,
    );
    expect((await getSubagentRunDetail('session-1', 'pi', 'pi-session-1'))?.id).toBe(
      created!.runId,
    );
  });

  it('advertises exact stop only for PI durable background runs', async () => {
    insertMessage('tool-use-durable', 'tool_use', '{}', 'pi-tool-durable', 900);
    const created = await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'pi',
        taskId: 'pi-tool-durable',
        parentToolUseId: 'pi-tool-durable',
        status: 'running',
        taskType: 'pi_subagent',
        updatedAt: '1970-01-01T00:00:01.000Z',
      }),
      'pi',
    );

    expect(created).not.toBeNull();
    await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'pi',
        taskId: 'pi-tool-durable',
        parentToolUseId: 'pi-tool-durable',
        status: 'completed',
        taskType: 'pi_subagent',
        summary: 'Actual durable runner result',
        returnedResult: 'Complete durable runner result beyond the card summary',
        returnedResultTruncated: true,
        updatedAt: '1970-01-01T00:00:02.000Z',
      }, {
        kind: 'spawn',
        logicalSubagentId: 'durable-run-native-id',
        providerRunIds: ['durable-run-native-id', 'durable-child-native-id'],
      }),
      'pi',
    );
    await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'pi',
        taskId: 'pi-tool-durable',
        parentToolUseId: 'pi-tool-durable',
        status: 'completed',
        taskType: 'pi_subagent',
        summary: 'Later compact summary',
        updatedAt: '1970-01-01T00:00:03.000Z',
      }, { kind: 'terminal' }),
      'pi',
    );
    insertMessage(
      'tool-result-durable',
      'tool_result',
      JSON.stringify('Cindy subagent launched. The agent is working in the background.'),
      'pi-tool-durable',
      2100,
    );

    const detail = await getSubagentRunDetail('session-1', 'pi', created!.runId);
    expect(detail?.returnedResult).toBe(
      'Complete durable runner result beyond the card summary',
    );
    expect(detail?.returnedResultTruncated).toBe(true);
    expect(detail?.providerRunIds).toEqual([
      'durable-run-native-id',
      'durable-child-native-id',
    ]);
    expect(detail?.capabilities).toMatchObject({
      stop: true,
      steer: true,
      resume: true,
      viewFullTranscript: true,
    });
    expect(detail?.activity.map((entry) => entry.kind)).toEqual(['started', 'completed']);
    expect(detail?.activity.at(-1)?.summary).toBe('Later compact summary');
  });

  it('disables durable controls when a PI run is replaced by a diagnostic record', async () => {
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi',
      taskId: 'diagnostic-tool',
      status: 'running',
      taskType: 'pi_subagent',
    }, {
      kind: 'spawn',
      logicalSubagentId: '123e4567-e89b-42d3-a456-426614174099',
      providerRunIds: ['123e4567-e89b-42d3-a456-426614174099'],
    }), 'pi');
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi',
      taskId: 'diagnostic-tool',
      status: 'failed',
      taskType: 'pi_subagent_diagnostic',
      summary: 'Runner stopped unexpectedly',
    }, {
      kind: 'spawn',
      logicalSubagentId: '123e4567-e89b-42d3-a456-426614174099',
      providerRunIds: ['123e4567-e89b-42d3-a456-426614174099'],
    }), 'pi');

    const detail = await getSubagentRunDetail(
      'session-1',
      'pi',
      '123e4567-e89b-42d3-a456-426614174099',
    );
    expect(detail?.status).toBe('failed');
    expect(detail?.capabilities).toMatchObject({
      viewActivity: true,
      viewFullTranscript: false,
      resume: false,
      steer: false,
      stop: false,
    });
  });

  it('restores the row after a transient diagnostic, down to its capabilities', async () => {
    const generation = '123e4567-e89b-42d3-a456-4266141740f0';
    const spawn = {
      kind: 'spawn' as const,
      logicalSubagentId: generation,
      providerRunIds: [generation],
    };
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'flaky-tool', status: 'completed', taskType: 'pi_subagent',
      summary: 'the answer',
    }, spawn), 'pi');
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'flaky-tool', status: 'failed',
      taskType: 'pi_subagent_diagnostic', summary: 'status is unreadable',
    }, spawn), 'pi');

    const broken = await getSubagentRunDetail('session-1', 'pi', generation);
    expect(broken?.status).toBe('failed');

    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'flaky-tool', status: 'completed', taskType: 'pi_subagent',
      summary: 'the answer',
    }, spawn), 'pi');

    const detail = await getSubagentRunDetail('session-1', 'pi', generation);
    expect(detail?.status).toBe('completed');
    expect(detail?.capabilities).toMatchObject({
      viewActivity: true,
      viewFullTranscript: true,
      resume: true,
    });
  });

  it('reopens a terminal PI durable row for a new resumed native generation', async () => {
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'resume-tool',
      status: 'completed', taskType: 'pi_subagent', returnedResult: 'first result',
      usage: { totalTokens: 123, toolUses: 4, durationMs: 5000, costUsd: 0.25 },
      updatedAt: '1970-01-01T00:00:05.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174000'] }), 'pi');
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'resume-tool',
      status: 'running', taskType: 'pi_subagent', description: 'continue',
      updatedAt: '1970-01-01T00:00:06.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174001'] }), 'pi');

    const detail = await getSubagentRunDetail('session-1', 'pi', 'resume-tool');
    expect(detail).toMatchObject({
      status: 'running',
      providerRunIds: [
        '123e4567-e89b-42d3-a456-426614174000',
        '123e4567-e89b-42d3-a456-426614174001',
      ],
    });
    expect(detail?.returnedResult).toBeUndefined();
    expect(detail?.usage).toBeUndefined();
    expect(detail?.endedAt).toBeUndefined();
    expect(detail?.activity.at(-1)?.kind).toBe('resumed');
  });

  it('keeps the newest generations once providerRunIds passes its cap', async () => {
    const generation = (index: number) =>
      `123e4567-e89b-42d3-a456-4266141${String(index).padStart(5, '0')}`;
    const total = 70;
    for (let index = 0; index < total; index += 1) {
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'pi', taskId: 'capped-tool',
        status: 'completed', taskType: 'pi_subagent', returnedResult: `result ${index}`,
        updatedAt: `1970-01-01T00:00:${String(10 + index).padStart(2, '0')}.000Z`,
      }, { kind: 'spawn', providerRunIds: [generation(index)] }), 'pi');
    }

    const detail = await getSubagentRunDetail('session-1', 'pi', 'capped-tool');
    const ids = detail?.providerRunIds ?? [];
    expect(ids).toHaveLength(64);
    expect(ids.at(-1)).toBe(generation(total - 1));
    expect(ids[0]).toBe(generation(total - 64));
    expect(ids).not.toContain(generation(0));
    expect(detail?.returnedResult).toBe(`result ${total - 1}`);

    const activityBefore = detail?.activity.length ?? 0;
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'capped-tool',
      status: 'completed', taskType: 'pi_subagent', returnedResult: `result ${total - 1}`,
      updatedAt: `1970-01-01T00:00:${String(10 + total - 1).padStart(2, '0')}.000Z`,
    }, { kind: 'spawn', providerRunIds: [generation(total - 1)] }), 'pi');
    const settled = await getSubagentRunDetail('session-1', 'pi', 'capped-tool');
    expect(settled?.status).toBe('completed');
    expect(settled?.returnedResult).toBe(`result ${total - 1}`);
    expect(settled?.activity.length).toBe(activityBefore);
  });

  it('projects an immediately failed PI resume as a fresh failed generation', async () => {
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'resume-failed-tool',
      status: 'completed', taskType: 'pi_subagent', returnedResult: 'stale success',
      summary: 'stale summary',
      usage: { totalTokens: 321, toolUses: 7, durationMs: 8000, costUsd: 0.5 },
      updatedAt: '1970-01-01T00:00:08.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174010'] }), 'pi');
    const failedResume = observed({
      provider: 'pi', taskId: 'resume-failed-tool',
      status: 'failed', taskType: 'pi_subagent', summary: 'resume launch failed',
      updatedAt: '1970-01-01T00:00:09.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174011'] });

    await persistSubagentTaskUpdate('session-1', failedResume, 'pi');
    await persistSubagentTaskUpdate('session-1', failedResume, 'pi');

    const detail = await getSubagentRunDetail('session-1', 'pi', 'resume-failed-tool');
    expect(detail).toMatchObject({
      status: 'failed',
      summary: 'resume launch failed',
      endedAt: 9000,
      providerRunIds: [
        '123e4567-e89b-42d3-a456-426614174010',
        '123e4567-e89b-42d3-a456-426614174011',
      ],
    });
    expect(detail?.returnedResult).toBeUndefined();
    expect(detail?.usage).toBeUndefined();
    expect(detail?.activity.slice(-2).map((entry) => entry.kind)).toEqual([
      'resumed',
      'failed',
    ]);
  });

  it('keeps the fresh returned result when a resumed PI generation is terminal on its first frame', async () => {
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'resume-terminal-tool',
      status: 'completed', taskType: 'pi_subagent', returnedResult: 'old result',
      updatedAt: '1970-01-01T00:00:10.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174020'] }), 'pi');
    await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi', taskId: 'resume-terminal-tool',
      status: 'completed', taskType: 'pi_subagent', returnedResult: 'fresh result',
      updatedAt: '1970-01-01T00:00:11.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174021'] }), 'pi');

    const detail = await getSubagentRunDetail('session-1', 'pi', 'resume-terminal-tool');
    expect(detail?.returnedResult).toBe('fresh result');
    expect(detail?.activity.slice(-2).map((entry) => entry.kind)).toEqual([
      'resumed',
      'completed',
    ]);
  });

  it('keeps equal native aliases from different harnesses as separate Cindy runs', async () => {
    const claude = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'claude-code',
      taskId: 'shared-native-id',
      status: 'running',
      updatedAt: '1970-01-01T00:00:01.000Z',
    }));
    const codex = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'codex',
      taskId: 'shared-native-id',
      status: 'running',
      updatedAt: '1970-01-01T00:00:02.000Z',
    }));

    expect(claude).toMatchObject({ created: true, firstForSession: true });
    expect(codex).toMatchObject({ created: true, firstForSession: false });
    expect(codex?.runId).not.toBe(claude?.runId);
    expect((await listSubagentRuns('session-1'))?.runs.map((run) => run.provider)).toEqual([
      'codex',
      'claude-code',
    ]);
    expect(
      (await getSubagentRunDetail('session-1', 'claude-code', 'shared-native-id'))?.id,
    ).toBe(claude!.runId);
    expect((await getSubagentRunDetail('session-1', 'codex', 'shared-native-id'))?.id).toBe(
      codex!.runId,
    );
    expect(await getSubagentRunDetail('session-1', 'codex', claude!.runId)).toBeNull();
  });

  it('uses the terminal Codex summary instead of a spawn receipt as the returned result', async () => {
    insertMessage('codex-tool-use', 'tool_use', '{}', 'codex-spawn', 900);
    const spawned = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'codex',
          taskId: 'codex-spawn',
          parentToolUseId: 'codex-spawn',
          status: 'running',
          title: 'Audit auth',
          summary: 'Audit agent started',
          updatedAt: '1970-01-01T00:00:01.000Z',
        },
        { providerRunIds: ['codex-thread-1'] },
      ),
    );
    for (const command of ['pnpm build', 'pnpm test']) {
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'codex', taskId: 'codex-spawn', parentToolUseId: 'codex-spawn',
        status: 'running', lastToolName: 'exec', lastToolSummary: command,
        updatedAt: '1970-01-01T00:00:01.500Z',
      }, { kind: 'progress' }));
    }
    const progress = await getSubagentRunDetail('session-1', 'codex', spawned!.runId);
    expect(progress?.activity.slice(-2).map(entry => entry.summary)).toEqual(['pnpm build', 'pnpm test']);
    await persistSubagentTaskUpdate(
      'session-1',
      {
        provider: 'codex',
        taskId: 'codex-spawn',
        parentToolUseId: 'codex-spawn',
        status: 'completed',
        title: 'spawnAgent',
        summary: 'The audit found no upstream conflict.',
        updatedAt: '1970-01-01T00:00:02.000Z',
      },
      'codex',
    );
    expect(await getSubagentRunDetail('session-1', 'codex', spawned!.runId)).toMatchObject({
      status: 'running',
      title: 'Audit auth',
      summary: 'The audit found no upstream conflict.',
    });
    expect(
      (await getSubagentRunDetail('session-1', 'codex', spawned!.runId))?.returnedResult,
    ).toBeUndefined();
    await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'codex',
          taskId: 'codex-spawn',
          parentToolUseId: 'codex-spawn',
          status: 'completed',
          updatedAt: '1970-01-01T00:00:02.100Z',
        },
        { kind: 'terminal' },
      ),
    );
    insertMessage(
      'codex-spawn-receipt',
      'tool_result',
      JSON.stringify('started: codex-thread-1'),
      'codex-spawn',
      1100,
    );

    expect(
      (await getSubagentRunDetail('session-1', 'codex', spawned!.runId))?.returnedResult,
    ).toBe('The audit found no upstream conflict.');
  });

  it('uses the terminal Claude summary instead of an async launch receipt', async () => {
    insertMessage('claude-tool-use', 'tool_use', '{}', 'claude-agent', 900);
    const spawned = await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'claude-code',
        taskId: 'claude-child',
        parentToolUseId: 'claude-agent',
        status: 'running',
        title: 'Audit persistence',
        updatedAt: '1970-01-01T00:00:01.000Z',
      }),
    );
    await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'claude-child',
          parentToolUseId: 'claude-agent',
          status: 'completed',
          summary: 'The durable audit completed successfully.',
          updatedAt: '1970-01-01T00:00:02.000Z',
        },
        { kind: 'terminal' },
      ),
    );
    insertMessage(
      'claude-launch-receipt',
      'tool_result',
      JSON.stringify([
        'Async agent launched successfully.',
        "agentId: claude-child (internal ID - do not mention to user. Use SendMessage with to: 'claude-child' to continue this agent.)",
        'The agent is working in the background. You will be notified automatically when it completes.',
        'Briefly tell the user what you launched and end your response.',
      ].join('\n')),
      'claude-agent',
      1100,
    );

    expect(
      (await getSubagentRunDetail('session-1', 'claude-code', spawned!.runId))?.returnedResult,
    ).toBe('The durable audit completed successfully.');
  });

  it('creates a completed-only Codex spawn before later progress and terminal updates', async () => {
    insertMessage(
      'completed-only-tool-use',
      'tool_use',
      '{}',
      'completed-only-spawn',
      900,
    );
    const completedOnly = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'codex',
          taskId: 'completed-only-spawn',
          parentToolUseId: 'completed-only-spawn',
          status: 'completed',
          title: 'spawnAgent',
          summary: 'Initial completed snapshot',
          updatedAt: '1970-01-01T00:00:01.000Z',
        },
        { providerRunIds: ['completed-only-child'] },
      ),
    );

    expect(completedOnly).toMatchObject({ created: true, firstForSession: true });
    expect(await getSubagentRunDetail('session-1', 'codex', completedOnly!.runId)).toMatchObject({
      status: 'completed',
      summary: 'Initial completed snapshot',
      providerRunIds: ['completed-only-child'],
    });

    const progressed = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'codex',
          taskId: 'completed-only-spawn',
          status: 'running',
          usage: { totalTokens: 42 },
          updatedAt: '1970-01-01T00:00:02.000Z',
        },
        { kind: 'progress', providerRunIds: ['completed-only-child'] },
      ),
    );
    const terminal = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'codex',
          taskId: 'completed-only-spawn',
          status: 'completed',
          summary: 'Final descendant summary',
          updatedAt: '1970-01-01T00:00:03.000Z',
        },
        { kind: 'terminal', providerRunIds: ['completed-only-child'] },
      ),
    );

    expect(progressed).toMatchObject({ runId: completedOnly!.runId, created: false });
    expect(terminal).toMatchObject({ runId: completedOnly!.runId, created: false });
    expect(await getSubagentRunDetail('session-1', 'codex', completedOnly!.runId)).toMatchObject({
      status: 'completed',
      summary: 'Final descendant summary',
      usage: { totalTokens: 42 },
      providerRunIds: ['completed-only-child'],
    });
  });

  it('persists a synchronous completed Claude Agent result as its first observation', async () => {
    insertMessage(
      'claude-sync-tool-use',
      'tool_use',
      '{}',
      'toolu_sync_agent',
      900,
    );

    const orphanTerminal = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'orphan-terminal',
          status: 'completed',
        },
        { kind: 'terminal' },
      ),
      'claude-code',
    );
    expect(orphanTerminal).toBeNull();

    const created = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'agent-sync',
          parentToolUseId: 'toolu_sync_agent',
          status: 'completed',
          model: 'vendor-a/model-sol',
          usage: { totalTokens: 22_113, toolUses: 0, durationMs: 4_949 },
          updatedAt: '1970-01-01T00:00:01.000Z',
        },
        { kind: 'spawn' },
      ),
      'claude-code',
    );

    expect(created).toMatchObject({ created: true, firstForSession: true });
    expect(await getSubagentRunDetail('session-1', 'claude-code', created!.runId)).toMatchObject({
      logicalAgentId: 'agent-sync',
      parentToolUseId: 'toolu_sync_agent',
      status: 'completed',
      model: 'vendor-a/model-sol',
      usage: { totalTokens: 22_113, toolUses: 0, durationMs: 4_949 },
    });
  });

  it('honors message rewind and clear boundaries without deleting audit rows', async () => {
    insertMessage('tool-use-2', 'tool_use', '{}', 'parent-tool-2', 900);
    insertMessage('tool-result-before-clear', 'tool_result', 'old result', 'parent-tool-2', 950);
    const created = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'claude-code',
      taskId: 'claude-child-1',
      parentToolUseId: 'parent-tool-2',
      status: 'running',
      updatedAt: '1970-01-01T00:00:01.000Z',
    }));
    expect((await listSubagentRuns('session-1'))?.runs).toHaveLength(1);

    rawDb.prepare('UPDATE messages SET rewind_at = 1100 WHERE id = ?').run('tool-use-2');
    expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
    rawDb.prepare('UPDATE messages SET rewind_at = NULL WHERE id = ?').run('tool-use-2');
    rawDb.prepare('UPDATE sessions SET cleared_at = 1500 WHERE id = ?').run('session-1');
    expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);

    const afterClear = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'claude-code',
      taskId: 'claude-child-after-clear',
      status: 'running',
      updatedAt: '1970-01-01T00:00:02.000Z',
    }));
    expect(afterClear).toMatchObject({ created: true, firstForSession: true });

    const reusedParent = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'claude-code',
      taskId: 'claude-child-reused-parent',
      parentToolUseId: 'parent-tool-2',
      status: 'completed',
      updatedAt: '1970-01-01T00:00:02.100Z',
    }));
    expect((await listSubagentRuns('session-1'))?.runs.map((run) => run.id)).toEqual([
      afterClear!.runId,
    ]);
    expect(
      await getSubagentRunDetail('session-1', 'claude-code', reusedParent!.runId),
    ).toBeNull();

    insertMessage('tool-use-after-clear', 'tool_use', '{}', 'parent-tool-2', 2200);
    expect((await listSubagentRuns('session-1'))?.runs.map((run) => run.id)).toContain(
      reusedParent!.runId,
    );
    expect(
      (await getSubagentRunDetail('session-1', 'claude-code', reusedParent!.runId))
        ?.returnedResult,
    ).toBeUndefined();
    insertMessage(
      'tool-result-after-clear',
      'tool_result',
      'new result',
      'parent-tool-2',
      2300,
    );
    expect(
      (await getSubagentRunDetail('session-1', 'claude-code', reusedParent!.runId))
        ?.returnedResult,
    ).toBe('new result');

    expect(
      rawDb.prepare('SELECT id FROM subagent_runs WHERE id = ?').get(created!.runId),
    ).toBeTruthy();
  });

  it('does not recreate a rewound durable PI generation during reconciliation', async () => {
    insertMessage('pi-tool-use', 'tool_use', '{}', 'pi-parent-tool', 1000);
    const event = observed({
      provider: 'pi',
      taskId: 'pi-parent-tool',
      parentToolUseId: 'pi-parent-tool',
      taskType: 'pi_subagent',
      status: 'running',
      createdAt: '1970-01-01T00:00:01.000Z',
      updatedAt: '1970-01-01T00:00:02.000Z',
    }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174008'] });
    const first = await persistSubagentTaskUpdate('session-1', event);
    expect(first).toMatchObject({ created: true });
    rawDb.prepare('UPDATE messages SET rewind_at = 2500 WHERE id = ?').run('pi-tool-use');
    rawDb.prepare('UPDATE subagent_runs SET rewind_at = 2500 WHERE id = ?').run(first!.runId);

    await expect(persistSubagentTaskUpdate('session-1', event))
      .resolves.toMatchObject({ runId: first!.runId, created: false });
    expect(rawDb.prepare('SELECT id FROM subagent_runs').all()).toHaveLength(1);
    expect(
      rawDb.prepare('SELECT rewind_at FROM subagent_runs WHERE id = ?').get(first!.runId),
    ).toEqual({ rewind_at: 2500 });
  });

  it('does not recreate a diagnostic for a rewound PI parent tool call', async () => {
    insertMessage('pi-diagnostic-tool-use', 'tool_use', '{}', 'pi-diagnostic-parent', 1000);
    rawDb.prepare('UPDATE messages SET rewind_at = 1500 WHERE id = ?').run('pi-diagnostic-tool-use');

    await expect(persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi',
      taskId: 'pi-diagnostic-parent',
      parentToolUseId: 'pi-diagnostic-parent',
      taskType: 'pi_subagent_diagnostic',
      status: 'failed',
      createdAt: '1970-01-01T00:00:01.000Z',
      updatedAt: '1970-01-01T00:00:02.000Z',
    }))).resolves.toBeNull();
    expect(rawDb.prepare('SELECT id FROM subagent_runs').all()).toEqual([]);
  });

  it('does not recreate a durable PI generation that started before clear', async () => {
    rawDb.prepare('UPDATE sessions SET cleared_at = 1500 WHERE id = ?').run('session-1');
    const created = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi',
      taskId: 'durable-before-clear',
      taskType: 'pi_subagent',
      status: 'completed',
      createdAt: '1970-01-01T00:00:01.000Z',
      updatedAt: '1970-01-01T00:00:03.000Z',
    }));
    expect(created).toBeNull();
    expect(rawDb.prepare('SELECT id FROM subagent_runs').all()).toEqual([]);
  });

  it('keeps a parentless event observed before clear hidden when its write runs later', async () => {
    rawDb.prepare('UPDATE sessions SET cleared_at = 1500 WHERE id = ?').run('session-1');

    const created = await persistSubagentTaskUpdate(
      'session-1',
      observed({
        provider: 'claude-code',
        taskId: 'parentless-before-clear',
        status: 'running',
      }),
      'claude-code',
      1000,
    );

    expect(created).toMatchObject({ created: true });
    expect(
      rawDb.prepare('SELECT started_at FROM subagent_runs WHERE id = ?').get(created!.runId),
    ).toEqual({ started_at: 1000 });
    expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
  });

  it('keeps a parentless Claude run terminal across duplicate and late lifecycle updates', async () => {
    const spawned = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'parentless-claude-lifecycle',
          taskType: 'local_agent',
          status: 'running',
          title: 'Inspect the lifecycle',
        },
        { kind: 'spawn' },
      ),
      'claude-code',
      1000,
    );
    const terminal = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'parentless-claude-lifecycle',
          status: 'completed',
          summary: 'Lifecycle captured',
          returnedResult: 'PI-only complete result must be ignored',
          usage: { totalTokens: 700, toolUses: 4, durationMs: 1200, costUsd: 9.99 },
        },
        { kind: 'terminal' },
      ),
      'claude-code',
      2000,
    );
    const lateProgress = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'parentless-claude-lifecycle',
          status: 'running',
          summary: 'Late progress must not reopen the run',
        },
        { kind: 'progress' },
      ),
      'claude-code',
      3000,
    );
    const duplicateTerminal = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'parentless-claude-lifecycle',
          status: 'completed',
          summary: 'Lifecycle captured',
          usage: { totalTokens: 700, toolUses: 4, durationMs: 1200 },
        },
        { kind: 'terminal' },
      ),
      'claude-code',
      4000,
    );

    const repeatedSpawn = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'claude-code',
          taskId: 'parentless-claude-lifecycle',
          taskType: 'local_agent',
          status: 'running',
        },
        { kind: 'spawn', providerRunIds: ['new-claude-native-id'] },
      ),
      'claude-code',
      5000,
    );

    expect(terminal).toMatchObject({ runId: spawned!.runId, created: false });
    expect(lateProgress).toMatchObject({ runId: spawned!.runId, created: false });
    expect(duplicateTerminal).toMatchObject({ runId: spawned!.runId, created: false });
    expect(repeatedSpawn).toMatchObject({ runId: spawned!.runId, created: false });
    expect((await listSubagentRuns('session-1'))?.runs).toHaveLength(1);
    const detail = await getSubagentRunDetail('session-1', 'claude-code', spawned!.runId);
    expect(detail).toMatchObject({
      status: 'completed',
      title: 'Inspect the lifecycle',
      summary: 'Lifecycle captured',
      usage: { totalTokens: 700, toolUses: 4, durationMs: 1200 },
    });
    expect(detail?.usage?.costUsd).toBeUndefined();
    expect(detail?.returnedResult).toBeUndefined();
    expect(
      rawDb.prepare('SELECT cost_usd FROM subagent_runs WHERE id = ?').get(spawned!.runId),
    ).toEqual({ cost_usd: null });
  });

  it('returns every visible provider identity needed to prime a Rewind generation', async () => {
    insertMessage('tool-use-rewind-identity', 'tool_use', '{}', 'parent-tool', 900);
    const visible = await persistSubagentTaskUpdate(
      'session-1',
      {
        provider: 'codex',
        taskId: 'logical-task',
        parentToolUseId: 'parent-tool',
        status: 'running',
        subagentObservation: {
          kind: 'spawn',
          logicalSubagentId: 'logical-task',
          parentToolUseId: 'parent-tool',
          identityAliases: ['card-alias'],
          providerRunIds: ['native-thread'],
        },
      },
      'codex',
      1000,
    );
    await persistSubagentTaskUpdate(
      'session-1',
      observed({ provider: 'pi', taskId: 'rewound-task', status: 'running' }),
      'pi',
      1100,
    );
    rawDb
      .prepare('UPDATE subagent_runs SET rewind_at = 1200 WHERE logical_agent_id = ?')
      .run('rewound-task');

    expect(await listVisibleSubagentObservationIdentities('session-1')).toEqual([
      {
        provider: 'codex',
        identities: expect.arrayContaining([
          'logical-task',
          'parent-tool',
          'card-alias',
          'native-thread',
        ]),
      },
    ]);
    expect(visible).toBeTruthy();
  });

  it('excludes background Bash and Workflow aggregation from the Subagent workspace', async () => {
    expect(
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'claude-code',
        taskId: 'bash-1',
        taskType: 'local_bash',
        status: 'running',
      })),
    ).toBeNull();
    expect(
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'claude-code',
        taskId: 'workflow-1',
        taskType: 'local_workflow',
        status: 'running',
      })),
    ).toBeNull();
    expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
  });

  it('ignores unmarked Codex control calls and never joins runs by their receivers', async () => {
    const spawned = await persistSubagentTaskUpdate(
      'session-1',
      observed(
        {
          provider: 'codex',
          taskId: 'spawn-card-1',
          status: 'running',
          title: 'Audit auth',
        },
        { providerRunIds: ['child-a', 'child-b'] },
      ),
    );

    expect(
      await persistSubagentTaskUpdate('session-1', {
        provider: 'codex',
        taskId: 'wait-call-1',
        status: 'completed',
        summary: 'wait completed',
        title: 'wait',
        receiverThreadIds: ['child-a', 'child-b'],
      }),
    ).toBeNull();
    expect(
      await persistSubagentTaskUpdate(
        'session-1',
        observed(
          {
            provider: 'codex',
            taskId: 'send-call-1',
            status: 'running',
            receiverThreadIds: ['child-a'],
          },
          {
            kind: 'progress',
            logicalSubagentId: 'send-call-1',
            providerRunIds: ['child-a'],
          },
        ),
      ),
    ).toBeNull();

    const run = await getSubagentRunDetail('session-1', 'codex', spawned!.runId);
    expect(run).toMatchObject({
      logicalAgentId: 'spawn-card-1',
      title: 'Audit auth',
      status: 'running',
      providerRunIds: ['child-a', 'child-b'],
    });
    expect((await listSubagentRuns('session-1'))?.runs).toHaveLength(1);
  });

  it('paginates newest-first without making older runs unreachable', async () => {
    for (let index = 0; index < 55; index += 1) {
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'pi',
        taskId: `pi-child-${index}`,
        status: 'completed',
        updatedAt: new Date(1_000 + index).toISOString(),
      }));
    }

    const first = await listSubagentRuns('session-1');
    expect(first?.runs).toHaveLength(50);
    expect(first?.runs[0].logicalAgentId).toBe('pi-child-54');
    expect(first?.nextCursor).toBeTruthy();
    const second = await listSubagentRuns('session-1', { cursor: first?.nextCursor });
    expect(second?.runs).toHaveLength(5);
    expect(second?.runs.at(-1)?.logicalAgentId).toBe('pi-child-0');
    expect(second?.nextCursor).toBeUndefined();
  });

  it('filters rewound or missing parents before applying the page limit', async () => {
    const visible = await persistSubagentTaskUpdate('session-1', observed({
      provider: 'pi',
      taskId: 'visible-older-run',
      status: 'completed',
      updatedAt: '1970-01-01T00:00:01.000Z',
    }));
    for (let index = 0; index < 50; index += 1) {
      await persistSubagentTaskUpdate('session-1', observed({
        provider: 'claude-code',
        taskId: `hidden-run-${index}`,
        parentToolUseId: `missing-parent-${index}`,
        status: 'completed',
        updatedAt: new Date(2_000 + index).toISOString(),
      }));
    }

    const first = await listSubagentRuns('session-1');
    expect(first?.runs.map((run) => run.id)).toEqual([visible!.runId]);
    expect(first?.nextCursor).toBeUndefined();
  });

  describe('a durable runner that outlives /clear', () => {
    const CLEARED_AT = 1500;

    function clear(): void {
      rawDb.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(CLEARED_AT, 'session-1');
    }

    async function startDurableRun(): Promise<string> {
      insertMessage('durable-tool-use', 'tool_use', '{}', 'durable-parent', 900);
      const created = await persistSubagentTaskUpdate('session-1', observed({
        provider: 'pi',
        taskId: 'durable-parent',
        parentToolUseId: 'durable-parent',
        taskType: 'pi_subagent',
        status: 'running',
        title: 'Long background job',
        createdAt: '1970-01-01T00:00:01.000Z',
        updatedAt: '1970-01-01T00:00:01.000Z',
      }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174009'] }));
      expect(created).toMatchObject({ created: true });
      return created!.runId;
    }

    function durableFrame(
      status: 'running' | 'completed',
      updatedAt: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return observed({
        provider: 'pi',
        taskId: 'durable-parent',
        parentToolUseId: 'durable-parent',
        taskType: 'pi_subagent',
        status,
        createdAt: '1970-01-01T00:00:01.000Z',
        updatedAt,
        ...extra,
      }, { kind: status === 'completed' ? 'terminal' : 'progress' });
    }

    it('stays listable and openable while it runs', async () => {
      const runId = await startDurableRun();
      clear();

      expect((await listSubagentRuns('session-1'))?.runs.map((run) => run.id)).toEqual([runId]);
      const detail = await getSubagentRunDetail('session-1', 'pi', runId);
      expect(detail).toMatchObject({ status: 'running', title: 'Long background job' });
      expect(detail?.capabilities.stop).toBe(true);
    });

    it('keeps accepting status writes so it can still reach a terminal state', async () => {
      const runId = await startDurableRun();
      clear();

      const progressed = await persistSubagentTaskUpdate(
        'session-1',
        durableFrame('running', '1970-01-01T00:00:04.000Z', { summary: 'still working' }),
      );

      expect(progressed).toMatchObject({ runId, created: false });
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toMatchObject({
        status: 'running',
        summary: 'still working',
      });
    });

    it('archives itself behind the clear boundary once it finishes', async () => {
      const runId = await startDurableRun();
      clear();

      const finished = await persistSubagentTaskUpdate(
        'session-1',
        durableFrame('completed', '1970-01-01T00:00:05.000Z', { summary: 'done' }),
      );

      expect(finished).toMatchObject({ runId, created: false });
      expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toBeNull();
      expect(
        rawDb.prepare('SELECT status FROM subagent_runs WHERE id = ?').get(runId),
      ).toEqual({ status: 'completed' });
    });

    it('does not exempt a durable run that had already finished before the clear', async () => {
      const runId = await startDurableRun();
      await persistSubagentTaskUpdate(
        'session-1',
        durableFrame('completed', '1970-01-01T00:00:02.000Z', { summary: 'finished earlier' }),
      );
      clear();

      expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toBeNull();
    });

    it('never rebuilds a cleared row from a stale pre-clear spawn observation', async () => {
      insertMessage('orphan-tool-use', 'tool_use', '{}', 'orphan-parent', 2000);
      clear();

      await expect(persistSubagentTaskUpdate('session-1', observed({
        provider: 'pi',
        taskId: 'orphan-parent',
        parentToolUseId: 'orphan-parent',
        taskType: 'pi_subagent',
        status: 'running',
        createdAt: '1970-01-01T00:00:01.000Z',
        updatedAt: '1970-01-01T00:00:02.000Z',
      }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174010'] })))
        .resolves.toBeNull();
      expect(rawDb.prepare('SELECT id FROM subagent_runs').all()).toEqual([]);
    });
  });

  describe('a durable runner that outlives Rewind', () => {
    const REWOUND_AT = 2500;

    async function startDurableRun(): Promise<string> {
      insertMessage('rw-tool-use', 'tool_use', '{}', 'rw-parent', 900);
      const created = await persistSubagentTaskUpdate('session-1', observed({
        provider: 'pi',
        taskId: 'rw-parent',
        parentToolUseId: 'rw-parent',
        taskType: 'pi_subagent',
        status: 'running',
        title: 'Long background job',
        createdAt: '1970-01-01T00:00:01.000Z',
        updatedAt: '1970-01-01T00:00:01.000Z',
      }, { kind: 'spawn', providerRunIds: ['123e4567-e89b-42d3-a456-426614174011'] }));
      expect(created).toMatchObject({ created: true });
      return created!.runId;
    }

    function rewind(runId: string, opts: { row?: boolean; parent?: boolean } = {}): void {
      if (opts.parent !== false) {
        rawDb.prepare('UPDATE messages SET rewind_at = ? WHERE id = ?').run(REWOUND_AT, 'rw-tool-use');
      }
      if (opts.row !== false) {
        rawDb.prepare('UPDATE subagent_runs SET rewind_at = ? WHERE id = ?').run(REWOUND_AT, runId);
      }
    }

    function durableFrame(
      status: 'running' | 'completed',
      updatedAt: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> {
      return observed({
        provider: 'pi',
        taskId: 'rw-parent',
        parentToolUseId: 'rw-parent',
        taskType: 'pi_subagent',
        status,
        createdAt: '1970-01-01T00:00:01.000Z',
        updatedAt,
        ...extra,
      }, { kind: status === 'completed' ? 'terminal' : 'progress' });
    }

    it('stays listable and openable while it runs', async () => {
      const runId = await startDurableRun();
      rewind(runId);

      expect((await listSubagentRuns('session-1'))?.runs.map((run) => run.id)).toEqual([runId]);
      const detail = await getSubagentRunDetail('session-1', 'pi', runId);
      expect(detail).toMatchObject({ status: 'running', title: 'Long background job' });
      expect(detail?.capabilities.stop).toBe(true);
    });

    it('stays visible when only its parent message was rewound', async () => {
      const runId = await startDurableRun();
      rewind(runId, { row: false });

      expect((await listSubagentRuns('session-1'))?.runs.map((run) => run.id)).toEqual([runId]);
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toMatchObject({
        status: 'running',
      });
    });

    it('keeps accepting status writes without clearing the rewind stamp', async () => {
      const runId = await startDurableRun();
      rewind(runId);

      const progressed = await persistSubagentTaskUpdate(
        'session-1',
        durableFrame('running', '1970-01-01T00:00:04.000Z', { summary: 'still working' }),
      );

      expect(progressed).toMatchObject({ runId, created: false });
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toMatchObject({
        status: 'running',
        summary: 'still working',
      });
      expect(
        rawDb.prepare('SELECT rewind_at FROM subagent_runs WHERE id = ?').get(runId),
      ).toEqual({ rewind_at: REWOUND_AT });
    });

    it('archives itself behind the rewind boundary once it finishes', async () => {
      const runId = await startDurableRun();
      rewind(runId);

      const finished = await persistSubagentTaskUpdate(
        'session-1',
        durableFrame('completed', '1970-01-01T00:00:05.000Z', { summary: 'done' }),
      );

      expect(finished).toMatchObject({ runId, created: false });
      expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toBeNull();
      expect(
        rawDb.prepare('SELECT status, rewind_at FROM subagent_runs WHERE id = ?').get(runId),
      ).toEqual({ status: 'completed', rewind_at: REWOUND_AT });
    });

    it('does not exempt a durable run that had already finished before the rewind', async () => {
      const runId = await startDurableRun();
      await persistSubagentTaskUpdate(
        'session-1',
        durableFrame('completed', '1970-01-01T00:00:02.000Z', { summary: 'finished earlier' }),
      );
      rewind(runId);

      expect((await listSubagentRuns('session-1'))?.runs).toEqual([]);
      expect(await getSubagentRunDetail('session-1', 'pi', runId)).toBeNull();
    });
  });

  function insertMessage(
    id: string,
    role: 'tool_use' | 'tool_result',
    content: string,
    toolUseId: string,
    createdAt: number,
  ): void {
    rawDb
      .prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, id, 'session-1', role, content, toolUseId, createdAt);
  }

  function observed(
    data: Record<string, unknown>,
    options: {
      kind?: 'spawn' | 'progress' | 'terminal';
      logicalSubagentId?: string;
      parentToolUseId?: string;
      providerRunIds?: string[];
    } = {},
  ): Record<string, unknown> {
    const logicalSubagentId =
      options.logicalSubagentId ?? (typeof data.taskId === 'string' ? data.taskId : 'subagent');
    const parentToolUseId =
      options.parentToolUseId ??
      (typeof data.parentToolUseId === 'string' ? data.parentToolUseId : undefined);
    return {
      ...data,
      subagentObservation: {
        kind: options.kind ?? 'spawn',
        logicalSubagentId,
        ...(parentToolUseId ? { parentToolUseId } : {}),
        ...(options.providerRunIds ? { providerRunIds: options.providerRunIds } : {}),
      },
    };
  }
});
