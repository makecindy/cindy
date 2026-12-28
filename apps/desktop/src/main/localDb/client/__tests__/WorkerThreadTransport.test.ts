import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { buildDbWorkerBundle, createMigratedSmokeDb } from '../../__tests__/dbWorkerTestUtils.js';
import {
  DB_TRANSPORT_NOT_SENT,
  DB_TRANSPORT_OUTCOME_UNKNOWN,
  type LogEvent,
  type VecStatusEvent,
} from '../DbTransport.js';
import { runAsBackgroundDbRpc } from '../rpcAdmission.js';
import { sampleWorkerMemory } from '../../../process-monitor/worker-memory.js';
import { readRecentMainLoopOperations, resetMainLoopOperationsForTest } from '../../../diagnostics/eventLoopLagMonitorCore.js';
import {
  sanitizeSqlFingerprint,
  summarizeDbRpcTarget,
  WorkerThreadTransport,
} from '../WorkerThreadTransport.js';

describe('WorkerThreadTransport', () => {
  it.each(['file', 'inline'])('reconciles send-time bot permissions through the %s worker', async (worker) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-permission-'));
    let transport: WorkerThreadTransport | undefined;
    try {
      const db = new WorkerThreadTransport({
        ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      transport = db;
      const reconcile = (sessionId: string) => db.send('tx', { name: 'bots.reconcileLanePermission', args: { sessionId } });
      const pluginHash = 'a'.repeat(64);
      for (const sql of [
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, permission_mode TEXT, updated_at INTEGER, scheduled_model_baseline TEXT)`,
        `CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, current_version INTEGER)`,
        `CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT)`,
        `CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER)`,
        `INSERT INTO sessions VALUES
          ('ordinary', 'desktop', 'active', 'ask', 0, NULL),
          ('main', 'bot', 'active', 'bypassPermissions', 0, '{"scopeId":"s","agentKind":"claude-code","model":"m","providerId":null,"effort":null,"fastMode":false,"permissionMode":"ask"}'),
          ('group', 'bot', 'active', 'bypassPermissions', 0, NULL),
          ('group-mask-ro', 'bot', 'active', 'bypassPermissions', 0, NULL),
          ('group-mask-auto', 'bot', 'active', 'bypassPermissions', 0, NULL),
          ('group-mask-full', 'bot', 'active', 'ask', 0, NULL),
          ('plugin-guest', 'bot', 'active', 'bypassPermissions', 0, NULL),
          ('plugin-owner-auto', 'bot', 'active', 'bypassPermissions', 0, NULL),
          ('plugin-owner-full', 'bot', 'active', 'ask', 0, NULL)`,
        `INSERT INTO bot_profiles VALUES ('b', 'active', 1)`,
        `INSERT INTO bot_profile_versions VALUES ('b', 1, '{"permissions":"ask"}')`,
        `INSERT INTO bot_session_links VALUES
          ('main', 'b', 'canonical', NULL, NULL),
          ('group', 'b', 'group', 'group:g:access:tools:1:policy:ro', NULL),
          ('group-mask-ro', 'b', 'group', 'group:g:access:tools:1:mask:owner1:policy:ro', NULL),
          ('group-mask-auto', 'b', 'group', 'group:g:access:tools:2:mask:owner1:policy:auto:talk:m1', NULL),
          ('group-mask-full', 'b', 'group', 'group:g:access:tools:2:mask:owner1:policy:full:personal-digest', NULL),
          ('plugin-guest', 'b', 'channel', 'im:plugin:0123456789ab:guest:${pluginHash}', NULL),
          ('plugin-owner-auto', 'b', 'channel', 'im:plugin:0123456789ab:owner:${pluginHash}:auto', NULL),
          ('plugin-owner-full', 'b', 'channel', 'im:plugin:0123456789ab:owner:${pluginHash}', NULL)`,
      ]) await db.send('exec', { sql });
      await expect(reconcile('ordinary')).resolves.toEqual({ mode: null, changed: false });
      await expect(reconcile('group')).resolves.toEqual({ mode: 'ask', changed: true, canonicalSessionId: 'main' });
      await expect(reconcile('group')).resolves.toEqual({ mode: 'ask', changed: false });
      await expect(reconcile('group-mask-ro')).resolves.toEqual({ mode: 'ask', changed: false });
      await expect(reconcile('group-mask-auto')).resolves.toEqual({ mode: 'auto', changed: false });
      await expect(reconcile('group-mask-full')).resolves.toEqual({ mode: 'bypassPermissions', changed: false });
      await expect(reconcile('plugin-guest')).resolves.toEqual({ mode: 'ask', changed: false });
      await expect(reconcile('plugin-owner-auto')).resolves.toEqual({ mode: 'auto', changed: false });
      await expect(reconcile('plugin-owner-full')).resolves.toEqual({ mode: 'bypassPermissions', changed: false });
      await expect(db.send('query', {
        sql: `SELECT id, permission_mode, json_extract(scheduled_model_baseline, '$.permissionMode') AS baseline FROM sessions ORDER BY id`,
      })).resolves.toEqual([
        { id: 'group', permission_mode: 'ask', baseline: null },
        { id: 'group-mask-auto', permission_mode: 'auto', baseline: null },
        { id: 'group-mask-full', permission_mode: 'bypassPermissions', baseline: null },
        { id: 'group-mask-ro', permission_mode: 'ask', baseline: null },
        { id: 'main', permission_mode: 'bypassPermissions', baseline: 'bypassPermissions' },
        { id: 'ordinary', permission_mode: 'ask', baseline: null },
        { id: 'plugin-guest', permission_mode: 'ask', baseline: null },
        { id: 'plugin-owner-auto', permission_mode: 'auto', baseline: null },
        { id: 'plugin-owner-full', permission_mode: 'bypassPermissions', baseline: null },
      ]);
      await db.send('exec', { sql: "UPDATE bot_profile_versions SET capabilities_json = 'invalid'" });
      await expect(reconcile('group')).rejects.toThrow('Bot profile capabilities are unreadable');
    } finally {
      await transport?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['file', 'inline'])('reads worktree references alongside empty placeholders through the %s worker', async (worker) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-refs-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-inline.db');
    let transport: WorkerThreadTransport | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'utf8');
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const db = new Database(dbPath);
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, working_dir TEXT, worktree_path TEXT, source TEXT, remote_host_id TEXT)');
      db.prepare('INSERT INTO sessions (id, status, working_dir, worktree_path, source, remote_host_id) VALUES (?, ?, ?, ?, ?, NULL)')
        .run('session-one', 'archived', 'C:/repo/.cindy-worktrees/one', 'C:/repo/.cindy-worktrees/one', 'desktop');
      db.close();
      const placeholder = path.join(dir, 'cindy-empty.db');
      fs.writeFileSync(placeholder, '');
      const legacy = new Database(path.join(dir, 'xdt-old.db'));
      try {
        legacy.exec("CREATE TABLE sessions (id TEXT, status TEXT, working_dir TEXT); INSERT INTO sessions VALUES ('old', 'active', '/old')");
      } finally { legacy.close(); }
      transport = new WorkerThreadTransport({
        ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      const rows = await transport.send('worktreeReferences');
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(expect.arrayContaining([{
        id: 'session-one', status: 'archived', source: 'desktop',
        workingDir: 'C:/repo/.cindy-worktrees/one', worktreePath: 'C:/repo/.cindy-worktrees/one', currentDatabase: true,
      }, {
        id: 'old', status: null, source: null, workingDir: '/old', worktreePath: null, currentDatabase: false,
      }]));
      expect(fs.statSync(placeholder).size).toBe(0);
      fs.writeFileSync(placeholder + '-wal', '');
      await expect(transport.send('worktreeReferences')).rejects.toThrow('cannot verify empty task database');
      fs.unlinkSync(placeholder + '-wal');
      fs.writeFileSync(placeholder, 'unrecognized database contents');
      await expect(transport.send('worktreeReferences')).rejects.toThrow(/not a database/i);
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['file', 'inline'])('reads a lease-shaped account database and skips a verified lease through the %s worker', async (worker) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-lease-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-inline.db');
    let transport: WorkerThreadTransport | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'utf8');
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const db = new Database(dbPath);
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, working_dir TEXT, worktree_path TEXT, source TEXT, remote_host_id TEXT)');
      db.close();
      const peer = new Database(path.join(dir, 'cindy-host-runtime-inactive-fixture.lock.db'));
      try {
        peer.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, working_dir TEXT, worktree_path TEXT, source TEXT, remote_host_id TEXT)');
        peer.prepare('INSERT INTO sessions (id, status, working_dir, worktree_path, source, remote_host_id) VALUES (?, ?, ?, ?, ?, NULL)')
          .run('peer-task', 'archived', '/peer/repo/.cindy-worktrees/two', '/peer/repo/.cindy-worktrees/two', 'desktop');
      } finally { peer.close(); }
      const lease = new Database(path.join(dir, 'cindy-host-service.lock.db'));
      try { lease.exec('CREATE TABLE ownership_lock (id INTEGER PRIMARY KEY NOT NULL)'); } finally { lease.close(); }
      transport = new WorkerThreadTransport({
        ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      const rows = await transport.send('worktreeReferences') as Array<{ id: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        id: 'peer-task', status: 'archived', source: 'desktop',
        workingDir: '/peer/repo/.cindy-worktrees/two', worktreePath: '/peer/repo/.cindy-worktrees/two', currentDatabase: false,
      });
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['file', 'inline'])('commits an admitted history-writer rewind through the %s worker', async (worker) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-rewind-'));
    const transport = new WorkerThreadTransport({
      ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
      betterSqliteModulePath: require.resolve('better-sqlite3'),
    });
    try {
      await transport.send('exec', { sql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, user_send_at INTEGER,
        updated_at INTEGER, context_tokens INTEGER, context_window INTEGER, codex_plan_json TEXT, list_preview TEXT, list_preview_role TEXT)` });
      await transport.send('exec', { sql: `CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER)` });
      await transport.send('exec', { sql: "INSERT INTO sessions (id) VALUES ('s')" });
      await transport.send('exec', { sql: `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
        VALUES ('q', 'q', 's', 'user', '"question"', 1), ('a', 'a', 's', 'assistant', '"answer"', 2)` });
      const call = { name: 'rewind.commit', args: { sessionId: 's', targetMessageId: 'q', targetClientId: 'q', targetCreatedAt: 1,
        expectedClearedAt: null, requireHistoryWriter: true, now: 10 } };
      await expect(transport.send('tx', call)).rejects.toThrow('History writer is unavailable');
      await expect(transport.send('tx', call, undefined, () => {})).resolves.toEqual(['q', 'a']);
      await expect(transport.send('query', { sql: 'SELECT id FROM messages WHERE rewind_at = 10 ORDER BY id' }))
        .resolves.toEqual([{ id: 'a' }, { id: 'q' }]);
    } finally {
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['file', 'start'], ['file', 'commit'], ['file', 'never'],
    ['inline', 'start'], ['inline', 'commit'], ['inline', 'never'],
  ] as const)('rechecks an agent switch admission inside the %s worker transaction (refused at %s)', async (worker, refusedAt) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-agent-switch-'));
    const transport = new WorkerThreadTransport({
      ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
      betterSqliteModulePath: require.resolve('better-sqlite3'),
    });
    try {
      await transport.send('exec', { sql: 'CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_device_id TEXT, list_message_count INTEGER NOT NULL DEFAULT 0)' });
      await transport.send('exec', { sql: `CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER NOT NULL)` });
      await transport.send('exec', { sql: "INSERT INTO sessions (id, agent_device_id, list_message_count) VALUES ('s', 'old-pc', 2)" });
      const call = { name: 'session.agentSwitchWithBoundary', args: {
        sessionId: 's',
        row: { sql: 'update "sessions" set "agent_device_id" = ? where "sessions"."id" = ?', params: ['mini', 's'] },
        boundary: { id: 'b', clientId: 'agent-switch:b', content: '{"handoff":"SUMMARY"}', createdAt: 900 },
      } };
      const refusal = new Error('owner changed after the agent switch was sent');
      const phases = ['send', 'start', 'commit'];
      let checks = 0;
      const result = await transport.send('tx', call, undefined, () => {
        const phase = phases[checks++];
        if (phase === refusedAt) throw refusal;
      }).then(() => 'committed', (error: Error) => error.message);
      const session = await transport.send('query', { sql: 'SELECT agent_device_id, list_message_count FROM sessions' });
      const boundaries = await transport.send('query', { sql: "SELECT id FROM messages WHERE role = 'agent_switch'" });
      expect({ result, checks, session, boundaries }).toEqual(refusedAt === 'never'
        ? { result: 'committed', checks: 3, session: [{ agent_device_id: 'mini', list_message_count: 3 }], boundaries: [{ id: 'b' }] }
        : {
          result: expect.stringContaining('Member transaction expired'), checks: phases.indexOf(refusedAt) + 1,
          session: [{ agent_device_id: 'old-pc', list_message_count: 2 }], boundaries: [],
        });
    } finally {
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('samples live worker and RPC pressure without extra database calls or retaining reply contents', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1 });
    try {
      const buffer = new ArrayBuffer(12);
      const reads = Promise.all([
        transport.send('echoTransfer', { buffer }, [buffer]),
        transport.send('query', { sql: "SELECT 'sensitive' UNION ALL SELECT 'private'" }),
      ]);
      const first = sampleWorkerMemory();
      await reads;
      const before = await first;
      expect(before).toMatchObject({ dbWorkers: 1, dbRpcInFlight: 1, dbRpcQueued: 1, dbRpcWindowTransferredBytes: 12 });
      const after = await sampleWorkerMemory();
      expect(after).toMatchObject({
        dbWorkers: 1, dbRpcInFlight: 0, dbRpcQueued: 0, dbRpcWindowReplies: 2,
        dbRpcWindowQueryRows: 2, dbRpcWindowTransferredBytes: 0,
      });
      expect(JSON.stringify(after)).not.toContain('sensitive');
      expect(await sampleWorkerMemory()).toMatchObject({ dbRpcWindowQueryRows: 0, dbRpcWindowReplies: 0 });
    } finally {
      await transport.close();
    }
    expect((await sampleWorkerMemory()).trackedWorkers).toBe(0);
  });

  it('round-trips RPC messages', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    try {
      await transport.send('exec', {
        sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)',
      });
      await transport.send('exec', {
        sql: 'INSERT INTO t (name) VALUES (?)',
        params: ['alice'],
      });
      await expect(
        transport.send('query', {
          sql: 'SELECT id, name FROM t',
        }),
      ).resolves.toEqual([{ id: 1, name: 'alice' }]);
    } finally {
      await transport.close();
    }
  });

  it('records normalized db-rpc operation tags for dispatch and reply handling', async () => {
    resetMainLoopOperationsForTest();
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    try {
      await transport.send('exec', { sql: 'CREATE TABLE tag_test (id INTEGER PRIMARY KEY)' });
      resetMainLoopOperationsForTest();
      await transport.send('query', { sql: 'SELECT 1' });
      expect(readRecentMainLoopOperations()).toContain('db-rpc:query');

      resetMainLoopOperationsForTest();
      await expect(transport.send('tx', { name: 'tag.unknown' })).rejects.toThrow();
      expect(readRecentMainLoopOperations()).toContain('db-rpc:tx');

      resetMainLoopOperationsForTest();
      await expect(transport.send('unknownOp')).rejects.toThrow();
      expect(readRecentMainLoopOperations()).toEqual(['db-rpc:other']);
    } finally {
      resetMainLoopOperationsForTest();
      await transport.close();
    }
  });

  it('settles a final video exactly once through the inline database worker', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    try {
      const migration = fs.readFileSync(new URL('../../../../../drizzle/0178_video_settlements.sql', import.meta.url), 'utf8');
      for (const sql of migration.split('--> statement-breakpoint')) {
        await transport.send('exec', { sql });
      }
      await transport.send('exec', { sql: `CREATE TABLE daily_spend (day TEXT, cost_amount REAL, cost_currency TEXT, updated_at INTEGER, cost_is_approximate INTEGER, PRIMARY KEY(day, cost_currency))` });
      await transport.send('exec', { sql: `CREATE TABLE daily_model_usage (day TEXT, agent_kind TEXT, model TEXT, cost_amount REAL, cost_currency TEXT, updated_at INTEGER, cost_is_approximate INTEGER, PRIMARY KEY(day, agent_kind, model, cost_currency))` });
      const binding = { owner: 'owner', taskId: 'task', gatewayOrigin: 'https://gateway.example', pollPath: '/video/task', model: 'video', createdAt: 1 };
      const write = (settlement: unknown, allowRegistration: boolean) => transport.send('tx', { name: 'usage.writeVideoSettlement', args: {
        binding, incoming: { mode: 'final', settlement }, allowRegistration, observedAt: 2, nextCheckAt: 30002, day: '2026-12-09',
      } });
      const pending = { ref: 'ref', currency: 'CNY', state: 'pending' };
      const complete = { ...pending, state: 'complete', chargedAmount: '0.1234567890123456789', settlementId: 'id', outcome: 'succeeded' };
      await expect(write(pending, true)).resolves.toMatchObject({ kind: 'pending' });
      await expect(write(complete, false)).resolves.toMatchObject({ kind: 'settled' });
      await expect(write(complete, false)).resolves.toMatchObject({ kind: 'ignore' });
      await expect(transport.send('query', { sql: 'SELECT charged_amount FROM video_settlements' })).resolves.toEqual([{ charged_amount: complete.chargedAmount }]);
      await expect(transport.send('query', { sql: 'SELECT cost_amount FROM daily_spend' })).resolves.toEqual([{ cost_amount: Number(complete.chargedAmount) }]);
    } finally { await transport.close(); }
  });

  it('rejects all pending RPCs when the worker terminates', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    const pending = transport.send('sleep', { ms: 1_000 });
    await transport.terminateForTest();
    await expect(pending).rejects.toMatchObject({
      code: DB_TRANSPORT_OUTCOME_UNKNOWN,
      message: expect.stringMatching(/db worker exited|terminated/i),
    });
  });

  it('keeps interactive writes moving when background listing is capped', async () => {
    const transport = new WorkerThreadTransport({
      useInlineWorker: true,
      maxInFlightRpcs: 4,
      maxQueuedRpcs: 4,
      maxBackgroundInFlightRpcs: 1,
      maxBackgroundQueuedRpcs: 1,
    });
    try {
      const backgroundBusy = runAsBackgroundDbRpc(() => transport.send('sleep', { ms: 80 }));
      const backgroundQueued = runAsBackgroundDbRpc(() => transport.send('sleep', { ms: 80 }));
      await expect(
        runAsBackgroundDbRpc(() => transport.send('sleep', { ms: 80 })),
      ).rejects.toThrow(/overloaded/);
      await expect(transport.send('query', { sql: 'SELECT 1 AS n' })).resolves.toEqual([{ n: 1 }]);
      await expect(backgroundBusy).resolves.toEqual({ slept: 80 });
      await expect(backgroundQueued).resolves.toEqual({ slept: 80 });
    } finally {
      await transport.close();
    }
  });

  it('applies bounded backpressure before posting more RPCs to the worker', async () => {
    const transport = new WorkerThreadTransport({
      useInlineWorker: true,
      maxInFlightRpcs: 1,
      maxQueuedRpcs: 1,
    });
    try {
      const active = transport.send('sleep', { ms: 30 });
      const queued = transport.send('echoTransfer', { buffer: new ArrayBuffer(4) });
      await expect(transport.send('query', { sql: 'SELECT 1' })).rejects.toThrow(
        /RPC queue overloaded/,
      );

      await expect(active).resolves.toEqual({ slept: 30 });
      await expect(queued).resolves.toEqual({ byteLength: 4 });
    } finally {
      await transport.close();
    }
  });

  it('rejects a revoked queued write before posting it to the worker', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true, maxInFlightRpcs: 1 });
    try {
      await transport.send('exec', { sql: 'CREATE TABLE labels (name TEXT NOT NULL)' });
      const active = transport.send('query', { sql: 'SELECT 1' });
      let enabled = true;
      const revoked = new Error('Plugin disabled');
      const result = transport.send('exec', { sql: "INSERT INTO labels VALUES ('Queued')" }, undefined, () => {
        if (!enabled) throw revoked;
      }).then(() => null, error => error);
      enabled = false;
      await active;
      const error = await result;
      const rows = await transport.send('query', { sql: 'SELECT name FROM labels' });
      expect({ error, rows }).toEqual({ error: revoked, rows: [] });
    } finally {
      await transport.close();
    }
  });

  it.each(['file', 'inline'])('blocks queued and posted work on external corruption in the %s worker', async worker => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-db-corruption-'));
    const transport = new WorkerThreadTransport({
      ...(worker === 'inline' ? { useInlineWorker: true } : { workerScriptPath: await buildDbWorkerBundle(dir) }),
      betterSqliteModulePath: require.resolve('better-sqlite3'),
      maxInFlightRpcs: 1,
    });
    try {
      const posted = transport.send('exec', { sql: 'CREATE TABLE must_not_run (id INTEGER)' });
      const queued = transport.send('query', { sql: 'SELECT 1' });
      const results = Promise.allSettled([posted, queued]);
      transport.recordCorruption({ code: 'SQLITE_CORRUPT', message: 'external scan' });
      for (const result of await results) {
        expect(result).toMatchObject({ status: 'rejected', reason: { code: DB_TRANSPORT_NOT_SENT } });
      }
      await expect(transport.send('query', { sql: 'SELECT 1' })).rejects.toMatchObject({ code: DB_TRANSPORT_NOT_SENT });
    } finally {
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts queue wait against the RPC timeout budget and correlates late replies', async () => {
    const transport = new WorkerThreadTransport({
      useInlineWorker: true,
      maxInFlightRpcs: 1,
      maxQueuedRpcs: 1,
      rpcTimeoutMs: 500,
    });
    const diagnostics: unknown[] = [];
    transport.on('log', ({ scope, payload }) => {
      if (scope === 'db-rpc') diagnostics.push(payload);
    });
    const startedAt = Date.now();
    try {
      const active = transport.send('sleep', { ms: 200 });
      const queued = transport.send('sleep', { ms: 400 });
      await expect(active).resolves.toEqual({ slept: 200 });
      const failure = await queued.catch((error: Error) => error);
      expect(failure).toMatchObject({
        code: DB_TRANSPORT_OUTCOME_UNKNOWN,
        message: expect.stringMatching(/RPC timeout: op="sleep" id=\d+/),
      });
      expect(Date.now() - startedAt).toBeLessThan(700);
      const id = Number((failure as Error).message.match(/id=(\d+)/)?.[1]);
      expect(diagnostics).toContainEqual(expect.objectContaining({
        event: 'rpc.timeout', id, queueMs: expect.any(Number), workerTiming: 'unknown',
      }));
      await vi.waitFor(() => expect(diagnostics).toContainEqual(expect.objectContaining({
        event: 'rpc.lateReply', id, workerExecutionMs: expect.any(Number), ok: true,
      })));
    } finally {
      await transport.close();
    }
  });

  it('terminates promptly instead of queueing closeDb behind existing work', async () => {
    const transport = new WorkerThreadTransport({
      useInlineWorker: true,
      maxInFlightRpcs: 1,
      maxQueuedRpcs: 1,
    });
    const active = transport.send('sleep', { ms: 1_000 });
    const queued = transport.send('query', { sql: 'SELECT 1' });
    const activeRejection = expect(active).rejects.toMatchObject({
      code: DB_TRANSPORT_OUTCOME_UNKNOWN,
      message: expect.stringMatching(/transport closed/),
    });
    const queuedRejection = expect(queued).rejects.toMatchObject({
      code: DB_TRANSPORT_NOT_SENT,
      message: expect.stringMatching(/transport closed/),
    });

    await expect(transport.close()).resolves.toBeUndefined();
    await Promise.all([activeRejection, queuedRejection]);
  });

  it('marks requests rejected before dispatch as definitely not sent', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    await transport.close();

    await expect(transport.send('query', { sql: 'SELECT 1' })).rejects.toMatchObject({
      code: DB_TRANSPORT_NOT_SENT,
    });
  });

  it('transfers ArrayBuffer ownership through postMessage transferList', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    try {
      const f32 = new Float32Array([1, 2, 3]);
      const result = await transport.send<{ byteLength: number }>(
        'echoTransfer',
        { buffer: f32.buffer },
        [f32.buffer],
      );
      expect(result.byteLength).toBe(12);
      expect(f32.buffer.byteLength).toBe(0);
    } finally {
      await transport.close();
    }
  });

  it('normalizes fork.session fields in the inline worker fallback', async () => {
    const transport = new WorkerThreadTransport({ useInlineWorker: true });
    try {
      await transport.send('exec', {
        sql: `CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          working_dir TEXT,
          project_dir TEXT,
          agent_device_id TEXT,
          model TEXT NOT NULL,
          scheduled_model_baseline TEXT,
          provider_id TEXT,
          effort TEXT NOT NULL,
          permission_mode TEXT NOT NULL,
          status TEXT NOT NULL,
          sdk_session_id TEXT,
          total_token_usage INTEGER NOT NULL,
          total_cost_usd REAL NOT NULL,
          total_cost_usd_is_approximate INTEGER DEFAULT 0,
          total_cost_amount REAL NOT NULL DEFAULT 0,
          total_cost_currency TEXT,
          total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
          context_tokens INTEGER NOT NULL,
          context_window INTEGER NOT NULL,
          context_window_runtime INTEGER,
          fast_mode INTEGER NOT NULL,
          cleared_at INTEGER,
          pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER,
          user_send_at INTEGER,
          agent_kind TEXT NOT NULL,
          workspace_kind TEXT NOT NULL,
          codex_history_has_product_prompt INTEGER,
          parent_session_id TEXT,
          forked_at_message_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      });
      await transport.send('exec', {
        sql: `CREATE TABLE messages (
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
        )`,
      });
      await transport.send('exec', {
        sql: `INSERT INTO messages (
          id, client_id, session_id, role, content, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        params: [
          'switch',
          'switch-client',
          'src',
          'agent_switch',
          JSON.stringify({ fromAgentKind: 'cc', fromSdkSessionId: 'parent-claude-session' }),
          50,
        ],
      });
      await transport.send('exec', {
        sql: `INSERT INTO messages (
          id, client_id, session_id, role, content, agent_meta, agent_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          'assistant',
          'assistant-client',
          'src',
          'assistant',
          'reply',
          JSON.stringify({
            turnCompleted: true,
            nativeForkAnchor: {
              agentKind: 'codex',
              sdkSessionId: 'source-thread',
              kind: 'turn',
              id: 'turn-1',
            },
          }),
          'codex',
          75,
        ],
      });

      await transport.send('tx', {
        name: 'fork.session',
        args: {
          sourceSessionId: 'src',
          targetCreatedAt: 100,
          newSession: {
            id: 'forked',
            title: 'Forked',
            workingDir: 'D:\\repo\\project',
            model: 'gpt-5',
            providerId: 'xd',
            effort: 'high',
            permissionMode: 'default',
            status: 'active',
            sdkSessionId: null,
            totalTokenUsage: 0,
            totalCostUsd: 0,
            contextTokens: 0,
            contextWindow: 0,
            fastMode: false,
            clearedAt: null,
            pinnedAt: null,
            userSendAt: null,
            agentKind: 'codex',
            workspaceKind: 'project',
            codexHistoryHasProductPrompt: null,
            parentSessionId: 'src',
            forkedAtMessageId: 'm1',
            createdAt: 1,
            updatedAt: 1,
          },
          uuidMap: [],
          nativeForkAnchorSessionMap: [['source-thread', 'child-thread']],
          detachAgentSwitchSessions: true,
          newMessageIds: [
            { id: 'forked-switch', clientId: 'forked-switch-client' },
            { id: 'forked-assistant', clientId: 'forked-assistant-client' },
          ],
        },
      });

      await expect(
        transport.send('queryOne', {
          sql: 'SELECT working_dir FROM sessions WHERE id = ?',
          params: ['forked'],
        }),
      ).resolves.toEqual({ working_dir: 'D:/repo/project' });
      const copiedSwitch = await transport.send<{ content: string }>('queryOne', {
        sql: 'SELECT content FROM messages WHERE id = ?',
        params: ['forked-switch'],
      });
      expect(JSON.parse(copiedSwitch.content)).toMatchObject({
        fromSdkSessionId: null,
      });
      const copiedAssistant = await transport.send<{ agent_meta: string }>('queryOne', {
        sql: 'SELECT agent_meta FROM messages WHERE id = ?',
        params: ['forked-assistant'],
      });
      expect(JSON.parse(copiedAssistant.agent_meta)).toEqual({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          sdkSessionId: 'child-thread',
          kind: 'turn',
          id: 'turn-1',
        },
      });
    } finally {
      await transport.close();
    }
  });

  it('opens a migrated dbPath before RPCs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-maker-test-user.db');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0000_init.sql'),
      [
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      ].join('\n'),
      'utf-8',
    );
    createMigratedSmokeDb(dbPath);

    const transport = new WorkerThreadTransport({
      userId: 'test-user',
      dbPath,
      drizzleDir,
      useInlineWorker: true,
    });
    try {
      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM sqlite_master WHERE type = ? AND name = ?',
          params: ['table', 'worker_smoke'],
        }),
      ).resolves.toEqual([{ name: 'worker_smoke' }]);
      await expect(
        transport.send('queryOne', {
          sql: "SELECT value FROM migration_meta WHERE key='schema_version'",
        }),
      ).resolves.toEqual({ value: '0' });
    } finally {
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps worker startup alive when schema drift history query fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-history-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-maker-test-user.db');
    fs.mkdirSync(drizzleDir);
    fs.writeFileSync(
      path.join(drizzleDir, '0000_init.sql'),
      [
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'CREATE TABLE migration_history (seq INTEGER PRIMARY KEY);',
        'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      ].join('\n'),
      'utf-8',
    );
    createMigratedSmokeDb(dbPath, { malformedHistory: true });

    const transport = new WorkerThreadTransport({
      userId: 'test-user',
      dbPath,
      drizzleDir,
      useInlineWorker: true,
    });
    try {
      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM sqlite_master WHERE type = ? AND name = ?',
          params: ['table', 'worker_smoke'],
        }),
      ).resolves.toEqual([{ name: 'worker_smoke' }]);
      await expect(
        transport.send('queryOne', {
          sql: "SELECT value FROM migration_meta WHERE key='schema_version'",
        }),
      ).resolves.toEqual({ value: '0' });
    } finally {
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails fast when the real worker script is missing', () => {
    const missingWorkerPath = path.join(os.tmpdir(), `xdt-missing-db-worker-${Date.now()}.js`);

    expect(
      () =>
        new WorkerThreadTransport({
          workerScriptPath: missingWorkerPath,
        }),
    ).toThrow(/db worker script not found/i);
  });

  it('runs queries through a real worker bundle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-bundle-'));
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const logs: LogEvent[] = [];
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        [
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
          "INSERT INTO worker_smoke (name) VALUES ('file-worker');",
        ].join('\n'),
        'utf-8',
      );
      createMigratedSmokeDb(dbPath, { smokeName: 'file-worker' });

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });
      transport.on('log', (event) => logs.push(event));

      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).resolves.toEqual([{ name: 'file-worker' }]);
      expect(logs.map((event) => event.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'dbWorker.init.ok', runtimeMode: 'file' }),
        ]),
      );
      await expect(transport.send('closeDb')).resolves.toBeUndefined();
      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).rejects.toMatchObject({ code: 'INIT_FAILED' });
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers explicit workerScriptPath over the inline fallback env', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-explicit-'));
    const previousInlineEnv = process.env.XDT_DB_WORKER_INLINE;
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const logs: LogEvent[] = [];
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        [
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        ].join('\n'),
        'utf-8',
      );
      createMigratedSmokeDb(dbPath);
      process.env.XDT_DB_WORKER_INLINE = 'true';

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });
      transport.on('log', (event) => logs.push(event));

      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).resolves.toEqual([{ name: 'alice' }]);
      expect(logs.map((event) => event.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'dbWorker.init.ok', runtimeMode: 'file' }),
        ]),
      );
    } finally {
      if (previousInlineEnv === undefined) {
        delete process.env.XDT_DB_WORKER_INLINE;
      } else {
        process.env.XDT_DB_WORKER_INLINE = previousInlineEnv;
      }
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes pending migration startup errors from a real worker bundle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-pending-'));
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        [
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        ].join('\n'),
        'utf-8',
      );

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });

      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).rejects.toMatchObject({ code: 'MIGRATION_REQUIRED' });
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a real worker bundle usable when sqlite-vec load fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-vec-'));
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const invalidVecPath = path.join(dir, 'missing-vec0.dll');
      const vecStatus: VecStatusEvent[] = [];
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        [
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        ].join('\n'),
        'utf-8',
      );
      createMigratedSmokeDb(dbPath);

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        sqliteVecExtPath: invalidVecPath,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });
      transport.on('vec-status', (event) => vecStatus.push(event));

      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).resolves.toEqual([{ name: 'alice' }]);
      expect(vecStatus).toContainEqual({
        loaded: false,
        error: 'sqlite-vec binary not found at expected path',
        expectedPath: invalidVecPath,
      });
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports sqlite-vec load errors from a real worker bundle when the file exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-vec-file-'));
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const invalidVecPath = path.join(dir, 'fake-vec0.dll');
      const vecStatus: VecStatusEvent[] = [];
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        [
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        ].join('\n'),
        'utf-8',
      );
      fs.writeFileSync(invalidVecPath, 'not a sqlite extension', 'utf-8');
      createMigratedSmokeDb(dbPath);

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        sqliteVecExtPath: invalidVecPath,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });
      transport.on('vec-status', (event) => vecStatus.push(event));

      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).resolves.toEqual([{ name: 'alice' }]);
      expect(vecStatus).toEqual([
        expect.objectContaining({
          loaded: false,
          expectedPath: invalidVecPath,
          error: expect.any(String),
        }),
      ]);
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports unknown schema drift status from a real worker bundle when history query fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-history-file-'));
    let transport: WorkerThreadTransport | undefined;
    try {
      const drizzleDir = path.join(dir, 'drizzle');
      const dbPath = path.join(dir, 'xdt-maker-test-user.db');
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const logs: LogEvent[] = [];
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        [
          'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
          'CREATE TABLE migration_history (seq INTEGER PRIMARY KEY);',
          'CREATE TABLE worker_smoke (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
        ].join('\n'),
        'utf-8',
      );
      createMigratedSmokeDb(dbPath, { malformedHistory: true });

      transport = new WorkerThreadTransport({
        userId: 'test-user',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        workerScriptPath,
      });
      transport.on('log', (event) => logs.push(event));

      await expect(
        transport.send('query', {
          sql: 'SELECT name FROM worker_smoke',
        }),
      ).resolves.toEqual([{ name: 'alice' }]);
      expect(logs.map((event) => event.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'dbWorker.schemaDrift.queryFailed' }),
          expect.objectContaining({ event: 'dbWorker.schemaDrift', status: 'unknown' }),
        ]),
      );
    } finally {
      if (transport) await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes SQL fingerprints and transaction names for slow and timeout diagnostics', () => {
    expect(
      sanitizeSqlFingerprint(
        `/* block */ SELECT m.id FROM messages m -- line\nWHERE m.session_id IN (?, ?, ?, ?, ?) AND m.role = 'user''s' AND m.content != X'DEADBEEF' AND m.created_at > 12345`,
      ),
    ).toBe('SELECT m.id FROM messages m WHERE m.session_id IN (?, ...) AND m.role = ? AND m.content != ? AND m.created_at > ?');

    expect(sanitizeSqlFingerprint(`SELECT id FROM messages WHERE content = 'unterminated secret`)).toBe(
      'SELECT id FROM messages WHERE content = ?',
    );

    expect(sanitizeSqlFingerprint(`SELECT '/*' /* comment */, 'private-token'`)).toBe('SELECT ? , ?');
    expect(sanitizeSqlFingerprint(`SELECT '--' AS a, 'private-token' FROM t -- trailing 'secret'`)).toBe(
      'SELECT ? AS a, ? FROM t',
    );
    expect(sanitizeSqlFingerprint(`SELECT 'a' /* 'private-token' */ , "col--x" FROM t WHERE n = 1.5`)).toBe(
      'SELECT ? , "col--x" FROM t WHERE n = ?',
    );

    expect(sanitizeSqlFingerprint('SELECT 0x123456789ABCDEF, 123456789e0, 1.5E+3, .25, 1_000, 5. FROM t1 WHERE col_2 = 0Xff')).toBe(
      'SELECT ?, ... FROM t1 WHERE col_2 = ?',
    );
    expect(sanitizeSqlFingerprint('SELECT t.col1, a.b2 FROM t WHERE x BETWEEN -1e-5 AND +.5')).toBe(
      'SELECT t.col1, a.b2 FROM t WHERE x BETWEEN -? AND +?',
    );

    const longSql = `SELECT ${Array.from({ length: 40 }, (_, i) => `column_name_${i}`).join(', ')} FROM messages`;
    const fingerprint = sanitizeSqlFingerprint(longSql)!;
    expect(fingerprint.length).toBeLessThanOrEqual(240);
    expect(fingerprint.endsWith('...')).toBe(true);

    expect(
      summarizeDbRpcTarget('rawAll', {
        sql: "SELECT id FROM messages WHERE role = 'assistant' AND session_id = ?",
        params: ['secret-session-token'],
      }),
    ).toBe('SELECT id FROM messages WHERE role = ? AND session_id = ?');
    expect(summarizeDbRpcTarget('tx', { name: 'sessions.setTerminalStatus', args: { sessionId: 's1' } })).toBe(
      'sessions.setTerminalStatus',
    );
    expect(summarizeDbRpcTarget('tx', { name: 'invalid tx name with spaces' })).toBeUndefined();
    expect(summarizeDbRpcTarget('worktreeReferences', {})).toBeUndefined();
  });

  it('logs warn-level sanitized SQL target and headOfLine when an RPC times out behind an earlier blocking query', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-diag-'));
    const workerScriptPath = path.join(dir, 'slow-worker.cjs');
    fs.writeFileSync(
      workerScriptPath,
      [
        "const { parentPort } = require('node:worker_threads');",
        "parentPort.on('message', (req) => {",
        "  if (req.op === 'closeDb') { parentPort.postMessage({ id: req.id, ok: true, result: null }); return; }",
        '  const startedAt = performance.timeOrigin + performance.now();',
        '  const timer = setTimeout(() => {',
        '    const finishedAt = performance.timeOrigin + performance.now();',
        '    parentPort.postMessage({ id: req.id, ok: true, result: [{ ok: 1 }], timing: { startedAt, finishedAt } });',
        '  }, 220);',
        '  timer.unref?.();',
        '});',
      ].join('\n'),
      'utf-8',
    );
    const transport = new WorkerThreadTransport({
      workerScriptPath,
      maxInFlightRpcs: 4,
      maxQueuedRpcs: 4,
      rpcTimeoutMs: 100,
    });
    const events: LogEvent[] = [];
    transport.on('log', (event) => {
      if (event.scope === 'db-rpc') events.push(event);
    });
    try {
      const blocker = transport.send('query', {
        sql: "SELECT id FROM messages WHERE content = 'blocker-secret' AND session_id = ?",
        params: ['secret-blocker'],
      });
      const victim = transport.send('query', {
        sql: "SELECT 1 AS ok WHERE 'private-value' != ?",
        params: ['secret-param'],
      });
      const [blockerResult, victimResult] = await Promise.allSettled([blocker, victim]);
      expect(blockerResult.status).toBe('rejected');
      expect(victimResult.status).toBe('rejected');

      const blockerId = Number(((blockerResult as PromiseRejectedResult).reason as Error).message.match(/id=(\d+)/)?.[1]);
      const victimId = Number(((victimResult as PromiseRejectedResult).reason as Error).message.match(/id=(\d+)/)?.[1]);

      const victimTimeout = events.find(
        (event) => (event.payload as { event?: string; id?: number }).event === 'rpc.timeout'
          && (event.payload as { id?: number }).id === victimId,
      );
      expect(victimTimeout?.level).toBe('warn');
      expect(victimTimeout?.payload).toMatchObject({
        event: 'rpc.timeout',
        id: victimId,
        op: 'query',
        target: 'SELECT ? AS ok WHERE ? != ?',
        headOfLine: expect.objectContaining({
          id: blockerId,
          op: 'query',
          target: 'SELECT id FROM messages WHERE content = ? AND session_id = ?',
          alreadyTimedOut: true,
        }),
      });
      expect(JSON.stringify(victimTimeout?.payload)).not.toContain('private-value');
      expect(JSON.stringify(victimTimeout?.payload)).not.toContain('secret-param');
      expect(JSON.stringify(victimTimeout?.payload)).not.toContain('blocker-secret');
      expect(JSON.stringify(victimTimeout?.payload)).not.toContain('secret-blocker');

      await vi.waitFor(() => {
        const victimLate = events.find(
          (event) => (event.payload as { event?: string; id?: number }).event === 'rpc.lateReply'
            && (event.payload as { id?: number }).id === victimId,
        );
        expect(victimLate?.level).toBe('warn');
        expect(victimLate?.payload).toMatchObject({
          event: 'rpc.lateReply',
          id: victimId,
          op: 'query',
          target: 'SELECT ? AS ok WHERE ? != ?',
          ok: true,
        });
      });
    } finally {
      await transport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
