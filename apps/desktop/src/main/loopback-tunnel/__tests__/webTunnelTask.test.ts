import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { messages, sessions } from '../../localDb/schema.js';
import { readWebTunnelTask, taskMentionsWebAddress } from '../webTunnelTask.js';

const ADDRESS = { host: 'localhost', port: 5173 } as const;
let sqlite: Database.Database;
let client: DbClient;

beforeEach(() => {
  sqlite = new Database(':memory:');
  for (const table of [sessions, messages]) {
    const columns = Object.values(getTableColumns(table)).map((column) => `"${column.name}" ${column.getSQLType()}`);
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  client = { drizzle: drizzle(sqlite) } as unknown as DbClient;
});
afterEach(() => sqlite.close());

function task(id: string, values: { status?: string; clearedAt?: number; remoteHostId?: string } = {}) {
  sqlite.prepare('INSERT INTO sessions(id,status,cleared_at,remote_host_id) VALUES (?,?,?,?)')
    .run(id, values.status ?? 'active', values.clearedAt ?? null, values.remoteHostId ?? null);
}
function message(sessionId: string, role: string, text: string, values: { at?: number; rewindAt?: number } = {}) {
  sqlite.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES (?,?,?,?,?,?,?)')
    .run(crypto.randomUUID(), crypto.randomUUID(), sessionId, role, JSON.stringify({ text }), values.at ?? 10, values.rewindAt ?? null);
}

it('reads whether a task is open and where it runs', async () => {
  task('open');
  task('archived', { status: 'archived' });
  task('ssh', { remoteHostId: 'host-1' });
  await expect(readWebTunnelTask('open', client)).resolves.toEqual({ open: true, runsElsewhere: false });
  await expect(readWebTunnelTask('archived', client)).resolves.toEqual({ open: false, runsElsewhere: false });
  await expect(readWebTunnelTask('ssh', client)).resolves.toEqual({ open: true, runsElsewhere: true });
  await expect(readWebTunnelTask('missing', client)).resolves.toBeNull();
});

it.each<[string, () => void, boolean]>([
  ['an answer', () => message('t', 'assistant', 'Ready:\nhttp://LOCALHOST:5173/app'), true],
  ['a request', () => message('t', 'user', 'open http://localhost:5173'), true],
  ['tool output', () => message('t', 'tool_result', 'http://localhost:5173'), false],
  ['another task', () => message('other', 'assistant', 'http://localhost:5173'), false],
  ['a rewound answer', () => message('t', 'assistant', 'http://localhost:5173', { rewindAt: 20 }), false],
  ['an answer before the task was cleared', () => message('t', 'assistant', 'http://localhost:5173', { at: 4 }), false],
  ['a longer port', () => message('t', 'assistant', 'http://localhost:51730'), false],
])('looks for the address in %s', async (_name, write, expected) => {
  task('t', { clearedAt: 5 });
  task('other');
  write();
  await expect(taskMentionsWebAddress('t', ADDRESS, client)).resolves.toBe(expected);
});
