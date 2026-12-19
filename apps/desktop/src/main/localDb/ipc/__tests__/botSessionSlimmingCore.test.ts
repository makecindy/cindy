import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createBetterSqliteDatabase } from '../../betterSqliteFactory.js';
import { createDbClient, type DbClient } from '../../client/DbClient.js';
import { listMigrations, runMigrationReplay } from '../../migrationRunner.js';
import {
  archiveIdleBotGroupSubLanes,
  BOT_ACTIVE_PREFIX_COMPACTION_CANDIDATES_SQL,
  BOT_GROUP_IDLE_SUBLANE_CANDIDATES_SQL,
  BOT_GROUP_MAIN_ROTATION_CANDIDATES_SQL,
  compactBotActiveSessionPrefixes,
  rotateOversizedBotGroupMainLanes,
} from '../botSessionSlimmingCore.js';
import { buildDbWorkerBundle } from '../../__tests__/dbWorkerTestUtils.js';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../__tests__/sqliteVecTestUtils.js';

const tempDirs: string[] = [];
let workerBundleDir = '';
let workerScriptPath = '';

beforeAll(async () => {
  workerBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bot-slim-worker-'));
  workerScriptPath = await buildDbWorkerBundle(workerBundleDir);
}, 30_000);

afterAll(() => {
  if (workerBundleDir) fs.rmSync(workerBundleDir, { recursive: true, force: true });
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function desktopRoot(): string {
  return path.resolve(__dirname, '../../../../..');
}

async function withWorkerDb(
  useInlineWorker: boolean,
  fn: (ctx: { client: DbClient; dbPath: string }) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bot-slim-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'test.db');
  const drizzleDir = path.join(desktopRoot(), 'drizzle');

  const initDb = createBetterSqliteDatabase(dbPath);
  loadSqliteVec(initDb);
  runMigrationReplay(initDb, { drizzleDir, pending: listMigrations(drizzleDir) });
  initDb.close();

  const client = await createDbClient({
    userId: 'test-user',
    dbPath,
    drizzleDir,
    betterSqliteModulePath: require.resolve('better-sqlite3'),
    ...(useInlineWorker ? { useInlineWorker: true } : { workerScriptPath }),
  });
  try {
    await fn({ client, dbPath });
  } finally {
    await client.dispose();
  }
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('botSessionSlimmingCore', () => {
  it.each([false, true])(
    'compacts active bot pre-boundary tool results and prunes old finished subagent transcripts in chunks (inline=%s)',
    async (useInlineWorker) => {
      await withWorkerDb(useInlineWorker, async ({ client }) => {
        const day = 24 * 60 * 60 * 1000;
        const now = 30 * day;
        const boundaryAt = 18 * day;
        const oldAt = 5 * day;
        const recentPreBoundaryAt = 26 * day;
        const postBoundaryAt = 28 * day;

        await client.exec(
          `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, created_at, updated_at)
           VALUES
             ('sess-with-boundary', 'Bot A', 'active', 'bot', 'cc', 'sdk-a', ?, ?),
             ('sess-no-boundary', 'Bot B', 'active', 'bot', 'cc', 'sdk-b', ?, ?)`,
          [oldAt, now, oldAt, now],
        );
        await client.exec(
          `INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at)
           VALUES
             ('bot-a', 'Bot A', 'active', 1, 'sess-with-boundary', ?, ?),
             ('bot-b', 'Bot B', 'active', 1, 'sess-no-boundary', ?, ?)`,
          [oldAt, now, oldAt, now],
        );
        await client.exec(
          `INSERT INTO bot_session_links (id, session_id, bot_id, role, profile_version, created_at)
           VALUES
             ('bsl-a', 'sess-with-boundary', 'bot-a', 'canonical', 1, ?),
             ('bsl-b', 'sess-no-boundary', 'bot-b', 'canonical', 1, ?)`,
          [oldAt, oldAt],
        );

        const bigPayload = JSON.stringify({ output: 'x'.repeat(4096) });
        for (let i = 1; i <= 5; i += 1) {
          await client.exec(
            `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
             VALUES (?, ?, 'sess-with-boundary', 'tool_result', ?, ?)`,
            [`old-tr-${i}`, `c-old-tr-${i}`, bigPayload, oldAt + i * 1000],
          );
        }
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES
             ('old-user', 'c-old-user', 'sess-with-boundary', 'user', '"keep visible"', ?),
             ('boundary', 'c-boundary', 'sess-with-boundary', 'context_rebuild', '{}', ?),
             ('recent-tr', 'c-recent-tr', 'sess-with-boundary', 'tool_result', ?, ?),
             ('post-tr', 'c-post-tr', 'sess-with-boundary', 'tool_result', ?, ?),
             ('nobound-tr', 'c-nobound-tr', 'sess-no-boundary', 'tool_result', ?, ?)`,
          [oldAt + 500, boundaryAt, bigPayload, recentPreBoundaryAt, bigPayload, postBoundaryAt, bigPayload, oldAt + 1000],
        );

        await client.exec(
          `INSERT INTO subagent_runs (id, session_id, provider, logical_agent_id, status, title, summary, started_at, updated_at, ended_at)
           VALUES
             ('run-old-done', 'sess-with-boundary', 'claude-code', 'a1', 'completed', 'Old Run', 'Summary kept', ?, ?, ?),
             ('run-old-running', 'sess-with-boundary', 'claude-code', 'a2', 'running', 'Running', NULL, ?, ?, NULL),
             ('run-recent-done', 'sess-with-boundary', 'claude-code', 'a3', 'completed', 'Recent', 'Recent summary', ?, ?, ?)`,
          [oldAt, oldAt + 1000, oldAt + 1000, oldAt, oldAt + 1000, postBoundaryAt, postBoundaryAt + 1000, postBoundaryAt + 1000],
        );
        for (let i = 1; i <= 4; i += 1) {
          await client.exec(
            `INSERT INTO subagent_transcript_entries (run_id, event_id, revision, entry)
             VALUES ('run-old-done', ?, ?, '{"content":"old"}')`,
            [`ev-${i}`, i],
          );
        }
        await client.exec(
          `INSERT INTO subagent_transcript_entries (run_id, event_id, revision, entry)
           VALUES
             ('run-old-running', 'ev-r1', 1, '{"content":"still running"}'),
             ('run-recent-done', 'ev-n1', 1, '{"content":"recent"}')`,
        );

        const watermarks = new Map<string, number>();
        const outcomes = await compactBotActiveSessionPrefixes(
          {
            client,
            assertCurrent: () => {},
            closeSession: async () => {},
            now: () => now,
            compactionScanBatchSize: 2,
            compactionRowsBatchSize: 2,
            transcriptDeleteBatchSize: 2,
          },
          watermarks,
        );

        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          botId: 'bot-a',
          sessionId: 'sess-with-boundary',
          cutoffAt: boundaryAt,
          compactedRows: 5,
          deletedSubagentTranscriptRows: 4,
          completed: true,
        });
        expect(outcomes[0].batches).toBeGreaterThanOrEqual(3);
        expect(watermarks.get('sess-with-boundary')).toBe(boundaryAt);

        const messagesAfter = await client.query<{ id: string; content: string }>(
          'SELECT id, content FROM messages ORDER BY id ASC',
        );
        const byId = new Map(messagesAfter.map(row => [row.id, row.content]));
        for (let i = 1; i <= 5; i += 1) {
          expect(JSON.parse(byId.get(`old-tr-${i}`)!)).toMatchObject({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: Buffer.byteLength(bigPayload, 'utf8'),
            compactedAt: now,
          });
        }
        expect(byId.get('old-user')).toBe('"keep visible"');
        expect(byId.get('recent-tr')).toBe(bigPayload);
        expect(byId.get('post-tr')).toBe(bigPayload);
        expect(byId.get('nobound-tr')).toBe(bigPayload);

        const remainingRuns = await client.query<{ id: string; summary: string | null }>(
          'SELECT id, summary FROM subagent_runs ORDER BY id ASC',
        );
        expect(remainingRuns.map(r => r.id)).toEqual(['run-old-done', 'run-old-running', 'run-recent-done']);
        expect(remainingRuns[0].summary).toBe('Summary kept');

        const remainingTranscripts = await client.query<{ runId: string }>(
          'SELECT run_id AS runId FROM subagent_transcript_entries ORDER BY run_id ASC',
        );
        expect(remainingTranscripts.map(r => r.runId)).toEqual(['run-old-running', 'run-recent-done']);

        const txSpy = vi.spyOn(client, 'tx');
        const secondOutcomes = await compactBotActiveSessionPrefixes(
          {
            client,
            assertCurrent: () => {},
            closeSession: async () => {},
            now: () => now,
          },
          watermarks,
        );
        expect(secondOutcomes).toEqual([]);
        expect(txSpy).not.toHaveBeenCalled();

        const denied = await client.tx('toolResults.compactSession', {
          sessionId: 'sess-no-boundary',
          now,
          allowActive: true,
          beforeCreatedAt: boundaryAt,
        });
        expect(denied.compactedRows).toBe(0);
      });
    },
  );

  it.each([false, true])(
    'archives only eligible 14d+ idle group sub-lanes, compacts them, and rotates oversized group main lanes in place (inline=%s)',
    async (useInlineWorker) => {
      await withWorkerDb(useInlineWorker, async ({ client, dbPath }) => {
        const day = 24 * 60 * 60 * 1000;
        const now = 40 * day;
        const staleAt = 10 * day;
        const recentAt = 35 * day;

        await client.exec(
          `INSERT INTO bot_profiles (id, display_name, status, current_version, created_at, updated_at)
           VALUES ('bot-g', 'Group Bot', 'active', 1, ?, ?)`,
          [staleAt, now],
        );
        await client.exec(
          `INSERT INTO bot_groups (id, name, created_at, updated_at)
           VALUES ('grp-1', 'Test Group', ?, ?)`,
          [staleAt, now],
        );
        await client.exec(
          `INSERT INTO bot_group_plans (id, group_id, status, request_text, organizer_bot_id, organizer_name, created_at, updated_at)
           VALUES ('plan-open', 'grp-1', 'running', 'active plan', 'bot-g', 'Group Bot', ?, ?)`,
          [staleAt, now],
        );

        const lanes = [
          { id: 'lane-main', routeKey: 'group:grp-1:access:owner:1', updatedAt: staleAt, pinnedAt: null, activeTurn: null, sdk: 'sdk-main' },
          { id: 'lane-thread-idle', routeKey: 'group:grp-1:access:owner:1:thread:t1', updatedAt: staleAt, pinnedAt: null, activeTurn: null, sdk: 'sdk-t1' },
          { id: 'lane-thread-recent', routeKey: 'group:grp-1:access:owner:1:thread:t2', updatedAt: recentAt, pinnedAt: null, activeTurn: null, sdk: 'sdk-t2' },
          { id: 'lane-thread-pinned', routeKey: 'group:grp-1:access:owner:1:thread:t3', updatedAt: staleAt, pinnedAt: staleAt, activeTurn: null, sdk: 'sdk-t3' },
          { id: 'lane-thread-running', routeKey: 'group:grp-1:access:owner:1:thread:t4', updatedAt: staleAt, pinnedAt: null, activeTurn: now, sdk: 'sdk-t4' },
          { id: 'lane-plan-open', routeKey: 'group:grp-1:access:owner:1:plan:plan-open', updatedAt: staleAt, pinnedAt: null, activeTurn: null, sdk: 'sdk-p1' },
          { id: 'lane-digest-idle', routeKey: 'group:grp-1:access:owner:1:personal-digest', updatedAt: staleAt, pinnedAt: null, activeTurn: null, sdk: 'sdk-d1' },
        ];

        for (const lane of lanes) {
          await client.exec(
            `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, pinned_at, active_turn_started_at, last_activity_at, created_at, updated_at)
             VALUES (?, ?, 'active', 'bot', 'cc', ?, ?, ?, ?, ?, ?)`,
            [lane.id, lane.id, lane.sdk, lane.pinnedAt, lane.activeTurn, lane.updatedAt, staleAt, lane.updatedAt],
          );
          await client.exec(
            `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, profile_version, created_at)
             VALUES (?, ?, 'bot-g', 'group', ?, 1, ?)`,
            [`bsl-${lane.id}`, lane.id, lane.routeKey, staleAt],
          );
        }

        const bigPayload = JSON.stringify({ output: 'z'.repeat(2048) });
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES
             ('t1-u1', 'c-t1-u1', 'lane-thread-idle', 'user', '"hello"', ?),
             ('t1-tr1', 'c-t1-tr1', 'lane-thread-idle', 'tool_result', ?, ?)`,
          [staleAt, bigPayload, staleAt + 100],
        );

        for (let i = 1; i <= 4; i += 1) {
          await client.exec(
            `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
             VALUES (?, ?, 'lane-main', ?, ?, ?)`,
            [`m-main-${i}`, `c-main-${i}`, i % 2 === 1 ? 'user' : 'assistant', `"turn ${i}"`, staleAt + i * 1000],
          );
        }

        const closeSession = vi.fn(async () => {});
        const patched: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
        const archived = await archiveIdleBotGroupSubLanes({
          client,
          assertCurrent: () => {},
          closeSession,
          onSessionPatched: (sessionId, patch) => {
            patched.push({ sessionId, patch });
          },
          now: () => now,
        });

        expect(archived.map(item => item.sessionId).sort()).toEqual(['lane-digest-idle', 'lane-thread-idle']);
        const threadArchive = archived.find(item => item.sessionId === 'lane-thread-idle');
        expect(threadArchive?.compactedRows).toBe(1);
        expect(patched.some(p => p.sessionId === 'lane-thread-idle' && p.patch.status === 'archived')).toBe(true);

        const statuses = await client.query<{ id: string; status: string; linkArchivedAt: number | null }>(
          `SELECT s.id, s.status, l.archived_at AS linkArchivedAt
             FROM sessions s
             INNER JOIN bot_session_links l ON l.session_id = s.id
            ORDER BY s.id ASC`,
        );
        const statusMap = new Map(statuses.map(r => [r.id, r]));
        expect(statusMap.get('lane-thread-idle')?.status).toBe('archived');
        expect(statusMap.get('lane-thread-idle')?.linkArchivedAt).not.toBeNull();
        expect(statusMap.get('lane-digest-idle')?.status).toBe('archived');
        expect(statusMap.get('lane-main')?.status).toBe('active');
        expect(statusMap.get('lane-thread-recent')?.status).toBe('active');
        expect(statusMap.get('lane-thread-pinned')?.status).toBe('active');
        expect(statusMap.get('lane-thread-running')?.status).toBe('active');
        expect(statusMap.get('lane-plan-open')?.status).toBe('active');

        const compactedRow = await client.queryOne<{ content: string }>(
          "SELECT content FROM messages WHERE id = 't1-tr1'",
        );
        expect(JSON.parse(compactedRow!.content)).toMatchObject({
          type: 'tool_result_compacted',
          version: 1,
        });

        const rotated = await rotateOversizedBotGroupMainLanes({
          client,
          assertCurrent: () => {},
          closeSession,
          onSessionPatched: (sessionId, patch) => {
            patched.push({ sessionId, patch });
          },
          now: () => now,
          groupMainPolicy: {
            softMessages: 3,
            hardMessages: 100,
            softBytes: 10_000_000,
            hardBytes: 20_000_000,
            maxAgeMs: 14 * day,
            ageMinMessages: 30,
            idleMs: 1_000,
          },
        });
        expect(rotated).toHaveLength(1);
        expect(rotated[0]).toMatchObject({
          botId: 'bot-g',
          sessionId: 'lane-main',
          previousSdkSessionId: 'sdk-main',
          reason: 'soft-messages',
        });

        const mainAfter = await client.queryOne<{ status: string; sdkSessionId: string | null }>(
          "SELECT status, sdk_session_id AS sdkSessionId FROM sessions WHERE id = 'lane-main'",
        );
        expect(mainAfter).toEqual({ status: 'active', sdkSessionId: null });

        const checkDb = createBetterSqliteDatabase(dbPath, { readonly: true });
        try {
          const mainPlan = (checkDb.prepare(`EXPLAIN QUERY PLAN ${BOT_GROUP_MAIN_ROTATION_CANDIDATES_SQL}`).all() as Array<{ detail: string }>).map(r => r.detail).join('\n');
          const idlePlan = (checkDb.prepare(`EXPLAIN QUERY PLAN ${BOT_GROUP_IDLE_SUBLANE_CANDIDATES_SQL}`).all(now - 14 * day, 20) as Array<{ detail: string }>).map(r => r.detail).join('\n');
          const prefixPlan = (checkDb.prepare(`EXPLAIN QUERY PLAN ${BOT_ACTIVE_PREFIX_COMPACTION_CANDIDATES_SQL}`).all() as Array<{ detail: string }>).map(r => r.detail).join('\n');
          expect(mainPlan).not.toMatch(/\bmessages\b/i);
          expect(idlePlan).not.toMatch(/\bmessages\b/i);
          expect(prefixPlan).toMatch(/idx_messages_session_boundary/i);
        } finally {
          checkDb.close();
        }
      });
    },
  );

  it.each([false, true])(
    'preserves visible history tool artifacts during active prefix compaction while compacting plain results (inline=%s)',
    async (useInlineWorker) => {
      await withWorkerDb(useInlineWorker, async ({ client }) => {
        const day = 24 * 60 * 60 * 1000;
        const now = 30 * day;
        const boundaryAt = 18 * day;
        const oldAt = 5 * day;

        await client.exec(
          `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, created_at, updated_at)
           VALUES ('sess-visible', 'Bot Visible', 'active', 'bot', 'cc', 'sdk-v', ?, ?)`,
          [oldAt, now],
        );
        await client.exec(
          `INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at)
           VALUES ('bot-v', 'Bot Visible', 'active', 1, 'sess-visible', ?, ?)`,
          [oldAt, now],
        );
        await client.exec(
          `INSERT INTO bot_session_links (id, session_id, bot_id, role, profile_version, created_at)
           VALUES ('bsl-v', 'sess-visible', 'bot-v', 'canonical', 1, ?)`,
          [oldAt],
        );

        const plainBig = JSON.stringify({ output: 'p'.repeat(4096) });
        const visibleRows: Array<{ id: string; content: string; agentMeta?: string }> = [
          {
            id: 'vis-card-wrapped',
            content: JSON.stringify(JSON.stringify({ ok: true, result: { xdt_card_id: 'card-1', detail: 'x'.repeat(2048) } })),
          },
          {
            id: 'vis-card-escaped',
            content: '{"\\u0078dt_anchor_card_id":"anchor-1","pad":"' + 'a'.repeat(1024) + '"}',
          },
          {
            id: 'vis-media-url',
            content: JSON.stringify({ xdt_image_url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png', pad: 'b'.repeat(1024) }),
          },
          {
            id: 'vis-bare-media',
            content: JSON.stringify('cindy-media://blobs/' + 'b'.repeat(64) + '.png'),
          },
          {
            id: 'vis-file-uri',
            content: JSON.stringify('Exported report: xdt-file:///tmp/report.pdf ' + 'c'.repeat(1024)),
          },
          {
            id: 'vis-nested-file-uri',
            content: JSON.stringify({ ok: true, result: { note: 'Saved xdt-file:///tmp/nested-report.pdf', pad: 'n'.repeat(1024) } }),
          },
          {
            id: 'vis-process-media',
            content: JSON.stringify({
              _xdt_render_image: false,
              cindy_process_media: [{ kind: 'image', url: 'https://example.invalid/out.png' }],
              pad: 'd'.repeat(1024),
            }),
          },
          {
            id: 'vis-failed-gen',
            content: JSON.stringify({ kind: 'generation', native_image_delivery: { state: 'failed', reason: 'timeout' }, pad: 'e'.repeat(1024) }),
          },
          {
            id: 'vis-wakeup-receipt',
            content: JSON.stringify({ ok: true, target_session_id: 'peer-1', wake_kind: 'message', pad: 'f'.repeat(1024) }),
          },
          {
            id: 'vis-orca-worker-receipt',
            content: JSON.stringify({
              ok: false,
              data: {
                results: [{ status: 'created', initial_task_state: 'delivered', worker_session_id: 'worker-sess-1' }],
              },
              pad: 'g'.repeat(1024),
            }),
          },
          {
            id: 'vis-orca-pending-batch',
            content: JSON.stringify({
              ok: true,
              status: 'in_progress',
              batch_id: 'batch-1',
              pad: 'b'.repeat(1024),
            }),
          },
          {
            id: 'vis-orca-error-envelope',
            content: JSON.stringify(
              '<tool_use_error>'
                + JSON.stringify({
                  ok: false,
                  data: {
                    results: [{ status: 'created', initial_task_state: 'queued', worker_session_id: 'worker-sess-2' }],
                  },
                  pad: 'e'.repeat(1024),
                })
                + '</tool_use_error>',
            ),
          },
          {
            id: 'vis-mcp-text-double-encoded',
            content: JSON.stringify(
              JSON.stringify({
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: true,
                      worker_session_id: 'worker-sess-3',
                      pad: 'm'.repeat(1024),
                    }),
                  },
                ],
              }),
            ),
          },
          {
            id: 'vis-reply-access-prompt',
            content: JSON.stringify({
              ok: false,
              data: { reply_access_prompt: true, reply_access: 'remote_control_off', target_device_id: 'dev-1' },
              pad: 'h'.repeat(1024),
            }),
          },
          {
            id: 'vis-large-array-nested-file',
            content: JSON.stringify({
              note: 'Saved xdt-file:///tmp/large-report.pdf',
              values: Array.from({ length: 2200 }, (_, index) => index),
            }),
          },
          {
            id: 'vis-mcp-image-block',
            content: JSON.stringify(JSON.stringify({ content: [{ type: 'image', data: 'iVBORw0KGgo=' }] })),
          },
          {
            id: 'vis-mcp-app-meta',
            content: plainBig,
            agentMeta: JSON.stringify({ mcpApp: { appId: 'app-1' } }),
          },
        ];

        for (let i = 0; i < visibleRows.length; i += 1) {
          const item = visibleRows[i];
          await client.exec(
            `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
             VALUES (?, ?, 'sess-visible', 'tool_result', ?, ?, ?)`,
            [item.id, `c-${item.id}`, item.content, item.agentMeta ?? null, oldAt + (i + 1) * 1000],
          );
        }
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES
             ('plain-1', 'c-plain-1', 'sess-visible', 'tool_result', ?, ?),
             ('plain-2', 'c-plain-2', 'sess-visible', 'tool_result', ?, ?),
             ('boundary-v', 'c-boundary-v', 'sess-visible', 'context_rebuild', '{}', ?)`,
          [plainBig, oldAt + 20_000, plainBig, oldAt + 21_000, boundaryAt],
        );

        const watermarks = new Map<string, number>();
        const outcomes = await compactBotActiveSessionPrefixes(
          {
            client,
            assertCurrent: () => {},
            closeSession: async () => {},
            now: () => now,
            compactionScanBatchSize: 3,
            compactionRowsBatchSize: 2,
          },
          watermarks,
        );

        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]).toMatchObject({
          sessionId: 'sess-visible',
          compactedRows: 2,
          completed: true,
        });
        expect(watermarks.get('sess-visible')).toBe(boundaryAt);

        const rowsAfter = await client.query<{ id: string; content: string }>(
          "SELECT id, content FROM messages WHERE session_id = 'sess-visible'",
        );
        const byId = new Map(rowsAfter.map(r => [r.id, r.content]));
        for (const item of visibleRows) {
          expect(byId.get(item.id)).toBe(item.content);
        }
        expect(JSON.parse(byId.get('plain-1')!)).toMatchObject({ type: 'tool_result_compacted', version: 1 });
        expect(JSON.parse(byId.get('plain-2')!)).toMatchObject({ type: 'tool_result_compacted', version: 1 });
      });
    },
  );

  it.each([false, true])(
    'skips server-backed plan/talk lanes without starving thread lanes and archives only terminal local plans (inline=%s)',
    async (useInlineWorker) => {
      await withWorkerDb(useInlineWorker, async ({ client }) => {
        const day = 24 * 60 * 60 * 1000;
        const now = 40 * day;
        const staleAt = 10 * day;

        await client.exec(
          `INSERT INTO bot_profiles (id, display_name, status, current_version, created_at, updated_at)
           VALUES ('bot-p', 'Plan Bot', 'active', 1, ?, ?)`,
          [staleAt, now],
        );
        await client.exec(
          `INSERT INTO bot_groups (id, name, created_at, updated_at)
           VALUES
             ('grp-a', 'Group A', ?, ?),
             ('grp-b', 'Group B', ?, ?)`,
          [staleAt, now, staleAt, now],
        );
        await client.exec(
          `INSERT INTO bot_group_plans (id, group_id, status, request_text, organizer_bot_id, organizer_name, created_at, updated_at)
           VALUES
             ('local-done', 'grp-a', 'done', 'finished local plan', 'bot-p', 'Plan Bot', ?, ?),
             ('local-waiting', 'grp-a', 'waiting', 'waiting local plan', 'bot-p', 'Plan Bot', ?, ?),
             ('other-group-done', 'grp-b', 'done', 'done in grp-b', 'bot-p', 'Plan Bot', ?, ?)`,
          [staleAt, now, staleAt, now, staleAt, now],
        );

        const lanes: Array<{ id: string; routeKey: string; updatedAt: number }> = [];
        for (let i = 0; i < 22; i += 1) {
          lanes.push({
            id: `srv-plan-${i}`,
            routeKey: `group:grp-a:access:owner:1:plan:srv-${i}`,
            updatedAt: staleAt + i * 1000,
          });
        }
        for (let i = 0; i < 22; i += 1) {
          lanes.push({
            id: `local-missing-${i}`,
            routeKey: `group:grp-a:plan:missing-row-${i}`,
            updatedAt: staleAt + 25_000 + i * 100,
          });
        }
        lanes.push(
          { id: 'srv-talk-1', routeKey: 'group:grp-a:access:owner:1:talk:talk-1', updatedAt: staleAt + 30_000 },
          { id: 'local-plan-missing', routeKey: 'group:grp-a:plan:missing-row', updatedAt: staleAt + 31_000 },
          { id: 'local-plan-wrong-group', routeKey: 'group:grp-a:plan:other-group-done', updatedAt: staleAt + 32_000 },
          { id: 'local-plan-waiting', routeKey: 'group:grp-a:plan:local-waiting', updatedAt: staleAt + 33_000 },
          { id: 'local-plan-done', routeKey: 'group:grp-a:plan:local-done', updatedAt: staleAt + 34_000 },
          { id: 'thread-after-plans', routeKey: 'group:grp-a:access:owner:1:thread:t-starve', updatedAt: staleAt + 35_000 },
        );

        for (const lane of lanes) {
          await client.exec(
            `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, last_activity_at, created_at, updated_at)
             VALUES (?, ?, 'active', 'bot', 'cc', ?, ?, ?, ?)`,
            [lane.id, lane.id, `sdk-${lane.id}`, lane.updatedAt, staleAt, lane.updatedAt],
          );
          await client.exec(
            `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, profile_version, created_at)
             VALUES (?, ?, 'bot-p', 'group', ?, 1, ?)`,
            [`bsl-${lane.id}`, lane.id, lane.routeKey, staleAt],
          );
        }

        const closeSession = vi.fn(async () => {});
        const archived = await archiveIdleBotGroupSubLanes({
          client,
          assertCurrent: () => {},
          closeSession,
          now: () => now,
        });

        expect(archived.map(item => item.sessionId).sort()).toEqual(['local-plan-done', 'thread-after-plans']);
        expect(closeSession).toHaveBeenCalledTimes(2);

        const rows = await client.query<{ id: string; status: string }>(
          `SELECT id, status FROM sessions WHERE id IN (
            'srv-plan-0', 'srv-talk-1', 'local-plan-missing', 'local-plan-wrong-group', 'local-plan-waiting', 'local-plan-done', 'thread-after-plans'
          )`,
        );
        const statusById = new Map(rows.map(r => [r.id, r.status]));
        expect(statusById.get('srv-plan-0')).toBe('active');
        expect(statusById.get('srv-talk-1')).toBe('active');
        expect(statusById.get('local-plan-missing')).toBe('active');
        expect(statusById.get('local-plan-wrong-group')).toBe('active');
        expect(statusById.get('local-plan-waiting')).toBe('active');
        expect(statusById.get('local-plan-done')).toBe('archived');
        expect(statusById.get('thread-after-plans')).toBe('archived');

        await expect(
          client.tx('sessions.setTerminalStatus', {
            sessionId: 'srv-plan-0',
            status: 'archived',
            botGroupIdleCutoff: now - 14 * day,
          }),
        ).rejects.toThrow();
        await expect(
          client.tx('sessions.setTerminalStatus', {
            sessionId: 'srv-talk-1',
            status: 'archived',
            botGroupIdleCutoff: now - 14 * day,
          }),
        ).rejects.toThrow();
      });
    },
  );

  it.each([false, true])(
    'restores persisted input queues before idle sub-lane archival and fails closed when restoration fails (inline=%s)',
    async (useInlineWorker) => {
      await withWorkerDb(useInlineWorker, async ({ client }) => {
        const day = 24 * 60 * 60 * 1000;
        const now = 40 * day;
        const staleAt = 10 * day;

        await client.exec(
          `INSERT INTO bot_profiles (id, display_name, status, current_version, created_at, updated_at)
           VALUES ('bot-q', 'Queue Bot', 'active', 1, ?, ?)`,
          [staleAt, now],
        );

        const lanes = [
          { id: 'lane-persisted-queue', routeKey: 'group:grp-q:access:owner:1:thread:t-q1' },
          { id: 'lane-restore-false', routeKey: 'group:grp-q:access:owner:1:thread:t-q2' },
          { id: 'lane-restore-throws', routeKey: 'group:grp-q:access:owner:1:thread:t-q3' },
          { id: 'lane-input-during-draft', routeKey: 'group:grp-q:access:owner:1:thread:t-q4' },
          { id: 'lane-empty-queue', routeKey: 'group:grp-q:access:owner:1:thread:t-q5' },
        ];
        for (let i = 0; i < lanes.length; i += 1) {
          const lane = lanes[i];
          await client.exec(
            `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, last_activity_at, created_at, updated_at)
             VALUES (?, ?, 'active', 'bot', 'cc', ?, ?, ?, ?)`,
            [lane.id, lane.id, `sdk-${lane.id}`, staleAt + i * 1000, staleAt, staleAt + i * 1000],
          );
          await client.exec(
            `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, profile_version, created_at)
             VALUES (?, ?, 'bot-q', 'group', ?, 1, ?)`,
            [`bsl-${lane.id}`, lane.id, lane.routeKey, staleAt],
          );
        }

        const pendingInMemory = new Set<string>();
        const restoreOrder: string[] = [];
        let draftCheckCount = 0;
        const closeSession = vi.fn(async () => {});
        const archived = await archiveIdleBotGroupSubLanes({
          client,
          assertCurrent: () => {},
          closeSession,
          now: () => now,
          hasDraft: async (sessionId) => {
            if (sessionId === 'lane-input-during-draft') {
              draftCheckCount += 1;
              if (draftCheckCount === 2) {
                pendingInMemory.add(sessionId);
              }
            }
            return false;
          },
          ensureQueueRestored: async (sessionId) => {
            restoreOrder.push(sessionId);
            if (sessionId === 'lane-persisted-queue') {
              pendingInMemory.add(sessionId);
              return true;
            }
            if (sessionId === 'lane-restore-false') return false;
            if (sessionId === 'lane-restore-throws') throw new Error('restore boom');
            return true;
          },
          hasPendingInput: (sessionId) => pendingInMemory.has(sessionId),
        });

        expect(restoreOrder).toEqual([
          'lane-persisted-queue',
          'lane-restore-false',
          'lane-restore-throws',
          'lane-input-during-draft',
          'lane-empty-queue',
        ]);
        expect(archived.map(item => item.sessionId)).toEqual(['lane-empty-queue']);
        expect(closeSession).toHaveBeenCalledTimes(1);
        expect(closeSession).toHaveBeenCalledWith('lane-empty-queue');
      });
    },
  );
});
