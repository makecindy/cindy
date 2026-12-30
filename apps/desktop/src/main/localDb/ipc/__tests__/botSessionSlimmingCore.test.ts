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
  maintainBotSessionsSlimming,
  rotateOversizedBotGroupMainLanes,
  type BotActivePrefixCompactionWatermark,
} from '../botSessionSlimmingCore.js';
import { readShownCardClientIds } from '../../../git-context/shownCards.js';
import { createAgentHandoffPendingRegistry } from '../../../maker-ipc/agentHandoff.js';
import { BOT_CONTEXT_BOUNDARIES_CTE_SQL } from '../../worker/opHandlers/toolResultCompactionTx.js';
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

        const bigPayload = JSON.stringify({ output: 'x'.repeat(9 * 1024) });
        const image = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
        const visible = JSON.stringify({ ok: true, result: { xdt_image_urls: [image] }, log: bigPayload })
          .replace('image', 'im\\u0061ge').replaceAll('/', '\\/');
        const hidden = JSON.stringify({ ok: true, result: { xdt_image_url: image, _xdt_render_image: false }, log: bigPayload });
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES
             ('image', 'c-image', 'sess-with-boundary', 'tool_result', ?, ?),
             ('hidden', 'c-hidden', 'sess-with-boundary', 'tool_result', ?, ?)`,
          [visible, oldAt, hidden, oldAt],
        );
        const smallPayload = JSON.stringify({ output: 'small-kept' });
        const richCardPayload = JSON.stringify({
          ok: true,
          xdt_image_url: 'cindy-media://blobs/abc123',
          xdt_card_id: 'card-42',
          verboseLog: 'y'.repeat(12 * 1024),
        });
        const richUnshrinkablePayload = `xdt_image_url: cindy-media://blobs/raw ${'z'.repeat(9 * 1024)}`;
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
             ('old-tr-small', 'c-old-tr-small', 'sess-with-boundary', 'tool_result', ?, ?),
             ('old-tr-rich-card', 'c-old-tr-rich-card', 'sess-with-boundary', 'tool_result', ?, ?),
             ('old-tr-rich-raw', 'c-old-tr-rich-raw', 'sess-with-boundary', 'tool_result', ?, ?)`,
          [smallPayload, oldAt + 6000, richCardPayload, oldAt + 7000, richUnshrinkablePayload, oldAt + 8000],
        );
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
          compactedRows: 7,
          originalBytes: 5 * Buffer.byteLength(bigPayload) + Buffer.byteLength(richCardPayload) + Buffer.byteLength(hidden),
          deletedSubagentTranscriptRows: 4,
          completed: true,
        });
        expect(outcomes[0].batches).toBeGreaterThanOrEqual(3);
        expect(watermarks.get('sess-with-boundary')).toBe(boundaryAt);

        const messagesAfter = await client.query<{ id: string; content: string }>(
          'SELECT id, content FROM messages ORDER BY id ASC',
        );
        const byId = new Map(messagesAfter.map(row => [row.id, row.content]));
        expect(byId.get('image')).toBe(visible);
        expect(JSON.parse(byId.get('hidden')!)).toMatchObject({ _xdt_render_image: false, truncated: true });
        for (let i = 1; i <= 5; i += 1) {
          expect(JSON.parse(byId.get(`old-tr-${i}`)!)).toMatchObject({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: Buffer.byteLength(bigPayload, 'utf8'),
            compactedAt: now,
          });
        }
        expect(byId.get('old-tr-small')).toBe(smallPayload);
        const projectedCard = JSON.parse(byId.get('old-tr-rich-card')!) as Record<string, unknown>;
        expect(projectedCard.xdt_image_url).toBe('cindy-media://blobs/abc123');
        expect(projectedCard.xdt_card_id).toBe('card-42');
        expect(Buffer.byteLength(byId.get('old-tr-rich-card')!, 'utf8')).toBeLessThan(Buffer.byteLength(richCardPayload, 'utf8'));
        expect(byId.get('old-tr-rich-raw')).toBe(richUnshrinkablePayload);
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
        const richPadding = '图'.repeat(3000);
        const archivedImageUrl = `cindy-media://blobs/${'1'.repeat(64)}.png`;
        const archivedVideoUrl = `cindy-media://blobs/${'2'.repeat(64)}.mp4`;
        const archivedAudioUrl = `cindy-media://blobs/${'3'.repeat(64)}.mp3`;
        const richImagePayload = JSON.stringify({ ok: true, xdt_image_urls: [archivedImageUrl], output: richPadding });
        const richVideoPayload = JSON.stringify({ ok: true, xdt_video_urls: [archivedVideoUrl], output: richPadding });
        const richAudioPayload = JSON.stringify({ ok: true, xdt_audio_urls: [archivedAudioUrl], output: richPadding });
        const richCardPayload = JSON.stringify({ ok: true, xdt_card_id: 'bot-card-1', output: richPadding });
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES
             ('t1-u1', 'c-t1-u1', 'lane-thread-idle', 'user', '"hello"', ?),
             ('t1-tr1', 'c-t1-tr1', 'lane-thread-idle', 'tool_result', ?, ?),
             ('t1-img', 'c-t1-img', 'lane-thread-idle', 'tool_result', ?, ?),
             ('t1-vid', 'c-t1-vid', 'lane-thread-idle', 'tool_result', ?, ?),
             ('t1-aud', 'c-t1-aud', 'lane-thread-idle', 'tool_result', ?, ?),
             ('t1-crd', 'c-t1-crd', 'lane-thread-idle', 'tool_result', ?, ?)`,
          [
            staleAt,
            bigPayload, staleAt + 100,
            richImagePayload, staleAt + 200,
            richVideoPayload, staleAt + 300,
            richAudioPayload, staleAt + 400,
            richCardPayload, staleAt + 500,
          ],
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
        expect(threadArchive?.compactedRows).toBe(5);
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

        const compactedRows = await client.query<{ id: string; content: string }>(
          "SELECT id, content FROM messages WHERE session_id = 'lane-thread-idle' AND role = 'tool_result'",
        );
        const compactedById = new Map(compactedRows.map((row) => [row.id, row.content]));
        expect(JSON.parse(compactedById.get('t1-tr1')!)).toMatchObject({
          type: 'tool_result_compacted',
          version: 1,
        });
        expect(JSON.parse(compactedById.get('t1-img')!)).toMatchObject({
          ok: true,
          truncated: true,
          xdt_image_urls: [archivedImageUrl],
        });
        expect(JSON.parse(compactedById.get('t1-vid')!)).toMatchObject({
          ok: true,
          truncated: true,
          xdt_video_urls: [archivedVideoUrl],
        });
        expect(JSON.parse(compactedById.get('t1-aud')!)).toMatchObject({
          ok: true,
          truncated: true,
          xdt_audio_urls: [archivedAudioUrl],
        });
        expect(JSON.parse(compactedById.get('t1-crd')!)).toMatchObject({
          ok: true,
          truncated: true,
          xdt_card_id: 'bot-card-1',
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
          const ctePlan = (checkDb.prepare(`EXPLAIN QUERY PLAN ${BOT_CONTEXT_BOUNDARIES_CTE_SQL} SELECT * FROM bot_boundaries`).all() as Array<{ detail: string }>).map(r => r.detail).join('\n');
          expect(mainPlan).not.toMatch(/\bmessages\b/i);
          expect(idlePlan).not.toMatch(/\bmessages\b/i);
          expect(prefixPlan).toMatch(/idx_messages_session_boundary/i);
          expect(ctePlan).toMatch(/idx_messages_session_boundary/i);
        } finally {
          checkDb.close();
        }
      });
    },
  );

  it.each(['confirmed', 'saved without a reply'])('forgets which cards a companion task shows once compaction rewrites its results (%s)', async outcome => {
    await withWorkerDb(true, async ({ client }) => {
      const now = 30 * 24 * 60 * 60 * 1000;
      const nested = JSON.stringify({ ok: true, result: { xdt_card_id: 'card-nested' }, log: 'x'.repeat(9 * 1024) });
      await client.exec(`INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
        VALUES ('companion', 'Bot', 'active', 'bot', 'cc', 1, 1)`);
      await client.exec("INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at) VALUES ('bot', 'Bot', 'active', 1, 'companion', 1, 1)");
      await client.exec("INSERT INTO bot_session_links (id, session_id, bot_id, role, profile_version, created_at) VALUES ('link', 'companion', 'bot', 'canonical', 1, 1)");
      await client.exec(`INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES
        ('nested', 'nested', 'companion', 'tool_result', ?, 100), ('boundary', 'boundary', 'companion', 'context_rebuild', '{}', 200)`, [nested]);
      const shown = () => readShownCardClientIds(client, 'companion', null, () => true);
      expect(await shown()).toEqual(new Map());

      const send = client.tx.bind(client) as (...args: unknown[]) => Promise<unknown>;
      if (outcome === 'saved without a reply') vi.spyOn(client, 'tx').mockImplementationOnce((async (...args: unknown[]) => {
        await send(...args);
        throw new Error('reply lost');
      }) as never);
      await compactBotActiveSessionPrefixes({ client, assertCurrent: () => {}, closeSession: async () => {}, now: () => now }).catch(() => undefined);
      expect(await shown()).toEqual(new Map([['card-nested', new Set(['nested'])]]));
    });
  });

  it('resumes incomplete active prefix compaction across sweeps instead of restarting at row 1', async () => {
    await withWorkerDb(false, async ({ client }) => {
      const day = 24 * 60 * 60 * 1000;
      const now = 30 * day;
      const boundaryAt = 18 * day;
      const oldAt = 5 * day;
      const bigPayload = JSON.stringify({ output: 'x'.repeat(9 * 1024) });

      await client.exec(
        `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, created_at, updated_at)
         VALUES ('sess-long', 'Long Bot', 'active', 'bot', 'cc', 'sdk-long', ?, ?)`,
        [oldAt, now],
      );
      await client.exec(
        `INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at)
         VALUES ('bot-long', 'Long Bot', 'active', 1, 'sess-long', ?, ?)`,
        [oldAt, now],
      );
      await client.exec(
        `INSERT INTO bot_session_links (id, session_id, bot_id, role, profile_version, created_at)
         VALUES ('bsl-long', 'sess-long', 'bot-long', 'canonical', 1, ?)`,
        [oldAt],
      );
      for (let i = 1; i <= 10; i += 1) {
        await client.exec(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES (?, ?, 'sess-long', 'user', '"filler"', ?)`,
          [`filler-${i}`, `c-filler-${i}`, oldAt + i * 1000],
        );
      }
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES
           ('late-tr', 'c-late-tr', 'sess-long', 'tool_result', ?, ?),
           ('ctx-long', 'c-ctx-long', 'sess-long', 'context_rebuild', '{}', ?)`,
        [bigPayload, oldAt + 11_000, boundaryAt],
      );

      const watermarks = new Map<string, BotActivePrefixCompactionWatermark>();
      const ports = {
        client,
        assertCurrent: () => {},
        closeSession: async () => {},
        now: () => now,
        maxCompactionBatchesPerSession: 2,
        compactionScanBatchSize: 3,
        compactionRowsBatchSize: 2,
      };

      const sweep1 = await compactBotActiveSessionPrefixes(ports, watermarks);
      expect(sweep1[0]).toMatchObject({ compactedRows: 0, batches: 2, completed: false });
      expect(typeof watermarks.get('sess-long')).toBe('object');

      const sweep2 = await compactBotActiveSessionPrefixes(ports, watermarks);
      expect(sweep2[0]).toMatchObject({ compactedRows: 1, completed: true });
      expect(watermarks.get('sess-long')).toBe(boundaryAt);

      const compacted = await client.queryOne<{ content: string }>("SELECT content FROM messages WHERE id = 'late-tr'");
      expect(JSON.parse(compacted!.content)).toMatchObject({ type: 'tool_result_compacted', version: 1 });
    });
  });

  it('preserves process media, file links, standalone media refs, and wake cards in the inline worker', async () => {
    await withWorkerDb(false, async ({ client }) => {
      const day = 24 * 60 * 60 * 1000;
      const now = 30 * day;
      const boundaryAt = 18 * day;
      const oldAt = 5 * day;
      const pad = 'y'.repeat(10 * 1024);
      const hashA = 'a'.repeat(64);
      const hashB = 'b'.repeat(64);
      const processMedia = JSON.stringify({
        ok: true,
        cindy_process_media: [{ kind: 'image', url: `cindy-media://blobs/${hashA}.png` }],
        log: pad,
      });
      const fileLink = JSON.stringify({ ok: true, text: `saved xdt-file:///tmp/out.pdf ${pad}` });
      const standaloneMedia = JSON.stringify({ ok: true, model: `cindy-media://blobs/${hashB}.glb`, log: pad });
      const wakeCard = JSON.stringify({ ok: true, target_session_id: 's-target', wake_kind: 'notify', log: pad });
      const projectableImage = JSON.stringify({
        ok: true,
        xdt_image_url: `cindy-media://blobs/${hashA}.png`,
        log: pad,
      });

      await client.exec(
        `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, created_at, updated_at)
         VALUES ('sess-rich', 'Rich Bot', 'active', 'bot', 'cc', 'sdk-rich', ?, ?)`,
        [oldAt, now],
      );
      await client.exec(
        `INSERT INTO bot_profiles (id, display_name, status, current_version, canonical_session_id, created_at, updated_at)
         VALUES ('bot-rich', 'Rich Bot', 'active', 1, 'sess-rich', ?, ?)`,
        [oldAt, now],
      );
      await client.exec(
        `INSERT INTO bot_session_links (id, session_id, bot_id, role, profile_version, created_at)
         VALUES ('bsl-rich', 'sess-rich', 'bot-rich', 'canonical', 1, ?)`,
        [oldAt],
      );
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES
           ('tr-pm', 'c-pm', 'sess-rich', 'tool_result', ?, ?),
           ('tr-file', 'c-file', 'sess-rich', 'tool_result', ?, ?),
           ('tr-media', 'c-media', 'sess-rich', 'tool_result', ?, ?),
           ('tr-wake', 'c-wake', 'sess-rich', 'tool_result', ?, ?),
           ('tr-img', 'c-img', 'sess-rich', 'tool_result', ?, ?),
           ('ctx-rich', 'c-ctx', 'sess-rich', 'context_rebuild', '{}', ?)`,
        [processMedia, oldAt + 1000, fileLink, oldAt + 2000, standaloneMedia, oldAt + 3000, wakeCard, oldAt + 4000, projectableImage, oldAt + 5000, boundaryAt],
      );

      const results = await compactBotActiveSessionPrefixes({
        client,
        assertCurrent: () => {},
        closeSession: async () => {},
        now: () => now,
      });
      expect(results).toHaveLength(1);
      expect(results[0]?.compactedRows).toBe(1);

      const rows = await client.query<{ id: string; content: string }>(
        "SELECT id, content FROM messages WHERE session_id = 'sess-rich' AND role = 'tool_result' ORDER BY created_at ASC",
      );
      const byId = new Map(rows.map(row => [row.id, row.content]));
      expect(byId.get('tr-pm')).toBe(processMedia);
      expect(byId.get('tr-file')).toBe(fileLink);
      expect(byId.get('tr-media')).toBe(standaloneMedia);
      expect(byId.get('tr-wake')).toBe(wakeCard);
      const projected = JSON.parse(byId.get('tr-img')!);
      expect(projected.xdt_image_url).toBe(`cindy-media://blobs/${hashA}.png`);
      expect(projected.truncated).toBe(true);
    });
  });

  it.each([
    [null, null],
    ['SQLITE_BUSY', 'SQLITE_BUSY'],
    ['SQLITE_BUSY: private-detail', 'UNKNOWN'],
  ] as const)('publishes the rotation handoff for the first group message (lookup error=%s)', async (code, expectedCode) => {
    await withWorkerDb(false, async ({ client }) => {
      const staleAt = 1_000;
      const now = 50_000;
      await client.exec(
        `INSERT INTO bot_profiles (id, display_name, status, current_version, created_at, updated_at)
         VALUES ('bot-main', 'Group Bot', 'active', 1, ?, ?)`,
        [staleAt, now],
      );
      await client.exec(
        `INSERT INTO sessions (id, title, status, source, agent_kind, sdk_session_id, created_at, updated_at, last_activity_at)
         VALUES ('lane-main', 'Group Bot', 'active', 'bot', 'cc', 'sdk-main', ?, ?, ?)`,
        [staleAt, staleAt + 3000, staleAt + 3000],
      );
      await client.exec(
        `INSERT INTO bot_session_links (id, session_id, bot_id, role, route_key, profile_version, created_at)
         VALUES ('bsl-main', 'lane-main', 'bot-main', 'group', 'group:grp:access:owner:1', 1, ?)`,
        [staleAt],
      );
      await client.exec(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES
           ('m1', 'c1', 'lane-main', 'user', 'remember the blue folder', ?),
           ('m2', 'c2', 'lane-main', 'assistant', 'noted', ?),
           ('m3', 'c3', 'lane-main', 'user', 'continue', ?),
           ('m4', 'c4', 'lane-main', 'assistant', 'ok', ?)`,
        [staleAt + 1000, staleAt + 2000, staleAt + 2500, staleAt + 3000],
      );
      const pendingHandoff = createAgentHandoffPendingRegistry(async (sessionId) => {
        const row = await client.queryOne<{ content: string }>(
          `SELECT content FROM messages
            WHERE session_id = ? AND role = 'context_rebuild'
            ORDER BY created_at DESC, rowid DESC LIMIT 1`,
          [sessionId],
        );
        if (!row) return null;
        const parsed = JSON.parse(row.content) as { handoff?: unknown; consumed?: unknown };
        return parsed.consumed === false && typeof parsed.handoff === 'string' ? parsed.handoff : null;
      });
      expect(await pendingHandoff.peek('lane-main')).toBeNull();

      const warn = vi.fn();
      let failLookup = false;
      const outcome = await maintainBotSessionsSlimming({
        client: {
          ...client,
          get drizzle() {
            if (failLookup) {
              failLookup = false;
              throw Object.assign(new Error('private-detail'), { code });
            }
            return client.drizzle;
          },
        },
        log: { warn },
        pendingHandoff,
        assertCurrent: () => {},
        closeSession: async () => { failLookup = code !== null; },
        now: () => now,
        groupMainPolicy: {
          softMessages: 3,
          hardMessages: 100,
          softBytes: 10_000_000,
          hardBytes: 20_000_000,
          maxAgeMs: 14 * 24 * 60 * 60 * 1000,
          ageMinMessages: 30,
          idleMs: 1_000,
        },
      });
      expect(outcome.rotatedGroupMainLanes).toHaveLength(1);
      if (expectedCode) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Group lane lookup failed'), {
          botId: 'bot-main', sessionId: 'lane-main', code: expectedCode,
        });
      }
      const marker = await client.queryOne<{ content: string }>(
        "SELECT content FROM messages WHERE session_id = 'lane-main' AND role = 'context_rebuild'",
      );
      const handoff = (JSON.parse(marker!.content) as { handoff: string }).handoff;
      expect(handoff).toContain('remember the blue folder');
      expect(await pendingHandoff.peek('lane-main')).toBe(handoff);
      pendingHandoff.consume('lane-main');
      expect(await pendingHandoff.peek('lane-main')).toBeNull();
    });
  }, 30_000);
});
