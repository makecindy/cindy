import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../../betterSqliteFactory';
import { runMigrationReplay } from '../../migrationRunner';
import * as schema from '../../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../__tests__/sqliteVecTestUtils';

const h = vi.hoisted(() => ({
  db: null as unknown,
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, handler); } },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientSnapshot: () => undefined,
}));

import { findParkedEngineSession, readLatestAgentSwitchAttribution } from '../../agentSwitchRows';
import { findLatestContextRebuildMeta } from '../../contextRebuildQueries';
import { registerMessageIpc } from '../messages';

const ROWS = 6_000;
const CLEARED_AT = 3_000;
type PlannerStats = 'none' | 'collected' | 'outdated';
const TASKS = ['plain', 'switched', 'cleared'] as const;
const statements: Array<{ query: string; params: unknown[] }> = [];
let sqlite: Database.Database;
let visits = 0;

function roleOf(index: number): string {
  if (index % 30 === 0) return 'user';
  if (index % 30 === 1) return 'assistant';
  return index % 2 ? 'tool_result' : 'tool_use';
}

function seed(stats: PlannerStats): void {
  const addSession = sqlite.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at, cleared_at)
     VALUES (?, 'task', 'active', 'desktop', 'cc', 1, 1, ?)`,
  );
  const addMessage = sqlite.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at, agent_meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const add = (task: string, key: string, role: string, content: unknown, at: number, rewindAt: number | null, meta: unknown = null) =>
    addMessage.run(`${task}-${key}`, key, task, role, JSON.stringify(content), at, rewindAt, meta && JSON.stringify(meta));
  const switchTo = (model: string) => ({
    fromAgentKind: 'cc', fromSdkSessionId: `native-${model}`, toAgentKind: 'codex', fromModel: 'before', toModel: model,
  });
  sqlite.transaction(() => {
    for (let task = 0; task < 200; task++) {
      addSession.run(`short-${task}`, null);
      for (let index = 0; index < 20; index++) add(`short-${task}`, `c-${index}`, roleOf(index), 'text', index, null);
    }
  })();
  if (stats === 'outdated') collectPlannerStats();
  sqlite.transaction(() => {
    for (const task of TASKS) {
      addSession.run(task, task === 'cleared' ? CLEARED_AT : null);
      for (let index = 0; index < ROWS; index++) {
        const role = roleOf(index);
        add(task, `c-${index}`, role, 'text', index, index % 97 === 5 ? 1 : null,
          role === 'assistant' ? { turnCostUsd: 1, turnCostIsEstimate: true } : null);
      }
      if (task === 'plain') continue;
      add(task, 'rebuild-old', 'context_rebuild', { reason: 'older' }, 100, null);
      add(task, 'rebuild', 'context_rebuild', { reason: 'latest' }, 200, 1);
      add(task, 'switch-old', 'agent_switch', switchTo('older'), 1_000, null);
      add(task, 'switch', 'agent_switch', switchTo('latest'), 2_000, null);
      add(task, 'switch-undone', 'agent_switch', switchTo('undone'), 5_000, 1);
    }
  })();
}

function collectPlannerStats(): void {
  sqlite.pragma('analysis_limit = 1000');
  sqlite.exec('ANALYZE');
}

function expectReads(index: string, maxVisits: number): void {
  const reads = statements.filter(({ query }) => query.includes('from "messages"'));
  expect(reads.length).toBeGreaterThan(0);
  for (const { query, params } of reads) {
    const plan = sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${query}`)
      .all(...params).map(({ detail }) => detail).join('\n');
    visits = 0;
    sqlite.prepare(query.replace(' where ', ' where count_visit() and ')).all(...params);
    expect(plan).toContain(index);
    expect(plan).not.toMatch(/SCAN messages|TEMP B-TREE/);
    expect(visits, plan).toBeLessThanOrEqual(maxVisits);
  }
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb.each<PlannerStats>(['none', 'collected', 'outdated'])('role lookups in long tasks (planner stats: %s)', (stats) => {
  beforeAll(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../../drizzle') });
    seed(stats);
    if (stats === 'collected') collectPlannerStats();
    sqlite.function('count_visit', { deterministic: false }, () => { visits++; return 1; });
    h.db = drizzle(sqlite, { schema, logger: { logQuery: (query, params) => { statements.push({ query, params }); } } });
    registerMessageIpc();
  });

  afterAll(() => { sqlite?.close(); });
  beforeEach(() => { statements.length = 0; });

  it.each([['plain', null], ['switched', 'latest'], ['cleared', null]] as const)(
    'finds the latest engine switch of %s without reading its messages', async (task, model) => {
      const change = await readLatestAgentSwitchAttribution(task);
      expect(change?.to.model ?? null).toBe(model);
      expectReads('idx_messages_session_boundary', 5);
    });

  it.each([['plain', null], ['switched', 'native-latest'], ['cleared', null]] as const)(
    'finds the parked engine session of %s without reading its messages', async (task, native) => {
      const parked = await findParkedEngineSession(task, 'cc');
      expect(parked?.sdkSessionId ?? null).toBe(native);
      expectReads('idx_messages_session_boundary', 5);
    });

  it.each([['plain', undefined], ['switched', 'latest'], ['cleared', 'latest']] as const)(
    'finds the latest context rebuild of %s without reading its messages', async (task, reason) => {
      expect((await findLatestContextRebuildMeta(task))?.reason).toBe(reason);
      expectReads('idx_messages_session_boundary', 5);
    });

  it.each(['plain', 'cleared'] as const)('sums the estimated value of %s from its conversation rows only', async (task) => {
    const result = await h.handlers.get('local-db:messages:estimatedSessionValue')!({}, task) as { entries: Array<{ clientId: string }> };
    const visible = Array.from({ length: ROWS }, (_, index) => index)
      .filter(index => index % 97 !== 5 && (task === 'plain' || index > CLEARED_AT));
    expect(result.entries.map(({ clientId }) => clientId).sort())
      .toEqual(visible.filter(index => roleOf(index) === 'assistant').map(index => `c-${index}`).sort());
    expectReads('idx_messages_session_visible', visible.filter(index => index % 30 < 2).length);
  });
});
