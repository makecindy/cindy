import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../client/DbClient';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { runMigrationReplay } from '../migrationRunner';
import * as schema from '../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const h = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent', getName: () => 'test', isPackaged: false, on: () => {} },
  ipcMain: { handle: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientSnapshot: () => undefined,
}));

import { readBotImLaneActivity } from '../../im/shared/botImLaneRuntime';
import { findLatestUserMessageForRebuild } from '../contextRebuildQueries';
import { getSubagentRunDetail, listSubagentRuns, persistSubagentTaskUpdate } from '../subagentRuns';
import { readLatestTurnEndRecord, saveTurnEndRecord } from '../turnEndRecords';

const ROWS = 9_000;
const STEP = 1_000;
const MINUTE = 60_000;
const PROBE_ROWS = 2_500;
type PlannerStats = 'none' | 'collected' | 'outdated';

const statements: Array<{ query: string; params: unknown[] }> = [];
let onStatement: ((query: string) => void) | undefined;
let sqlite: Database.Database;
let visits = 0;

function addSession(id: string, clearedAt: number | null = null): void {
  sqlite.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at, cleared_at)
     VALUES (?, 'task', 'active', 'desktop', 'cc', 1, 1, ?)`,
  ).run(id, clearedAt);
}

let sequence = 0;
function addMessage(task: string, role: string, at: number, extra: { tool?: string; rewindAt?: number; meta?: unknown } = {}): string {
  const id = `m-${sequence++}`;
  sqlite.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, created_at, rewind_at, agent_meta)
     VALUES (?, ?, ?, ?, '"text"', ?, ?, ?, ?)`,
  ).run(id, id, task, role, extra.tool ?? null, at, extra.rewindAt ?? null, extra.meta ? JSON.stringify(extra.meta) : null);
  return id;
}

interface RunSeed { id: string; parent: string | null; startedAt: number; updatedAt: number; active?: boolean; provider?: string }
function addRun(task: string, run: RunSeed): void {
  sqlite.prepare(
    `INSERT INTO subagent_runs (id, session_id, provider, logical_agent_id, parent_tool_use_id, status, summary, capabilities, started_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'done', ?, ?, ?)`,
  ).run(run.id, task, run.provider ?? 'codex', `logical-${run.id}`, run.parent, run.active ? 'running' : 'completed',
    JSON.stringify(run.active ? { stop: true } : {}), run.startedAt, run.updatedAt);
}

function seedLongTask(task: string, conversation: 'regular' | 'single-prompt'): void {
  addSession(task);
  for (let index = 0; index < ROWS; index++) {
    const spoken = conversation === 'regular' ? index % 30 < 2 : index === 0;
    const role = spoken ? (index % 30 === 0 ? 'user' : 'assistant') : index % 2 ? 'tool_result' : 'tool_use';
    addMessage(task, role, index * STEP, spoken ? {} : { tool: `${task}-${index >> 1}` });
  }
}

function measure(): { plans: string; visits: number; count: number } {
  const reads = statements.filter(({ query }) => /from "?messages"?\s/i.test(query));
  const plans = reads.map(({ query, params }) => sqlite
    .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
    .all(...params).map(({ detail }) => detail).join('\n')).join('\n---\n');
  visits = 0;
  for (const { query, params } of reads) {
    sqlite.prepare(query.replace(/(from "?messages"?\s+where )/gi, '$1count_visit() and ')).all(...params);
  }
  return { plans, visits, count: reads.length };
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb.each<PlannerStats>(['none', 'collected', 'outdated'])('row lookups in long tasks (planner stats: %s)', (stats) => {
  beforeAll(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
    const analyze = () => { sqlite.pragma('analysis_limit = 1000'); sqlite.exec('ANALYZE'); };
    sqlite.transaction(() => {
      for (let task = 0; task < 200; task++) {
        addSession(`short-${task}`);
        for (let index = 0; index < 20; index++) addMessage(`short-${task}`, index ? 'tool_use' : 'user', index);
      }
    })();
    if (stats === 'outdated') analyze();
    sqlite.transaction(() => {
      seedLongTask('big', 'regular');
      seedLongTask('silent', 'single-prompt');
      for (let index = 0; index < 50; index++) {
        const sent = 2_004 + index * 120;
        addRun('big', { id: `near-${index}`, parent: `big-${sent >> 1}`, startedAt: sent * STEP + 90_000, updatedAt: (sent + 400) * STEP });
      }
      addRun('big', { id: 'resumed', parent: `big-${8_504 >> 1}`, startedAt: 300 * STEP, updatedAt: 8_900 * STEP });
      seedLongTask('orphans', 'regular');
      for (let index = 0; index < 50; index++) {
        addRun('orphans', { id: `orphan-${index}`, parent: `gone-${index}`, startedAt: (8_000 + index) * STEP, updatedAt: (8_500 + index) * STEP });
      }
    })();
    if (stats === 'collected') analyze();
    sqlite.function('count_visit', { deterministic: false }, () => { visits++; return 1; });
    h.db = drizzle(sqlite, {
      schema,
      logger: { logQuery: (query, params) => { statements.push({ query, params }); onStatement?.(query); } },
    });
  });

  afterAll(() => { sqlite?.close(); });
  beforeEach(() => { statements.length = 0; onStatement = undefined; });

  it('lists runs by looking next to their start, or next to their last update once resumed', async () => {
    const page = await listSubagentRuns('big', { limit: 100 });
    expect(page?.runs.map(({ id }) => id).sort()).toEqual([...Array.from({ length: 50 }, (_, index) => `near-${index}`), 'resumed'].sort());
    const read = measure();
    expect(read.plans).toContain('idx_messages_session_created (session_id=? AND created_at<?)');
    expect(read.visits, read.plans).toBeLessThanOrEqual(50 * 100 + 1_000);
    expect(read.count).toBe(1);
  });

  it('opens one run without reading the whole task', async () => {
    expect((await getSubagentRunDetail('big', 'codex', 'near-10'))?.id).toBe('near-10');
    expect(measure().visits).toBeLessThanOrEqual(100);
  });

  it('reads a task at most once more when parents are missing, however many are', async () => {
    expect((await listSubagentRuns('orphans', { limit: 100 }))?.runs).toEqual([]);
    expect(measure().visits).toBeLessThanOrEqual(ROWS + PROBE_ROWS);
  });

  it('falls back once when only the oldest run of a page lost its parent', async () => {
    addRun('big', { id: 'lost', parent: 'gone', startedAt: 200 * STEP, updatedAt: 250 * STEP });
    try {
      const page = await listSubagentRuns('big', { limit: 100 });
      expect(page?.runs).toHaveLength(51);
      expect(page?.runs.map(({ id }) => id)).not.toContain('lost');
      const read = measure();
      expect(read.count).toBe(2);
      expect(read.visits, read.plans).toBeLessThanOrEqual(50 * 100 + 1_000 + PROBE_ROWS + ROWS);
    } finally {
      sqlite.prepare("DELETE FROM subagent_runs WHERE id = 'lost'").run();
    }
  });

  it.each([['big', 450], ['silent', 1]] as const)('reads the IM lane activity of %s from its prompts only', async (task, prompts) => {
    addMessage(task, 'context_rebuild', 10, { rewindAt: 1 });
    addMessage(task, 'agent_switch', 20 * STEP);
    try {
      const activity = await readBotImLaneActivity(task);
      const users = (sqlite.prepare("SELECT count(*) AS n FROM messages WHERE session_id = ? AND role = 'user' AND created_at > 10").get(task) as { n: number }).n;
      expect(activity.contextMessageCount).toBe(users);
      expect(users).toBeLessThanOrEqual(prompts);
      statements.splice(0, statements.length, ...statements.filter(({ query }) => !query.includes('"role" in (?, ?, ?)')));
      const read = measure();
      expect(read.plans).toContain('idx_messages_session_boundary');
      expect(read.plans).toContain('idx_messages_session_authority');
      expect(read.visits, read.plans).toBeLessThanOrEqual(users + 10);
    } finally {
      sqlite.prepare("DELETE FROM messages WHERE session_id = ? AND role IN ('context_rebuild', 'agent_switch')").run(task);
    }
  });

  it.each(['big', 'silent'] as const)('finds the latest real prompt of %s without reading its tool rows', async (task) => {
    const question = addMessage(task, 'ask_user', ROWS * STEP);
    const undone = addMessage(task, 'user', ROWS * STEP + 1, { rewindAt: 1 });
    try {
      const prompt = await findLatestUserMessageForRebuild(task);
      const latest = sqlite.prepare(
        "SELECT client_id FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL ORDER BY created_at DESC LIMIT 1",
      ).get(task) as { client_id: string };
      expect(prompt).toMatchObject({ clientId: latest.client_id, role: 'user' });
      const read = measure();
      expect(read.plans).toContain('idx_messages_session_authority');
      expect(read.visits, read.plans).toBeLessThanOrEqual(31);
    } finally {
      sqlite.prepare('DELETE FROM messages WHERE id IN (?, ?)').run(question, undone);
    }
  });

  it('finds the latest turn ending of a task that only ran tools', async () => {
    const record = { reason: 'completed' as const, endedAt: ROWS * STEP };
    const metaBefore = sqlite.prepare("SELECT id, agent_meta FROM messages WHERE session_id = 'silent' AND role = 'user'").get() as { id: string; agent_meta: string | null };
    try {
      await expect(saveTurnEndRecord({ drizzle: h.db } as unknown as DbClient, 'silent', record)).resolves.toBe(true);
      await expect(readLatestTurnEndRecord('silent', null)).resolves.toEqual(record);
    } finally {
      sqlite.prepare('UPDATE messages SET agent_meta = ? WHERE id = ?').run(metaBefore.agent_meta, metaBefore.id);
    }
    statements.splice(0, statements.length, ...statements.filter(({ query }) => /^select/i.test(query) && query.includes(' IN (\'user\'')));
    expect(statements).toHaveLength(2);
    const read = measure();
    expect(read.plans).toContain('idx_messages_session_visible');
    expect(read.visits, read.plans).toBeLessThanOrEqual(10);
  });
});

describeWithDb('parents of subagent runs', () => {
  const START = 100 * MINUTE;
  const UPDATED = 900 * MINUTE;

  function visibleByFullRead(task: string): string[] {
    return (sqlite.prepare(
      `SELECT r.id FROM subagent_runs r JOIN sessions s ON s.id = r.session_id
        WHERE r.session_id = ? AND (s.cleared_at IS NULL OR r.started_at > s.cleared_at OR json_extract(r.capabilities, '$.stop') = 1)
          AND (r.parent_tool_use_id IS NULL OR json_extract(r.capabilities, '$.stop') = 1 OR (
            SELECT max(m.created_at) FROM messages m
             WHERE m.session_id = r.session_id AND m.role = 'tool_use' AND m.tool_use_id = r.parent_tool_use_id AND m.rewind_at IS NULL
          ) > coalesce(s.cleared_at, -1))`,
    ).all(task) as Array<{ id: string }>).map(({ id }) => id).sort();
  }
  const listed = async (task: string) => (await listSubagentRuns(task, { limit: 100 }))!.runs.map(({ id }) => id).sort();

  beforeAll(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
    h.db = drizzle(sqlite, { schema, logger: { logQuery: (query) => { onStatement?.(query); } } });
  });
  afterAll(() => { sqlite?.close(); });
  beforeEach(() => { onStatement = undefined; });

  const parents: Record<string, Array<[role: string, at: number, rewound?: boolean]>> = {
    'just before': [['tool_use', START - 1]],
    'same time': [['tool_use', START]],
    'long before': [['tool_use', 1]],
    'at zero': [['tool_use', 0]],
    'slightly after': [['tool_use', START + 5_001]],
    'resumed': [['tool_use', UPDATED - MINUTE]],
    'clock moved back after sending': [['tool_use', UPDATED + 500 * MINUTE]],
    'rewound': [['tool_use', START - 1, true]],
    'rewound duplicate hides nothing': [['tool_use', START - MINUTE], ['tool_use', START - 1, true]],
    'sent twice': [['tool_use', 50 * MINUTE], ['tool_use', UPDATED - 1]],
    'only a result': [['tool_result', START]],
    'missing': [],
  };

  it.each(Object.keys(parents).flatMap((name) => [null, 0, 50 * MINUTE, START - 1, START].map((clearedAt) => [name, clearedAt] as const)))(
    'agrees with a full read: %s, cleared at %s', async (name, clearedAt) => {
      const task = `${name}-${clearedAt}`;
      addSession(task, clearedAt);
      addSession(`${task}-other`);
      const fill = (at: number) => addMessage(task, 'tool_result', at, { tool: 'noise' });
      for (let index = 0; index < 30; index++) fill(START - index * MINUTE);
      for (const [role, at, rewound] of parents[name]) addMessage(task, role, at, { tool: 'parent', ...(rewound ? { rewindAt: 1 } : {}) });
      addMessage(task, 'tool_use', START - 2, { tool: 'healthy' });
      addMessage(`${task}-other`, 'tool_use', START, { tool: 'parent' });
      addRun(task, { id: `${task}-run`, parent: 'parent', startedAt: START, updatedAt: UPDATED });
      addRun(task, { id: `${task}-again`, parent: 'parent', startedAt: UPDATED, updatedAt: START });
      addRun(task, { id: `${task}-healthy`, parent: 'healthy', startedAt: START, updatedAt: START });
      addRun(task, { id: `${task}-durable`, parent: 'parent', startedAt: START, updatedAt: UPDATED, active: true });
      addRun(task, { id: `${task}-root`, parent: null, startedAt: START, updatedAt: UPDATED });
      const expected = visibleByFullRead(task);
      expect(await listed(task)).toEqual(expected);
      const detail = await getSubagentRunDetail(task, 'codex', `${task}-run`);
      expect(detail ? [detail.id] : []).toEqual(expected.filter((id) => id === `${task}-run`));
    });

  it('finds a parent that is further back than the nearby rows', async () => {
    addSession('dense');
    addMessage('dense', 'tool_use', 1, { tool: 'far' });
    sqlite.transaction(() => { for (let index = 0; index < 6_000; index++) addMessage('dense', 'tool_result', START - index, { tool: 'noise' }); })();
    addRun('dense', { id: 'dense-run', parent: 'far', startedAt: START, updatedAt: START });
    expect(await listed('dense')).toEqual(['dense-run']);
    const at = new Date(START).toISOString();
    await expect(persistSubagentTaskUpdate('dense', {
      provider: 'pi', taskId: 'far-run', taskType: 'pi_subagent', parentToolUseId: 'far', status: 'running', createdAt: at, updatedAt: at,
      subagentObservation: { kind: 'spawn', logicalSubagentId: 'far-run', parentToolUseId: 'far' },
    }, 'pi')).resolves.toMatchObject({ created: true });
  });

  it('never mixes parents seen before and after a concurrent rewind', async () => {
    addSession('race');
    addMessage('race', 'tool_use', START, { tool: 'first' });
    addRun('race', { id: 'race-first', parent: 'first', startedAt: START, updatedAt: START });
    addRun('race', { id: 'race-second', parent: 'second', startedAt: START, updatedAt: START });
    let reads = 0;
    onStatement = (query) => {
      if (!/from "?messages"?\s/i.test(query) || ++reads !== 2) return;
      sqlite.prepare("UPDATE messages SET rewind_at = 1 WHERE session_id = 'race' AND tool_use_id = 'first'").run();
      addMessage('race', 'tool_use', START, { tool: 'second' });
    };
    expect(await listed('race')).toHaveLength(1);
  });

  it.each([[false, true], [true, false]])('registers a durable run only while its parent is visible (rewound: %s)', async (rewound, created) => {
    const task = `durable-${rewound}`;
    addSession(task);
    addMessage(task, 'tool_use', START, { tool: 'parent', ...(rewound ? { rewindAt: 1 } : {}) });
    const at = new Date(START + 10).toISOString();
    const result = await persistSubagentTaskUpdate(task, {
      provider: 'pi', taskId: 'run', taskType: 'pi_subagent', parentToolUseId: 'parent', status: 'running', createdAt: at, updatedAt: at,
      subagentObservation: { kind: 'spawn', logicalSubagentId: 'run', parentToolUseId: 'parent' },
    }, 'pi');
    expect(result !== null).toBe(created);
  });
});
