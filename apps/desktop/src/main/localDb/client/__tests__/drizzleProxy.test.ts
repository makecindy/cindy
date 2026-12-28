import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { count, eq } from 'drizzle-orm';

import { getGhostCard, upsertReplyCard } from '../../../cindy-brain/cardStoreDb.js';
import { createDbClient } from '../DbClient.js';
import { patchMessageAgentMetaWithResultRow } from '../../messageMutations.js';
import { messages, sessions } from '../../schema.js';
import * as schema from '../../schema.js';

const DRIZZLE_PROXY_SCHEMA = [
  `
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Maker',
      title_source TEXT,
      summary TEXT,
      provider_id TEXT,
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      scheduled_model_baseline TEXT,
      pending_model_choice TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_usd_is_approximate INTEGER DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      context_window_runtime INTEGER,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER, inbox_handled_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      orca_role TEXT,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      im_channel TEXT,
      side_chat_promoted INTEGER NOT NULL DEFAULT 0,
      side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      im_default_route TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      codex_history_has_product_prompt INTEGER,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      one_m INTEGER NOT NULL DEFAULT 0,
      codex_plan_json TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `,
  `
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER,
      UNIQUE(session_id, client_id)
    )
  `,
];

describe('drizzle proxy', () => {
  it('writes a reply card through the worker only while its reply is not undone', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);
      await client.exec(`CREATE TABLE ghost_cards (call_id TEXT PRIMARY KEY, ghost_id TEXT NOT NULL, session_id TEXT, html TEXT NOT NULL,
        height INTEGER NOT NULL, v INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)`);
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m1', 'reply', 's1', 'assistant', 'Text', 1)`);
      const card = (html: string) => ({ callId: 'reply', ghostId: 'g1', sessionId: 's1', html, height: 120, v: 1, updatedAt: 7 });
      expect(await upsertReplyCard(card('first'), client.drizzle)).toBe(true);
      expect(await upsertReplyCard(card('second'), client.drizzle)).toBe(true);
      expect(await getGhostCard('reply', client.drizzle)).toEqual({ callId: 'reply', ghostId: 'g1', sessionId: 's1', html: 'second', height: 120, v: 1 });
      await client.exec("UPDATE messages SET rewind_at = 5 WHERE id = 'm1'");
      expect(await upsertReplyCard(card('late'), client.drizzle)).toBe(false);
      expect((await getGhostCard('reply', client.drizzle))?.html).toBe('second');
    } finally {
      await client.dispose();
    }
  });

  it('merges simultaneous completion and cost updates through the worker', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
        VALUES ('msg', 'c1', 's1', 'assistant', 'reply', '{"model":"m1"}', 1)`);
      const changes = await Promise.all([
        patchMessageAgentMetaWithResultRow(client, 's1', 'c1', { turnCompleted: true }),
        patchMessageAgentMetaWithResultRow(client, 's1', 'c1', { turnCostUsd: 0.25 }),
      ]);

      const row = await client.queryOne<{ agent_meta: string }>('SELECT agent_meta FROM messages WHERE id = ?', ['msg']);
      expect(JSON.parse(row!.agent_meta)).toEqual({ model: 'm1', turnCompleted: true, turnCostUsd: 0.25 });
      expect(changes.map(change => Object.keys(change!.previous).length).sort()).toEqual([1, 2]);
    } finally {
      await client.dispose();
    }
  });

  it('preserves speed when the inline worker forks a session', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);
      await client.exec('ALTER TABLE messages ADD COLUMN agent_kind TEXT');
      for (const [index, fastMode] of ['ultrafast', true, false, 1, 2].entries()) {
        const id = `fork-${index}`;
        await client.tx('fork.session', {
          sourceSessionId: 'empty-source', sourceClearedAt: null,
          targetCreatedAt: 10, targetRowid: null,
          uuidMap: {}, nativeForkAnchorSessionMap: {},
          legacyTranscriptParentUuids: [], toolParentUuids: [], newMessageIds: [],
          newSession: {
            id, title: 'Fork', model: 'gpt-6.1-sol', effort: 'high',
            permissionMode: 'ask', status: 'active', agentKind: 'codex',
            workspaceKind: 'project', totalTokenUsage: 0, totalCostUsd: 0,
            contextTokens: 0, contextWindow: 272000, fastMode, createdAt: 10, updatedAt: 10,
          },
        });
        const expected = fastMode === 'ultrafast' || fastMode === 2 ? 'ultrafast' : !!fastMode;
        expect(await client.drizzle.select({ fastMode: sessions.fastMode }).from(sessions)
          .where(eq(sessions.id, id))).toEqual([{ fastMode: expected }]);
      }
    } finally { await client.dispose(); }
  });

  it('round-trips all three speeds through the real Drizzle worker mapping', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);
      await client.drizzle.insert(sessions).values({ id: 'speed', title: 'Speed', createdAt: 1, updatedAt: 1, fastMode: 'ultrafast' });
      for (const [speed, stored] of [['ultrafast', 2], [true, 1], [false, 0]] as const) {
        await client.drizzle.update(sessions).set({ fastMode: speed }).where(eq(sessions.id, 'speed'));
        expect(await client.queryOne('SELECT fast_mode FROM sessions WHERE id = ?', ['speed']))
          .toEqual({ fast_mode: stored });
        const rows = await client.drizzle.select({ fastMode: sessions.fastMode }).from(sessions);
        expect(rows).toEqual([{ fastMode: speed }]);
      }
    } finally { await client.dispose(); }
  });

  it('maps nested select rows with drizzle mapResultRow semantics', async () => {
    const inProc = new Database(':memory:');
    const client = await createDbClient({ useInlineWorker: true });
    try {
      applyDrizzleProxySchema(inProc);
      await applyDrizzleProxySchema(client);
      for (const target of [inProc, client] as const) {
        if ('prepare' in target) {
          target
            .prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
            .run('s1', 'Session 1', 1, 2);
          target
            .prepare(
              'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run('m1', 'c1', 's1', 'user', '"hello"', 3);
        } else {
          await target.exec(
            'INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
            ['s1', 'Session 1', 1, 2],
          );
          await target.exec(
            'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            ['m1', 'c1', 's1', 'user', '"hello"', 3],
          );
        }
      }

      const query = (db: BetterSQLite3Database<typeof schema>) =>
        db
          .select({ session: sessions, messageCount: count(messages.id) })
          .from(sessions)
          .leftJoin(messages, eq(messages.sessionId, sessions.id))
          .groupBy(sessions.id)
          .get();

      expect(await query(client.drizzle)).toEqual(await query(drizzle(inProc, { schema })));
    } finally {
      inProc.close();
      await client.dispose();
    }
  });

  it('routes INSERT/UPDATE/DELETE through run op (not query) so .all() does not throw', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);

      await client.drizzle
        .insert(sessions as never)
        .values({ id: 's1', title: 'a', createdAt: 1, updatedAt: 1 } as never)
        .onConflictDoNothing()
        .run();
      await client.drizzle
        .insert(sessions as never)
        .values({ id: 's2', title: 'b', createdAt: 2, updatedAt: 2 } as never);

      await client.drizzle.update(sessions).set({ title: 'updated' }).where(eq(sessions.id, 's1'));

      await client.drizzle.delete(sessions).where(eq(sessions.id, 's2'));

      const remaining = await client.drizzle.select().from(sessions);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.id).toBe('s1');
      expect(remaining[0]?.title).toBe('updated');
    } finally {
      await client.dispose();
    }
  });

  it('explicit .run() 透传 worker 的 { changes };隐式 await 会丢弃写结果', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);
      await client.drizzle
        .insert(sessions as never)
        .values({ id: 's1', title: 'a', createdAt: 1, updatedAt: 1 } as never);

      const hit = await client.drizzle
        .update(sessions)
        .set({ title: 'claimed' })
        .where(eq(sessions.id, 's1'))
        .run();
      expect(hit.changes).toBe(1);

      const miss = await client.drizzle
        .update(sessions)
        .set({ title: 'nope' })
        .where(eq(sessions.id, 'no-such-row'))
        .run();
      expect(miss.changes).toBe(0);

      const del = await client.drizzle.delete(sessions).where(eq(sessions.id, 's1')).run();
      expect(del.changes).toBe(1);
    } finally {
      await client.dispose();
    }
  });

  it('UPDATE ... RETURNING 回传命中行,不再固定返回 [](#3496 CAS 自愈误拦)', async () => {
    const client = await createDbClient({ useInlineWorker: true });
    try {
      await applyDrizzleProxySchema(client);
      await client.drizzle
        .insert(sessions as never)
        .values({ id: 's1', sdkSessionId: 'sdk-old', title: 'a', createdAt: 1, updatedAt: 1 } as never);

      const hit = await client.drizzle
        .update(sessions)
        .set({ sdkSessionId: null })
        .where(eq(sessions.sdkSessionId, 'sdk-old'))
        .returning({ id: sessions.id });
      expect(hit).toEqual([{ id: 's1' }]);

      const miss = await client.drizzle
        .update(sessions)
        .set({ sdkSessionId: null })
        .where(eq(sessions.sdkSessionId, 'sdk-old'))
        .returning({ id: sessions.id });
      expect(miss).toEqual([]);

      const aliased = await client.drizzle
        .update(sessions)
        .set({ title: 'renamed' })
        .where(eq(sessions.id, 's1'))
        .returning({ sessionId: sessions.id, newTitle: sessions.title });
      expect(aliased).toEqual([{ sessionId: 's1', newTitle: 'renamed' }]);

      const got = await client.drizzle
        .update(sessions)
        .set({ title: 'got' })
        .where(eq(sessions.id, 's1'))
        .returning({ sessionId: sessions.id })
        .get();
      expect(got).toEqual({ sessionId: 's1' });
    } finally {
      await client.dispose();
    }
  });
});

function applyDrizzleProxySchema(target: Database.Database): void;
function applyDrizzleProxySchema(target: Awaited<ReturnType<typeof createDbClient>>): Promise<void>;
function applyDrizzleProxySchema(
  target: Database.Database | Awaited<ReturnType<typeof createDbClient>>,
): Promise<void> | void {
  if ('prepare' in target) {
    for (const statement of DRIZZLE_PROXY_SCHEMA) target.exec(statement);
    return;
  }

  return applyDrizzleProxySchemaToClient(target);
}

async function applyDrizzleProxySchemaToClient(
  client: Awaited<ReturnType<typeof createDbClient>>,
): Promise<void> {
  for (const statement of DRIZZLE_PROXY_SCHEMA) await client.exec(statement);
}
