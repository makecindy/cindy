import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import * as schema from '../schema.js';
import { readLatestTurnEndRecord, saveTurnEndRecord } from '../turnEndRecords.js';

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../client/current.js', () => ({ getDbClient: () => state.client }));

function setup() {
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  db.exec('CREATE TABLE messages (id TEXT, client_id TEXT, session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER)');
  const client = { drizzle: drizzle(db, { schema }) } as unknown as DbClient;
  state.client = client;
  const insert = (id: string, role: string, createdAt: number, agentMeta: string | null = null, rewindAt: number | null = null) =>
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, id, 'task', role, '""', agentMeta, createdAt, rewindAt);
  const meta = (id: string) => JSON.parse(
    (db.prepare('SELECT agent_meta AS meta FROM messages WHERE id = ?').get(id) as { meta: string | null }).meta ?? 'null',
  ) as Record<string, unknown> | null;
  return { client, insert, meta };
}

it('keeps the ending on the last reply of that turn without losing its other details', async () => {
  const { client, insert, meta } = setup();
  insert('ask', 'user', 10);
  insert('reply', 'assistant', 20, '{"model":"m"}');
  insert('tool', 'tool_use', 25);
  insert('next-ask', 'user', 40);
  const record = { reason: 'stopped', endedAt: 30, trigger: 'escape-key' } as const;
  await expect(saveTurnEndRecord(client, 'task', record)).resolves.toBe(true);
  expect(meta('reply')).toEqual({ model: 'm', turnEnd: record });
  expect(meta('next-ask')).toBeNull();
  await expect(readLatestTurnEndRecord('task', 10)).resolves.toEqual(record);
});

it('uses the request when the turn stopped before any reply', async () => {
  const { client, insert, meta } = setup();
  insert('ask', 'user', 10);
  insert('undone', 'assistant', 20, null, 21);
  await saveTurnEndRecord(client, 'task', { reason: 'stopped', endedAt: 30, trigger: 'stop-button' });
  expect(meta('ask')).toMatchObject({ turnEnd: { trigger: 'stop-button' } });
});

it('does not report an earlier ending for a newer turn', async () => {
  const { client, insert } = setup();
  insert('ask', 'user', 10);
  await saveTurnEndRecord(client, 'task', { reason: 'completed', endedAt: 30 });
  await expect(readLatestTurnEndRecord('task', 35)).resolves.toBeNull();
  await expect(saveTurnEndRecord(client, 'missing', { reason: 'completed', endedAt: 30 })).resolves.toBe(false);
});

it('overwrites the same message when the replacement ended earlier than the record it replaces', async () => {
  const { client, insert, meta } = setup();
  insert('ask', 'user', 10);
  insert('reply', 'assistant', 20);
  insert('tool', 'assistant', 25);
  const provisional = { reason: 'completed', endedAt: 30 } as const;
  const final = { reason: 'error', endedAt: 22 } as const;
  await saveTurnEndRecord(client, 'task', provisional);
  await saveTurnEndRecord(client, 'task', final, provisional.endedAt);
  expect(meta('tool')).toMatchObject({ turnEnd: final });
  expect(meta('reply')).toBeNull();
  await expect(readLatestTurnEndRecord('task', 10)).resolves.toEqual(final);
});
