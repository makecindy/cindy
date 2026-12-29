import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../localDb/client/current';
import { generateTakeoverSummary } from '../sessionSummary';

vi.mock('../imText', () => ({
  imText: (_key: string, params?: { text?: string }) => `summary:${params?.text ?? ''}`,
}));

describe('generateTakeoverSummary', () => {
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    clearCurrentDbClient();
    sqlite?.close();
    sqlite = null;
  });

  it('skips persisted compactBoundary markers when selecting the latest assistant summary', async () => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        agent_meta TEXT,
        agent_kind TEXT,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
    `);
    const insert = sqlite.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run('m-1', 'c-1', 'sess-1', 'assistant', JSON.stringify('Final answer ready.'), null, 100);
    insert.run(
      'm-2',
      'compact:b-1',
      'sess-1',
      'assistant',
      JSON.stringify(''),
      JSON.stringify({ compactBoundary: { trigger: 'auto', preTokens: 12000, turnScope: 'background' } }),
      200,
    );
    setCurrentDbClient({ drizzle: drizzle(sqlite) } as unknown as DbClient, 'test-owner');

    await expect(generateTakeoverSummary('sess-1')).resolves.toBe('summary:Final answer ready.');
  });
});
