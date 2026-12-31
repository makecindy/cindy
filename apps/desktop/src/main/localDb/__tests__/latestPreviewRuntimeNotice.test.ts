import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import { publishMessagePreview } from '../ipc/messageEditExecutionCore.js';
import { latestMessageText, latestNonEmptyMessageText, latestVisiblePreview } from '../latestMessageText.js';
import * as schema from '../schema.js';

const marked = { runtimeNotice: 'codex-helper-unavailable' };
let sqlite: Database.Database;
let client: DbClient;
let sequence = 0;

function open(clearedAt: number | null = null): void {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER
    );
  `);
  sqlite.prepare('INSERT INTO sessions VALUES (?, ?)').run('s1', clearedAt);
  client = { drizzle: drizzle(sqlite, { schema }) } as unknown as DbClient;
  setCurrentDbClient(client, 'test-user');
}

function add(role: 'user' | 'assistant', text: string, meta: object | null = null, rewindAt: number | null = null) {
  sequence += 1;
  const row = {
    id: `m${sequence}`, clientId: `c${sequence}`, sessionId: 's1', role,
    content: JSON.stringify(role === 'user' ? { text } : text), toolUseId: null,
    agentMeta: meta ? JSON.stringify(meta) : null, createdAt: sequence, rewindAt,
  };
  sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)')
    .run(row.id, row.clientId, row.sessionId, row.role, row.content, row.agentMeta, row.createdAt, row.rewindAt);
  return row as unknown as typeof schema.messages.$inferSelect;
}

async function published(row: typeof schema.messages.$inferSelect): Promise<unknown[]> {
  const publish = vi.fn();
  await publishMessagePreview(client, 's1', row, publish);
  return publish.mock.calls.map((call) => call[1]);
}

afterEach(() => {
  clearCurrentDbClient(client);
  sqlite.close();
  sequence = 0;
});

describe('live list preview with runtime notices', () => {
  it('keeps the real reply through consecutive notices and follows the next real reply', async () => {
    open();
    add('user', 'question');
    expect(await published(add('assistant', 'answer'))).toEqual(['answer']);
    for (let index = 0; index < 3; index += 1) {
      expect(await published(add('assistant', 'notice', marked))).toEqual([]);
      expect(await latestVisiblePreview('s1', client)).toBe('answer');
    }
    expect(await published(add('assistant', 'later', { runtimeNotice: 'other' }))).toEqual(['later']);
    expect(await latestVisiblePreview('s1', client)).toBe('later');
  });

  it('shows nothing for a task that only has a notice', async () => {
    open();
    expect(await published(add('assistant', 'notice', marked))).toEqual([]);
    expect(await latestVisiblePreview('s1', client)).toBeNull();
  });

  it('does not reach past cleared or rewound messages', async () => {
    open(1);
    add('assistant', 'cleared');
    add('assistant', 'rewound', null, 9);
    add('assistant', 'notice', marked);
    expect(await latestVisiblePreview('s1', client)).toBeNull();
  });

  it('keeps the notice out of latest reply readers', async () => {
    open();
    add('assistant', 'answer');
    add('assistant', 'notice', marked);
    expect(await latestMessageText('s1', 'assistant', client)).toBe('answer');
    expect(await latestNonEmptyMessageText('s1', 'assistant')).toBe('answer');
  });
});
