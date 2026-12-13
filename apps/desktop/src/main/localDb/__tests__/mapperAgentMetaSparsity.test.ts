import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';

import type { DbClient } from '../client/DbClient';
import {
  messageCreateToRow,
  messageToCamel,
  serializePersistedAgentMeta,
} from '../mapper';
import { patchMessageAgentMetaWithResultRow } from '../messageMutations';

describe('messageCreateToRow & patchMessageAgentMetaWithResultRow — lossless agent_meta sparsification', () => {
  it('collapses default-false bot routing flags to null when no other metadata exists', () => {
    const row = messageCreateToRow(
      'msg-1',
      'session-1',
      {
        clientId: 'client-1',
        role: 'tool_result',
        content: 'ok',
        toolUseId: 'tool-1',
        agentMeta: {
          botPrivateReply: false,
          botTaskCoordination: false,
        },
      },
      1_700_000_000_000,
    );

    expect(row.agentMeta).toBeNull();
    const hydrated = messageToCamel({
      ...row,
      toolUseId: row.toolUseId ?? null,
      agentMeta: row.agentMeta ?? null,
      agentKind: row.agentKind ?? null,
      rewindAt: null,
    });
    expect(hydrated.agentMeta).toBeNull();
  });

  it('strips only default-false bot flags while preserving sibling routing and usage fields', () => {
    const row = messageCreateToRow(
      'msg-2',
      'session-1',
      {
        clientId: 'client-2',
        role: 'tool_use',
        content: { toolUseId: 'tool-2', toolName: 'Read', input: {} },
        toolUseId: 'tool-2',
        agentMeta: {
          replyToClientId: 'user-1',
          sdkSessionId: 'sdk-1',
          botPrivateReply: false,
          botTaskCoordination: false,
        },
      },
      1_700_000_000_000,
    );

    expect(row.agentMeta).toBe('{"replyToClientId":"user-1","sdkSessionId":"sdk-1"}');
  });

  it('preserves true bot flags and explicit terminal false markers required by hydration', () => {
    expect(
      serializePersistedAgentMeta({
        botPrivateReply: true,
        botTaskCoordination: true,
        samplingAttemptPending: false,
        turnCompleted: false,
      }),
    ).toBe(
      '{"botPrivateReply":true,"botTaskCoordination":true,"samplingAttemptPending":false,"turnCompleted":false}',
    );
  });

  it('maintains SQL predicate parity with legacy rows and compacts legacy false flags on patch', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, cleared_at INTEGER);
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
        INSERT INTO sessions VALUES ('s1', 'active', NULL);
      `);
      sqlite
        .prepare(
          'INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL)',
        )
        .run(
          'legacy',
          'c-legacy',
          's1',
          'assistant',
          '"public legacy"',
          '{"botPrivateReply":false,"botTaskCoordination":false,"model":"m1"}',
          1000,
        );
      const sparseInsert = messageCreateToRow(
        'sparse',
        's1',
        {
          clientId: 'c-sparse',
          role: 'assistant',
          content: 'public sparse',
          agentMeta: { botPrivateReply: false, botTaskCoordination: false },
        },
        1001,
      );
      sqlite
        .prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(
          sparseInsert.id,
          sparseInsert.clientId,
          sparseInsert.sessionId,
          sparseInsert.role,
          sparseInsert.content,
          sparseInsert.toolUseId ?? null,
          sparseInsert.agentMeta ?? null,
          sparseInsert.agentKind ?? null,
          sparseInsert.createdAt,
        );
      sqlite
        .prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, NULL)')
        .run('priv', 'c-priv', 's1', 'assistant', '"private"', '{"botPrivateReply":true}', 1002);

      const publicIds = sqlite
        .prepare(
          `SELECT id FROM messages
            WHERE (agent_meta IS NULL OR json_extract(agent_meta, '$.botPrivateReply') IS NOT 1)
            ORDER BY created_at`,
        )
        .all() as Array<{ id: string }>;
      expect(publicIds.map((r) => r.id)).toEqual(['legacy', 'sparse']);

      const client = { drizzle: drizzle(sqlite) } as unknown as DbClient;
      await patchMessageAgentMetaWithResultRow(client, 's1', 'c-legacy', { turnCompleted: true });
      const patched = sqlite
        .prepare('SELECT agent_meta FROM messages WHERE id = ?')
        .get('legacy') as { agent_meta: string | null };
      expect(patched.agent_meta).toBe('{"model":"m1","turnCompleted":true}');
    } finally {
      sqlite.close();
    }
  });
});
