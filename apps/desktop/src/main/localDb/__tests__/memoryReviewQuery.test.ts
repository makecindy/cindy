/**
 * Test value: #14979. Exercise the runtime's actual coordinator count port and the
 * generated legacy hook against SQLite, including first/cursor query plans.
 * Existing coordinator tests fake counting and cannot catch planner regressions.
 * Minimal failure: skewed rewind statistics plus multiple linked sessions and
 * more than one page of synthetic user messages. Tier: db, no timing assertions.
 * SQLite versions may choose either a session or a time-range index. The old
 * predicate regresses on Node 22's planner; newer planners may already avoid it.
 */
import { DatabaseSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { botSessionLinks, messages } from '../schema.js';

const ports = vi.hoisted(() => ({ query: vi.fn(), coordinator: vi.fn() }));
vi.mock('../client/current.js', () => ({ getDbClient: () => ({ query: ports.query }) }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'test-owner' }));
vi.mock('../../companion-cloud/homes.js', () => ({ companionHomes: {} }));
vi.mock('../../git-snapshot/gitSnapshotService.js', () => ({ createSnapshotDetailed: vi.fn() }));
vi.mock('../ipc/bots.js', () => ({ readBotSettingsProfile: vi.fn() }));
vi.mock('../ipc/recentWorkdirsCore.js', () => ({ removeRecentWorkdir: vi.fn() }));
vi.mock('../ipc/sessionHidden.js', () => ({ setSessionHidden: vi.fn() }));
vi.mock('../ipc/sessions.js', () => ({ broadcastSessionPatched: vi.fn() }));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../../maker-host/send-outcome.js', () => ({ assertDesktopSendDispatched: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ isTrustedAppRendererWindow: vi.fn() }));
vi.mock('../../maker-ipc/appDefaultModelControl.js', () => ({ inspectAppDefaultModel: vi.fn() }));
vi.mock('../../maker-ipc/botProjectGitignore.js', () => ({ isTeammateProjectIgnoreReady: vi.fn() }));
vi.mock('../../maker-ipc/botProjectMemory.js', () => ({ teammateWorkspaceDir: vi.fn() }));
vi.mock('@cindy/maker-core', () => ({ isTerminalAgentErrorEvent: vi.fn() }));
vi.mock('../../maker-ipc/globalMemoryTidy.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../maker-ipc/globalMemoryTidy.js')>(),
  createGlobalMemoryTidyCoordinator: ports.coordinator,
}));

import { getGlobalMemoryTidyCoordinator } from '../../maker-ipc/globalMemoryTidyRuntime.js';
import { ensureMemoryReviewHook, MEMORY_REVIEW_CHECK_FILENAME } from '../../maker-ipc/botProjectMemoryReview.js';

const db = new DatabaseSync(':memory:');
let root: string;
const queries: { sql: string; args: (string | number)[]; plan: string[] }[] = [];

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-count-query-'));
  // Use production column types and every production index. Omit foreign keys /
  // required-column constraints so unrelated tables need no synthetic seed rows.
  const dialect = new SQLiteSyncDialect();
  for (const table of [messages, botSessionLinks]) {
    const { name, columns, indexes } = getTableConfig(table);
    db.exec(`CREATE TABLE ${name} (${columns.map(column =>
      `${column.name} ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
    for (const { config } of indexes) {
      const indexed = config.columns.map(column => 'name' in column ? column.name : dialect.sqlToQuery(column).sql);
      db.exec(`CREATE ${config.unique ? 'UNIQUE ' : ''}INDEX ${config.name} ON ${name} (${indexed.join(', ')})`
        + (config.where ? ` WHERE ${dialect.sqlToQuery(config.where).sql}` : ''));
    }
  }
  db.exec(`
    CREATE TABLE schedules (id TEXT PRIMARY KEY, created_at INTEGER);
    INSERT INTO schedules VALUES ('self-test', 1000);
    BEGIN;
  `);
  const link = db.prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role) VALUES (?, ?, ?, ?)');
  const insert = db.prepare('INSERT INTO messages (id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  // Many distinct non-null rewinds make the low-cardinality NULL key look cheap.
  for (let s = 0; s < 100; s++) {
    link.run(`link-${s}`, `bot-${s % 5}`, `session-${s}`, 'routine');
    for (let n = 0; n < 200; n++) {
      insert.run(`filler-${s}-${n}`, `session-${s}`, 'user', 'automated', '{"autoResume":true}', 2000 + n, n % 20 === 0 ? s * 200 + n : null);
    }
  }
  link.run('target-link', 'bot-0', 'target', 'canonical');
  // Equal timestamps force the id tie-breaker through a full cursor page.
  for (let n = 0; n < 430; n++) {
    insert.run(`target-${String(n).padStart(3, '0')}`, 'target', 'user', 'human', null, 1500, null);
  }
  // These 400 rows must not count, leaving 30 real inputs after full cursor pages.
  db.exec(`UPDATE messages SET agent_meta = '{"autoResume":true}' WHERE id >= 'target-030' AND session_id = 'target'`);
  insert.run('rewound', 'target', 'user', 'excluded', null, 2600, 1);
  insert.run('assistant', 'target', 'assistant', 'excluded', null, 2600, null);
  insert.run('lower-bound', 'target', 'user', 'excluded', null, 1000, null);
  insert.run('future', 'target', 'user', 'excluded', null, 3001, null);
  insert.run('synthetic', 'target', 'user', UI_ACTION_TRIGGER_PREFIX + 'action', null, 2600, null);
  db.exec('COMMIT; ANALYZE;');
  ports.query.mockImplementation(async (sql: string, args: (string | number)[]) => {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => String(row.detail));
    queries.push({ sql, args, plan });
    return db.prepare(sql).all(...args);
  });
});

afterAll(async () => {
  db.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

it('counts humans across cursor pages without scanning the global rewind index', async () => {
  getGlobalMemoryTidyCoordinator();
  const count = ports.coordinator.mock.calls[0]![0].countHumanMessages;
  expect(await count('bot-0', 1000, 3000)).toBe(30);
  expect(queries.length).toBeGreaterThan(2);
  expect(queries.some(query => query.args.length === 6)).toBe(true);
  for (const { sql, args, plan } of queries) {
    expect(plan.join('\n')).not.toContain('idx_messages_rewind_at');
    expect(plan.join('\n')).toMatch(/SEARCH m USING INDEX idx_messages_(session_created|created_at)\b/);
    // Compare actual rows/order to the original predicate, including both pages.
    expect(db.prepare(sql).all(...args)).toEqual(db.prepare(sql.replace('+m.rewind_at', 'm.rewind_at')).all(...args));
  }
  queries.length = 0;
  expect(await count('bot-0', 1500, 3000)).toBe(0);
});

it('runs the generated legacy hook with the selective plan and unchanged skip/allow decisions', async () => {
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  await ensureMemoryReviewHook({ workingDir: workspace, botId: 'bot-0', databasePath: ':memory:' });
  const script = await fs.readFile(path.join(root, MEMORY_REVIEW_CHECK_FILENAME), 'utf8');
  for (const [firedAt, expectedExit] of [[1499, 2], [3000, 0]]) {
    const plans: string[] = [];
    const exit = vi.fn();
    const output: string[] = [];
    const sqlite = {
      DatabaseSync: class {
        prepare(sql: string) {
          if (sql.includes('JOIN messages')) {
            plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + sql).all('bot-0', 1000, firedAt).map(row => String(row.detail)));
          }
          return db.prepare(sql);
        }
        close() {}
      },
    };
    await vm.runInNewContext(script, {
      require: (id: string) => id === 'node:sqlite' ? sqlite : id === 'node:fs' ? require('node:fs') : path,
      process: {
        stdin: (async function* () { yield JSON.stringify({ event: 'schedule-pre-run', firedAt, scheduleId: 'self-test' }); })(),
        stdout: { write: (_text: string, done: () => void) => done() },
        stderr: { write: (_text: string, done: () => void) => done() },
        exit, exitCode: 0,
      },
      console: { log: (text: string) => output.push(text), error: (error: unknown) => { throw error; } },
    });
    expect(exit).toHaveBeenCalledWith(expectedExit);
    expect(output.join('\n')).toContain(expectedExit === 2 ? 'memory and skills review skipped' : 'Review conversations since');
    expect(plans.join('\n')).not.toContain('idx_messages_rewind_at');
    expect(plans.join('\n')).toMatch(/SEARCH m USING INDEX idx_messages_(session_created|created_at)\b/);
  }
});
