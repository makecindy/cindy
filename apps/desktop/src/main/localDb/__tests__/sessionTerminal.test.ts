import Database from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createDrizzleProxy } from '../client/drizzleProxy.js';
import { readLatestSessionTerminal, readSidebarErrorTailIds } from '../sessionTerminal.js';

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../client/current.js', () => ({ getDbClient: () => ({ drizzle: state.db }) }));

function setup() {
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  db.exec('CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER)');
  const responseBytes: number[] = [];
  state.db = createDrizzleProxy({
    async send<R>(op: string, args: unknown): Promise<R> {
      if (op !== 'rawAll') throw new Error('unexpected operation: ' + op);
      const { sql, params } = args as { sql: string; params: unknown[] };
      const rows = db.prepare(sql).raw().all(...params);
      responseBytes.push(Buffer.byteLength(JSON.stringify(rows)));
      return rows as R;
    },
  });
  const insert = db.prepare('INSERT INTO messages (session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?)');
  const insertWithMeta = db.prepare('INSERT INTO messages (session_id, role, content, created_at, rewind_at, agent_meta) VALUES (?, ?, ?, ?, ?, ?)');
  return { insert, insertWithMeta, responseBytes };
}

it.each(['assistant', 'tool_result', 'user'])('keeps a large %s body out of the terminal query result', async role => {
  const { insert, responseBytes } = setup();
  insert.run('task', 'error', '{}', 10, null);
  insert.run('task', role, 'x'.repeat(1024 * 1024), 10, null);
  expect(await readLatestSessionTerminal('task', null)).toBeUndefined();
  expect(responseBytes).toHaveLength(1);
  expect(responseBytes[0]).toBeLessThan(128);
});

it('checks only the newest visible row and respects the clear boundary and dismissal flag', async () => {
  const { insert } = setup();
  insert.run('task', 'assistant', 'prior', 10, null);
  insert.run('task', 'error', 'not JSON', 11, null);
  insert.run('task', 'assistant', 'rewound', 12, 13);
  insert.run('another', 'assistant', 'other reply', 14, null);
  expect(await readLatestSessionTerminal('task', null)).toEqual({ status: 'error', createdAt: 11 });
  expect(await readLatestSessionTerminal('task', 11)).toBeUndefined();
  insert.run('task', 'error', '{"dismissed":1}', 15, null);
  expect(await readLatestSessionTerminal('task', 11)).toEqual({ status: 'error', createdAt: 15 });
  insert.run('task', 'error', '{"dismissed":true}', 15, null);
  expect(await readLatestSessionTerminal('task', 11)).toBeUndefined();
});

it('ignores trailing compactBoundary markers in readLatestSessionTerminal and readSidebarErrorTailIds', async () => {
  const { insertWithMeta } = setup();
  const now = Date.now();
  insertWithMeta.run('task', 'error', JSON.stringify({ message: 'boom' }), now - 20, null, null);
  insertWithMeta.run(
    'task',
    'assistant',
    JSON.stringify(''),
    now - 10,
    null,
    JSON.stringify({ compactBoundary: { trigger: 'auto', preTokens: 524080, postTokens: 58565, turnScope: 'background' } }),
  );
  expect(await readLatestSessionTerminal('task', null)).toEqual({ status: 'error', createdAt: now - 20 });
  expect(
    await readSidebarErrorTailIds(state.db as Parameters<typeof readSidebarErrorTailIds>[0], [['task', null]], now),
  ).toEqual(new Set(['task']));
});
