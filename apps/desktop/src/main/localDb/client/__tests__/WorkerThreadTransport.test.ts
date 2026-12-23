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
import {
  isSafeReadOnlySql,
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
      for (const sql of [
        `CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, status TEXT, permission_mode TEXT, updated_at INTEGER, scheduled_model_baseline TEXT)`,
        `CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, current_version INTEGER)`,
        `CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT)`,
        `CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT, role TEXT, route_key TEXT, archived_at INTEGER)`,
        `INSERT INTO sessions VALUES
          ('ordinary', 'desktop', 'active', 'ask', 0, NULL),
          ('main', 'bot', 'active', 'bypassPermissions', 0, '{"scopeId":"s","agentKind":"claude-code","model":"m","providerId":null,"effort":null,"fastMode":false,"permissionMode":"ask"}'),
          ('group', 'bot', 'active', 'bypassPermissions', 0, NULL)`,
        `INSERT INTO bot_profiles VALUES ('b', 'active', 1)`,
        `INSERT INTO bot_profile_versions VALUES ('b', 1, '{"permissions":"ask"}')`,
        `INSERT INTO bot_session_links VALUES
          ('main', 'b', 'canonical', NULL, NULL),
          ('group', 'b', 'group', 'group:g:access:tools:1:policy:ro', NULL)`,
      ]) await db.send('exec', { sql });
      await expect(reconcile('ordinary')).resolves.toEqual({ mode: null, changed: false });
      await expect(reconcile('group')).resolves.toEqual({ mode: 'ask', changed: true, canonicalSessionId: 'main' });
      await expect(reconcile('group')).resolves.toEqual({ mode: 'ask', changed: false });
      await expect(db.send('query', {
        sql: `SELECT permission_mode, json_extract(scheduled_model_baseline, '$.permissionMode') AS baseline FROM sessions ORDER BY id`,
      })).resolves.toEqual([
        { permission_mode: 'ask', baseline: null },
        { permission_mode: 'bypassPermissions', baseline: 'bypassPermissions' },
        { permission_mode: 'ask', baseline: null },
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

  it.each(['file', 'inline'])('offloads safe concurrent reads to a read-only WAL worker while bulk fork.session blocks primary (%s)', async (workerMode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-readonly-fork-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-readonly-fork.db');
    const enteredFile = path.join(dir, 'fork-entered.flag');
    const releaseFile = path.join(dir, 'fork-release.flag');
    const gatedSqlitePath = path.join(dir, 'gated-sqlite.cjs');
    let transport: WorkerThreadTransport | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'utf-8',
      );
      fs.writeFileSync(
        gatedSqlitePath,
        [
          "const fs = require('node:fs');",
          `const RealDatabase = require(${JSON.stringify(require.resolve('better-sqlite3'))});`,
          `const enteredFile = ${JSON.stringify(enteredFile)};`,
          `const releaseFile = ${JSON.stringify(releaseFile)};`,
          'module.exports = function GatedDatabase(filename, options) {',
          '  const db = new RealDatabase(filename, options);',
          '  if (!options || !options.readonly) {',
          "    db.function('test_fork_gate', () => {",
          "      fs.writeFileSync(enteredFile, '1');",
          '      const deadline = Date.now() + 5000;',
          '      const sab = new Int32Array(new SharedArrayBuffer(4));',
          '      while (!fs.existsSync(releaseFile) && Date.now() < deadline) {',
          '        Atomics.wait(sab, 0, 0, 10);',
          '      }',
          '      return 1;',
          '    });',
          '  }',
          '  return db;',
          '};',
        ].join('\n'),
        'utf-8',
      );
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const seed = new Database(dbPath);
      try {
        seed.pragma('journal_mode = WAL');
        seed.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, working_dir TEXT, project_dir TEXT, model TEXT NOT NULL,
            provider_id TEXT, effort TEXT NOT NULL, permission_mode TEXT NOT NULL, status TEXT NOT NULL,
            sdk_session_id TEXT, total_token_usage INTEGER NOT NULL, total_cost_usd REAL NOT NULL,
            context_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL, context_window_runtime INTEGER,
            fast_mode INTEGER NOT NULL, cleared_at INTEGER, pinned_at INTEGER, user_send_at INTEGER,
            agent_kind TEXT NOT NULL, workspace_kind TEXT NOT NULL, codex_history_has_product_prompt INTEGER,
            parent_session_id TEXT, forked_at_message_id TEXT, agent_device_id TEXT,
            source TEXT, extra_dirs TEXT, writable_dirs TEXT,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );
          CREATE TABLE messages (
            id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
            role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
            created_at INTEGER NOT NULL, rewind_at INTEGER
          );
          CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
        `);
        seed.prepare(
          `INSERT INTO sessions (
            id, title, working_dir, model, effort, permission_mode, status,
            total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode,
            agent_kind, workspace_kind, created_at, updated_at
          ) VALUES ('src-s', 'Origin', '/work', 'm', 'high', 'ask', 'active', 0, 0, 0, 1000, 0, 'cc', 'project', 100, 100)`,
        ).run();
        const ins = seed.prepare(
          'INSERT INTO messages (id, client_id, session_id, role, content, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        seed.transaction(() => {
          for (let i = 0; i < 500; i += 1) {
            ins.run(`src-m-${i}`, `src-c-${i}`, 'src-s', 'assistant', `msg-${i}`, 'cc', 1000 + i);
          }
        })();
      } finally {
        seed.close();
      }

      const logs: LogEvent[] = [];
      transport = new WorkerThreadTransport({
        ...(workerMode === 'inline'
          ? { useInlineWorker: true }
          : { workerScriptPath: await buildDbWorkerBundle(path.join(dir, 'build')) }),
        userId: 'readonly-test',
        dbPath,
        drizzleDir,
        betterSqliteModulePath: gatedSqlitePath,
      });
      transport.on('log', (event) => logs.push(event));

      await transport.send('exec', {
        sql: `CREATE TEMP TRIGGER hold_fork_probe AFTER INSERT ON messages WHEN NEW.session_id = 'fork-child' AND NEW.client_id = 'fork-c-0'
          BEGIN
            SELECT test_fork_gate();
          END`,
      });
      await expect(transport.send('queryOne', { sql: 'SELECT title FROM sessions WHERE id = ?', params: ['src-s'] }))
        .resolves.toEqual({ title: 'Origin' });

      const newMessageIds = Array.from({ length: 500 }, (_, i) => ({ id: `fork-m-${i}`, clientId: `fork-c-${i}` }));
      let forkFinished = false;
      const forkPromise = transport.send('tx', {
        name: 'fork.session',
        args: {
          sourceSessionId: 'src-s',
          sourceClearedAt: null,
          targetCreatedAt: 2000,
          targetRowid: null,
          newSession: {
            id: 'fork-child',
            title: 'Forked',
            workingDir: '/work',
            model: 'm',
            providerId: null,
            effort: 'high',
            permissionMode: 'ask',
            status: 'active',
            sdkSessionId: null,
            totalTokenUsage: 0,
            totalCostUsd: 0,
            contextTokens: 0,
            contextWindow: 1000,
            contextWindowRuntime: null,
            fastMode: false,
            clearedAt: null,
            pinnedAt: null,
            userSendAt: 3000,
            agentKind: 'cc',
            workspaceKind: 'project',
            codexHistoryHasProductPrompt: null,
            parentSessionId: 'src-s',
            forkedAtMessageId: 'src-c-0',
            agentDeviceId: null,
            createdAt: 3000,
            updatedAt: 3000,
          },
          uuidMap: [],
          newMessageIds,
        },
      }).then((res) => {
        forkFinished = true;
        return res;
      });

      await vi.waitFor(() => expect(fs.existsSync(enteredFile)).toBe(true), { timeout: 3000 });

      const readCompletedBeforeFork = await transport.send('rawAll', {
        sql: 'select "id", "title" from "sessions" where "sessions"."id" = ? limit ?',
        params: ['src-s', 1],
      }).then((rows) => ({ rows, beforeFork: !forkFinished }));

      expect(readCompletedBeforeFork.rows).toEqual([['src-s', 'Origin']]);
      expect(readCompletedBeforeFork.beforeFork).toBe(true);

      fs.writeFileSync(releaseFile, '1');
      await expect(forkPromise).resolves.toEqual({ messageCount: 500 });
      await expect(
        transport.send('queryOne', { sql: 'SELECT id, title FROM sessions WHERE id = ?', params: ['fork-child'] }),
      ).resolves.toEqual({ id: 'fork-child', title: 'Forked' });
      expect(logs.map((event) => event.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ event: 'dbWorker.init.ok', readonly: true, journalMode: 'wal' }),
        ]),
      );
    } finally {
      try { fs.writeFileSync(releaseFile, '1'); } catch {}
      await transport?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies safe read-only SQL conservatively across Drizzle, pragma, temp, UDF, and returning queries', () => {
    expect(
      isSafeReadOnlySql('rawAll', {
        sql: 'select "id", "title", "created_at", "updated_at" from "sessions" where "sessions"."status" != \'deleted\' limit ?',
      }),
    ).toBe(true);
    expect(isSafeReadOnlySql('query', { sql: '\n  SELECT id FROM messages WHERE session_id = ?; ' })).toBe(true);
    expect(isSafeReadOnlySql('queryOne', { sql: 'SELECT COUNT(*) AS n FROM sessions' })).toBe(true);
    expect(isSafeReadOnlySql('rawGet', { sql: 'SELECT 1' })).toBe(true);

    const unsafeCases: Array<[string, string]> = [
      ['run', 'SELECT 1'],
      ['exec', 'SELECT 1'],
      ['tx', 'SELECT 1'],
      ['rawAll', 'INSERT INTO sessions (id) VALUES (?) RETURNING id'],
      ['rawGet', 'UPDATE sessions SET title = ? WHERE id = ? RETURNING id'],
      ['rawAll', 'DELETE FROM sessions WHERE id = ? RETURNING id'],
      ['query', 'WITH cte AS (SELECT 1) SELECT * FROM cte'],
      ['query', 'SELECT data_version FROM pragma_data_version'],
      ['query', 'PRAGMA table_info(sessions)'],
      ['query', 'SELECT writes FROM temp.history_session_writes WHERE session_id = ?'],
      ['query', 'SELECT * FROM "temp"."custom_table"'],
      ['query', 'SELECT * FROM `temp`.`custom_table`'],
      ['query', 'SELECT * FROM [temp].[custom_table]'],
      ['query', 'SELECT name FROM sqlite_temp_master'],
      ['query', 'SELECT depth FROM auto_review_projection_batch'],
      ['query', 'SELECT * FROM cindy_pending_message_publications'],
      ['query', 'SELECT * FROM db_slimming_targets'],
      ['query', 'SELECT * FROM db_slimming_bot_boundaries'],
      ['query', 'SELECT cjk_seg(content) FROM messages'],
      ['query', 'SELECT tool_result_diagnostics(content) FROM messages'],
      ['query', 'SELECT * FROM messages_fts WHERE messages_fts MATCH ?'],
      ['query', 'SELECT * FROM hook_group_messages_fts'],
      ['query', 'SELECT * FROM chat_messages_vec'],
      ['query', 'SELECT vec_version()'],
      ['query', 'SELECT * FROM probe_vec'],
      ['query', 'SELECT total_changes()'],
      ['query', 'SELECT changes()'],
      ['query', 'SELECT last_insert_rowid()'],
      ['query', 'SELECT 1; SELECT 2'],
      ['query', 'SELECT 1 -- comment'],
      ['query', 'SELECT /* block */ 1'],
    ];
    for (const [op, sql] of unsafeCases) {
      expect(isSafeReadOnlySql(op, { sql }), `${op}: ${sql}`).toBe(false);
    }
  });

  it('preserves linearizability behind returning writes, keeps unsafe reads on primary, and shuts down reader before closeDb', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-readonly-guard-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-readonly-guard.db');
    const enteredFile = path.join(dir, 'guard-entered.flag');
    const releaseFile = path.join(dir, 'guard-release.flag');
    const gatedSqlitePath = path.join(dir, 'gated-sqlite.cjs');
    let transport: WorkerThreadTransport | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'utf-8',
      );
      fs.writeFileSync(
        gatedSqlitePath,
        [
          "const fs = require('node:fs');",
          `const RealDatabase = require(${JSON.stringify(require.resolve('better-sqlite3'))});`,
          `const enteredFile = ${JSON.stringify(enteredFile)};`,
          `const releaseFile = ${JSON.stringify(releaseFile)};`,
          'module.exports = function GatedDatabase(filename, options) {',
          '  const db = new RealDatabase(filename, options);',
          '  if (!options || !options.readonly) {',
          "    db.function('test_fork_gate', () => {",
          "      fs.writeFileSync(enteredFile, '1');",
          '      const deadline = Date.now() + 5000;',
          '      const sab = new Int32Array(new SharedArrayBuffer(4));',
          '      while (!fs.existsSync(releaseFile) && Date.now() < deadline) {',
          '        Atomics.wait(sab, 0, 0, 10);',
          '      }',
          '      return 1;',
          '    });',
          "    db.function('primary_only_udf', () => 'primary-udf-ok');",
          '  }',
          '  return db;',
          '};',
        ].join('\n'),
        'utf-8',
      );
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const seed = new Database(dbPath);
      try {
        seed.pragma('journal_mode = WAL');
        seed.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, working_dir TEXT, project_dir TEXT, model TEXT NOT NULL,
            provider_id TEXT, effort TEXT NOT NULL, permission_mode TEXT NOT NULL, status TEXT NOT NULL,
            sdk_session_id TEXT, total_token_usage INTEGER NOT NULL, total_cost_usd REAL NOT NULL,
            context_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL, context_window_runtime INTEGER,
            fast_mode INTEGER NOT NULL, cleared_at INTEGER, pinned_at INTEGER, user_send_at INTEGER,
            agent_kind TEXT NOT NULL, workspace_kind TEXT NOT NULL, codex_history_has_product_prompt INTEGER,
            parent_session_id TEXT, forked_at_message_id TEXT, agent_device_id TEXT,
            source TEXT, extra_dirs TEXT, writable_dirs TEXT,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );
          CREATE TABLE messages (
            id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
            role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
            created_at INTEGER NOT NULL, rewind_at INTEGER
          );
          CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
        `);
        seed.prepare(
          `INSERT INTO sessions (
            id, title, working_dir, model, effort, permission_mode, status,
            total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode,
            agent_kind, workspace_kind, created_at, updated_at
          ) VALUES ('src-s', 'Origin', '/work', 'm', 'high', 'ask', 'active', 0, 0, 0, 1000, 0, 'cc', 'project', 100, 100)`,
        ).run();
        seed.prepare(
          'INSERT INTO messages (id, client_id, session_id, role, content, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run('src-m-0', 'src-c-0', 'src-s', 'assistant', 'hello', 'cc', 1000);
      } finally {
        seed.close();
      }

      transport = new WorkerThreadTransport({
        userId: 'guard-test',
        dbPath,
        drizzleDir,
        useInlineWorker: true,
        betterSqliteModulePath: gatedSqlitePath,
        readerColdSpawnMinRows: 1,
        readerIdleCloseMs: 60,
      });

      await transport.send('exec', {
        sql: `CREATE TEMP TRIGGER hold_fork_probe AFTER INSERT ON messages WHEN NEW.session_id = 'fork-child' AND NEW.client_id = 'fork-c-0'
          BEGIN
            SELECT test_fork_gate();
          END`,
      });
      await expect(transport.send('queryOne', { sql: 'SELECT title FROM sessions WHERE id = ?', params: ['src-s'] }))
        .resolves.toEqual({ title: 'Origin' });

      let forkFinished = false;
      const forkPromise = transport.send('tx', {
        name: 'fork.session',
        args: {
          sourceSessionId: 'src-s',
          sourceClearedAt: null,
          targetCreatedAt: 2000,
          targetRowid: null,
          newSession: {
            id: 'fork-child',
            title: 'Forked',
            workingDir: '/work',
            model: 'm',
            providerId: null,
            effort: 'high',
            permissionMode: 'ask',
            status: 'active',
            sdkSessionId: null,
            totalTokenUsage: 0,
            totalCostUsd: 0,
            contextTokens: 0,
            contextWindow: 1000,
            contextWindowRuntime: null,
            fastMode: false,
            clearedAt: null,
            pinnedAt: null,
            userSendAt: 3000,
            agentKind: 'cc',
            workspaceKind: 'project',
            codexHistoryHasProductPrompt: null,
            parentSessionId: 'src-s',
            forkedAtMessageId: 'src-c-0',
            agentDeviceId: null,
            createdAt: 3000,
            updatedAt: 3000,
          },
          uuidMap: [],
          newMessageIds: [{ id: 'fork-m-0', clientId: 'fork-c-0' }],
        },
      }).then((res) => {
        forkFinished = true;
        return res;
      });

      await vi.waitFor(() => expect(fs.existsSync(enteredFile)).toBe(true), { timeout: 3000 });

      const offloadedRead = await transport.send('queryOne', {
        sql: 'SELECT title FROM sessions WHERE id = ?',
        params: ['src-s'],
      }).then((row) => ({ row, beforeFork: !forkFinished }));
      expect(offloadedRead).toEqual({ row: { title: 'Origin' }, beforeFork: true });

      const primaryOnlyUdfRead = transport.send('queryOne', {
        sql: 'SELECT primary_only_udf() AS value',
      });
      const unsafePragmaRead = transport.send('queryOne', {
        sql: 'SELECT data_version FROM pragma_data_version',
      }).then((row) => ({ row, afterFork: forkFinished }));

      const returningWrite = transport.send('rawAll', {
        sql: 'UPDATE sessions SET title = ? WHERE id = ? RETURNING title',
        params: ['Updated', 'src-s'],
      });
      const readBehindReturningWrite = transport.send('queryOne', {
        sql: 'SELECT title FROM sessions WHERE id = ?',
        params: ['src-s'],
      });

      fs.writeFileSync(releaseFile, '1');
      await expect(forkPromise).resolves.toEqual({ messageCount: 1 });
      await expect(primaryOnlyUdfRead).resolves.toEqual({ value: 'primary-udf-ok' });
      await expect(unsafePragmaRead).resolves.toMatchObject({ afterFork: true });
      await expect(returningWrite).resolves.toEqual([['Updated']]);
      await expect(readBehindReturningWrite).resolves.toEqual({ title: 'Updated' });

      await vi.waitFor(async () => {
        const sample = await sampleWorkerMemory();
        expect(sample.dbWorkers).toBe(1);
      }, { timeout: 2000 });

      await expect(transport.send('closeDb')).resolves.toBeUndefined();
    } finally {
      try { fs.writeFileSync(releaseFile, '1'); } catch {}
      await transport?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['crash', 'init-failed'] as const)(
    'retries all concurrent offloaded reads on primary without killing transport when readonly worker fails (%s)',
    async (failureMode) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-readonly-crash-'));
      const workerScriptPath = path.join(dir, 'crash-ro-worker.cjs');
      fs.writeFileSync(
        workerScriptPath,
        [
          "const { parentPort, workerData } = require('node:worker_threads');",
          'if (workerData && workerData.readonly === true) {',
          failureMode === 'crash'
            ? "  parentPort.on('message', () => { process.exit(2); });"
            : "  parentPort.on('message', (req) => { parentPort.postMessage({ id: req.id, ok: false, error: { code: 'INIT_FAILED', message: 'cannot open readonly db' } }); });",
          '} else {',
          "  parentPort.postMessage({ event: 'log', payload: { level: 'info', scope: 'db-worker', payload: { event: 'dbWorker.init.ok', journalMode: 'wal' } } });",
          "  parentPort.on('message', (req) => {",
          "    if (req.op === 'closeDb') { parentPort.postMessage({ id: req.id, ok: true, result: undefined }); return; }",
          "    if (req.op === 'tx') {",
          '      const timer = setTimeout(() => {',
          '        parentPort.postMessage({ id: req.id, ok: true, result: { messageCount: 1 } });',
          '      }, 150);',
          '      timer.unref?.();',
          '      return;',
          '    }',
          "    parentPort.postMessage({ id: req.id, ok: true, result: [{ source: 'primary' }] });",
          '  });',
          '}',
        ].join('\n'),
        'utf-8',
      );
      const logs: LogEvent[] = [];
      const terminated: unknown[] = [];
      const transport = new WorkerThreadTransport({
        dbPath: path.join(dir, 'fake.db'),
        workerScriptPath,
        readerColdSpawnMinRows: 1,
      });
      transport.on('log', (event) => logs.push(event));
      transport.onTerminated((info) => terminated.push(info));
      try {
        await expect(transport.send('query', { sql: 'SELECT 1' })).resolves.toEqual([{ source: 'primary' }]);
        const forkPromise = transport.send('tx', {
          name: 'fork.session',
          args: { newMessageIds: [{ id: '1', clientId: '1' }] },
        });
        const [firstRead, secondRead] = await Promise.all([
          transport.send('query', { sql: 'SELECT 1' }),
          transport.send('query', { sql: 'SELECT 2' }),
        ]);
        expect(firstRead).toEqual([{ source: 'primary' }]);
        expect(secondRead).toEqual([{ source: 'primary' }]);
        await expect(forkPromise).resolves.toEqual({ messageCount: 1 });
        expect(terminated).toEqual([]);
        expect(logs.map((event) => event.payload)).toEqual(
          expect.arrayContaining([expect.objectContaining({ event: 'dbWorker.readonly.failed' })]),
        );
      } finally {
        await transport.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('rejects non-read ops inside a readonly worker directly via worker-side defense in depth', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-readonly-forbid-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-readonly-forbid.db');
    let readerWorker: import('node:worker_threads').Worker | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'utf-8',
      );
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const seed = new Database(dbPath);
      try {
        seed.pragma('journal_mode = WAL');
      } finally {
        seed.close();
      }
      const workerScriptPath = await buildDbWorkerBundle(path.join(dir, 'build'));
      const { Worker } = await import('node:worker_threads');
      readerWorker = new Worker(workerScriptPath, {
        workerData: {
          dbPath,
          readonly: true,
          betterSqliteModulePath: require.resolve('better-sqlite3'),
        },
      });
      const rpc = (req: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const onMsg = (msg: Record<string, unknown>) => {
            if (msg.id !== req.id) return;
            readerWorker!.off('message', onMsg);
            resolve(msg);
          };
          readerWorker!.on('message', onMsg);
          readerWorker!.postMessage(req);
        });
      await expect(rpc({ id: 1, op: 'query', args: { sql: 'SELECT name FROM worker_smoke' } })).resolves.toMatchObject({
        ok: true,
        result: [{ name: 'alice' }],
      });
      await expect(rpc({ id: 2, op: 'run', args: { sql: "INSERT INTO worker_smoke (name) VALUES ('bad')" } })).resolves.toMatchObject({
        ok: false,
        error: expect.objectContaining({ code: 'READONLY_OP_FORBIDDEN' }),
      });
      await expect(rpc({
        id: 3,
        op: 'tx',
        args: { name: 'fork.session', args: {} },
        memberAdmission: new Int32Array(new SharedArrayBuffer(4)),
      })).resolves.toMatchObject({
        ok: false,
        error: expect.objectContaining({ code: 'READONLY_OP_FORBIDDEN' }),
      });
      await expect(rpc({ id: 4, op: 'closeDb' })).resolves.toMatchObject({ ok: true });
    } finally {
      await readerWorker?.terminate();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disables read-only offload when primary mutates journal_mode away from WAL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-nonwal-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-nonwal.db');
    let transport: WorkerThreadTransport | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'utf-8',
      );
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const seed = new Database(dbPath);
      try {
        seed.pragma('journal_mode = WAL');
        seed.exec(`
          CREATE TABLE sessions (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, working_dir TEXT, project_dir TEXT, model TEXT NOT NULL,
            provider_id TEXT, effort TEXT NOT NULL, permission_mode TEXT NOT NULL, status TEXT NOT NULL,
            sdk_session_id TEXT, total_token_usage INTEGER NOT NULL, total_cost_usd REAL NOT NULL,
            context_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL, context_window_runtime INTEGER,
            fast_mode INTEGER NOT NULL, cleared_at INTEGER, pinned_at INTEGER, user_send_at INTEGER,
            agent_kind TEXT NOT NULL, workspace_kind TEXT NOT NULL, codex_history_has_product_prompt INTEGER,
            parent_session_id TEXT, forked_at_message_id TEXT, agent_device_id TEXT,
            source TEXT, extra_dirs TEXT, writable_dirs TEXT,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );
          CREATE TABLE messages (
            id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
            role TEXT NOT NULL, content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
            created_at INTEGER NOT NULL, rewind_at INTEGER
          );
        `);
        seed.prepare(
          `INSERT INTO sessions (
            id, title, working_dir, model, effort, permission_mode, status,
            total_token_usage, total_cost_usd, context_tokens, context_window, fast_mode,
            agent_kind, workspace_kind, created_at, updated_at
          ) VALUES ('src-s', 'Origin', '/work', 'm', 'high', 'ask', 'active', 0, 0, 0, 1000, 0, 'cc', 'project', 100, 100)`,
        ).run();
        seed.prepare(
          'INSERT INTO messages (id, client_id, session_id, role, content, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run('src-m-0', 'src-c-0', 'src-s', 'assistant', 'hello', 'cc', 1000);
      } finally {
        seed.close();
      }

      const logs: LogEvent[] = [];
      transport = new WorkerThreadTransport({
        userId: 'nonwal-test',
        dbPath,
        drizzleDir,
        useInlineWorker: true,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
        readerColdSpawnMinRows: 1,
      });
      transport.on('log', (event) => logs.push(event));
      await transport.send('exec', { sql: 'PRAGMA journal_mode = DELETE' });
      const forkPromise = transport.send('tx', {
        name: 'fork.session',
        args: {
          sourceSessionId: 'src-s',
          sourceClearedAt: null,
          targetCreatedAt: 2000,
          targetRowid: null,
          newSession: {
            id: 'fork-child',
            title: 'Forked',
            workingDir: '/work',
            model: 'm',
            providerId: null,
            effort: 'high',
            permissionMode: 'ask',
            status: 'active',
            sdkSessionId: null,
            totalTokenUsage: 0,
            totalCostUsd: 0,
            contextTokens: 0,
            contextWindow: 1000,
            contextWindowRuntime: null,
            fastMode: false,
            clearedAt: null,
            pinnedAt: null,
            userSendAt: 3000,
            agentKind: 'cc',
            workspaceKind: 'project',
            codexHistoryHasProductPrompt: null,
            parentSessionId: 'src-s',
            forkedAtMessageId: 'src-c-0',
            agentDeviceId: null,
            createdAt: 3000,
            updatedAt: 3000,
          },
          uuidMap: [],
          newMessageIds: [{ id: 'fork-m-0', clientId: 'fork-c-0' }],
        },
      });
      await expect(transport.send('queryOne', { sql: 'SELECT title FROM sessions WHERE id = ?', params: ['src-s'] }))
        .resolves.toEqual({ title: 'Origin' });
      await expect(forkPromise).resolves.toEqual({ messageCount: 1 });
      expect(logs.some((event) => (event.payload as { readonly?: boolean }).readonly === true)).toBe(false);
    } finally {
      await transport?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers from readonly SQLITE_CANTOPEN init failure with warn telemetry, timeout teardown, and primary crash cleanup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-readonly-lifecycle-'));
    const cantopenScript = path.join(dir, 'cantopen-worker.cjs');
    fs.writeFileSync(
      cantopenScript,
      [
        "const { parentPort, workerData } = require('node:worker_threads');",
        'if (workerData && workerData.readonly === true) {',
        "  parentPort.postMessage({ event: 'log', payload: { level: 'warn', scope: 'db-worker', payload: { event: 'dbWorker.init.failed', readonly: true, code: 'SQLITE_CANTOPEN', error: 'unable to open database file' } } });",
        "  parentPort.on('message', (req) => {",
        "    parentPort.postMessage({ id: req.id, ok: false, error: { code: 'SQLITE_CANTOPEN', message: 'unable to open database file' } });",
        '  });',
        '} else {',
        "  parentPort.postMessage({ event: 'log', payload: { level: 'info', scope: 'db-worker', payload: { event: 'dbWorker.init.ok', journalMode: 'wal' } } });",
        "  parentPort.on('message', (req) => {",
        "    if (req.op === 'closeDb') { parentPort.postMessage({ id: req.id, ok: true, result: undefined }); return; }",
        "    if (req.op === 'tx') { const t = setTimeout(() => parentPort.postMessage({ id: req.id, ok: true, result: { messageCount: 1 } }), 120); t.unref?.(); return; }",
        "    parentPort.postMessage({ id: req.id, ok: true, result: [{ source: 'primary' }] });",
        '  });',
        '}',
      ].join('\n'),
      'utf-8',
    );
    const timeoutRecoveryScript = path.join(dir, 'timeout-ro-worker.cjs');
    fs.writeFileSync(
      timeoutRecoveryScript,
      [
        "const { parentPort, workerData } = require('node:worker_threads');",
        'if (workerData && workerData.readonly === true) {',
        "  parentPort.on('message', (req) => {",
        "    if (req.op === 'closeDb') { parentPort.postMessage({ id: req.id, ok: true, result: undefined }); return; }",
        "    if (req.args && req.args.sql === 'SELECT 999') return;",
        "    parentPort.postMessage({ id: req.id, ok: true, result: [{ source: 'readonly' }] });",
        '  });',
        '} else {',
        "  parentPort.postMessage({ event: 'log', payload: { level: 'info', scope: 'db-worker', payload: { event: 'dbWorker.init.ok', journalMode: 'wal' } } });",
        "  parentPort.on('message', (req) => {",
        "    if (req.op === 'closeDb') { parentPort.postMessage({ id: req.id, ok: true, result: undefined }); return; }",
        "    if (req.op === 'tx') { const t = setTimeout(() => parentPort.postMessage({ id: req.id, ok: true, result: { messageCount: 1 } }), 60); t.unref?.(); return; }",
        "    parentPort.postMessage({ id: req.id, ok: true, result: [{ source: 'primary' }] });",
        '  });',
        '}',
      ].join('\n'),
      'utf-8',
    );

    const cantopenLogs: LogEvent[] = [];
    const cantopenTransport = new WorkerThreadTransport({
      dbPath: path.join(dir, 'missing.db'),
      workerScriptPath: cantopenScript,
      readerColdSpawnMinRows: 1,
    });
    cantopenTransport.on('log', (event) => cantopenLogs.push(event));

    try {
      await expect(cantopenTransport.send('query', { sql: 'SELECT 1' })).resolves.toEqual([{ source: 'primary' }]);
      const fork1 = cantopenTransport.send('tx', {
        name: 'fork.session',
        args: { newMessageIds: [{ id: '1', clientId: '1' }] },
      });
      await expect(cantopenTransport.send('query', { sql: 'SELECT 1' })).resolves.toEqual([{ source: 'primary' }]);
      await expect(fork1).resolves.toEqual({ messageCount: 1 });
      expect(cantopenLogs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'warn',
            payload: expect.objectContaining({ event: 'dbWorker.init.failed', readonly: true, code: 'SQLITE_CANTOPEN' }),
          }),
        ]),
      );
    } finally {
      await cantopenTransport.close();
    }

    const recoveryTransport = new WorkerThreadTransport({
      dbPath: path.join(dir, 'recover.db'),
      workerScriptPath: timeoutRecoveryScript,
      readerColdSpawnMinRows: 1,
      readerIdleCloseMs: 40,
      rpcTimeoutMs: 400,
    });
    try {
      await expect(recoveryTransport.send('query', { sql: 'SELECT 1' })).resolves.toEqual([{ source: 'primary' }]);
      const fork2 = recoveryTransport.send('tx', {
        name: 'fork.session',
        args: { newMessageIds: [{ id: '1', clientId: '1' }] },
      });
      const hangingRead = recoveryTransport.send('query', { sql: 'SELECT 999' });
      await expect(fork2).resolves.toEqual({ messageCount: 1 });
      await expect(hangingRead).rejects.toMatchObject({ code: DB_TRANSPORT_OUTCOME_UNKNOWN });

      await vi.waitFor(async () => {
        const sample = await sampleWorkerMemory();
        expect(sample.dbWorkers).toBe(1);
      }, { timeout: 2000 });

      const fork3 = recoveryTransport.send('tx', {
        name: 'fork.session',
        args: { newMessageIds: [{ id: '1', clientId: '1' }] },
      });
      await expect(recoveryTransport.send('query', { sql: 'SELECT 1' })).resolves.toEqual([{ source: 'readonly' }]);
      await expect(fork3).resolves.toEqual({ messageCount: 1 });

      await recoveryTransport.terminateForTest();
      await vi.waitFor(async () => {
        const sample = await sampleWorkerMemory();
        expect(sample.dbWorkers ?? 0).toBe(0);
      }, { timeout: 2000 });
      const closeStart = performance.now();
      await recoveryTransport.close();
      expect(performance.now() - closeStart).toBeLessThan(1000);
    } finally {
      await recoveryTransport.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
