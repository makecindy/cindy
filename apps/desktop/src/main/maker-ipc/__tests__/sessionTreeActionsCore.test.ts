import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { onTestFinished, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { configureOwnerContext } from '../../ownerContext.js';
import { createSessionTreeActions } from '../sessionTreeActionsCore.js';

function setup() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, cleared_at INTEGER); CREATE TABLE messages(id TEXT, session_id TEXT, client_id TEXT, role TEXT, created_at INTEGER, rewind_at INTEGER);');
  db.prepare('INSERT INTO sessions VALUES(?,NULL)').run('task');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'original');
  configureOwnerContext({ read: () => ({ dataOwnerId: 'original', generation: 7, boundaryPending: false }), fallbackBaseDir: () => '' });
  const live = {};
  const read = vi.fn(async () => ({ roots: [], leafId: null, activePathIds: [] }));
  const api = createSessionTreeActions({
    runtime: { current: () => live, prepare: async () => live, release: async () => {} },
    supportsTree: () => true, tree: read, assertSource() {}, assertWriter() {},
  });
  onTestFinished(() => { clearCurrentDbClient(client); db.close(); });
  return { api, client, read };
}

it('drops a tree delivered after the same user reconnects to a replacement database', async () => {
  const { api, client, read } = setup();
  read.mockImplementationOnce(async () => {
    await Promise.resolve();
    setCurrentDbClient(client, 'original');
    return { roots: [], leafId: null, activePathIds: [] };
  });
  await expect(api.get('task')).rejects.toThrow(/account changed/);
  expect(read).toHaveBeenCalledOnce();
});

it('validates branch options before attempting native navigation', () => {
  const { api, read } = setup();
  expect(() => api.navigate('task', 'entry', { summarize: 'yes' })).toThrow(/summarize/);
  expect(() => api.navigate('task', 'entry', { customInstructions: 7 })).toThrow(/customInstructions/);
  expect(read).not.toHaveBeenCalled();
});
