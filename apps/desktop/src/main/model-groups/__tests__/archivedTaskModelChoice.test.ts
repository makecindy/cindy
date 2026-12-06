/**
 * Unit: a model choice made in an archived task is kept for its next send, which restores the
 * task before landing it. Landing still needs an active task, and a deleted or missing task is
 * reported as missing rather than as a Harness switch that is not ready (#15910).
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import * as schema from '../../localDb/schema';
import { createSessionModelChoiceStore } from '../../localDb/sessionModelChoice';

const routeChoice = { kind: 'route', selection: { type: 'route', id: 'r' }, options: {} } as const;
let db: Database.Database;
let store: ReturnType<typeof createSessionModelChoiceStore>;
const rawChoice = (id: string) =>
  (db.prepare('SELECT pending_model_choice raw FROM sessions WHERE id=?').get(id) as { raw: string | null }).raw;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(
    "CREATE TABLE sessions(id TEXT PRIMARY KEY,status TEXT,pending_model_choice TEXT,scheduled_model_baseline TEXT,permission_mode TEXT DEFAULT 'ask',updated_at INTEGER);"
    + "INSERT INTO sessions(id,status) VALUES('archived','archived'),('deleted','deleted'),('active','active')",
  );
  const client = { drizzle: drizzle(db, { schema }) };
  store = createSessionModelChoiceStore(() => client);
});
afterEach(() => db.close());

it('stages, reads and clears a choice on an archived task', async () => {
  const raw = await store.write('archived', routeChoice);
  await expect(store.read('archived')).resolves.toMatchObject({ raw, choice: { kind: 'route', selection: { id: 'r' } } });
  await expect(store.clear('archived', raw)).resolves.toBe(true);
  expect(rawChoice('archived')).toBeNull();
});

it('lands a choice only after the archived task is restored', async () => {
  const raw = await store.write('archived', routeChoice);
  await expect(store.commit('archived', { expected: raw, binding: null }))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(rawChoice('archived')).toBe(raw);

  db.prepare("UPDATE sessions SET status='active' WHERE id='archived'").run();
  await store.commit('archived', { expected: raw, binding: null });
  expect(JSON.parse(rawChoice('archived') ?? 'null')).toMatchObject({ kind: 'applied', binding: null });
});

it('reports a deleted or missing task as missing and a stale choice as changed', async () => {
  await expect(store.write('deleted', routeChoice)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(store.write('missing', routeChoice)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(rawChoice('deleted')).toBeNull();
  await expect(store.read('deleted')).resolves.toBeNull();

  await store.write('active', routeChoice);
  await expect(store.write('active', routeChoice, 'stale-revision'))
    .rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
});
