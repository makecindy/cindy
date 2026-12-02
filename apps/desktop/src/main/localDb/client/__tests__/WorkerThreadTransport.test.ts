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
import { WorkerThreadTransport } from '../WorkerThreadTransport.js';

describe('WorkerThreadTransport', () => {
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

  // Standard: a label write could still commit if its plugin was stopped while
  // the worker was busy. One in-flight read and one queued write exercise the
  // real admission queue and check the resulting database contents.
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

  it('counts queue wait against the RPC timeout budget and correlates late replies', async () => {
    const transport = new WorkerThreadTransport({
      useInlineWorker: true,
      maxInFlightRpcs: 1,
      maxQueuedRpcs: 1,
      // Leave enough startup/scheduling headroom for Windows worker threads;
      // the assertion below still verifies that queue wait consumes the
      // request's total budget.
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
      // #12828: an already-posted, late response used to lose its timing
      // when this same budget check removed the pending request.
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

  it('records the share import watermark in the inline worker fallback', async () => {
    // 默认热路径（dbWorker）与 inproc 回滚口是两份同名实现：任一份漏写水印，
    // 分享导入的外机旧消息就会被归属追溯当成本机执行证据 → 授权停止/删除无关的本机任务。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-db-worker-share-'));
    const drizzleDir = path.join(dir, 'drizzle');
    const dbPath = path.join(dir, 'xdt-share.db');
    let transport: WorkerThreadTransport | undefined;
    try {
      fs.mkdirSync(drizzleDir);
      fs.writeFileSync(
        path.join(drizzleDir, '0000_init.sql'),
        'CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
        'utf8',
      );
      createMigratedSmokeDb(dbPath);
      const Database = (await import('better-sqlite3')).default;
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, working_dir TEXT, workspace_kind TEXT NOT NULL,
          worktree_path TEXT, model TEXT NOT NULL, effort TEXT NOT NULL, permission_mode TEXT NOT NULL,
          provider_id TEXT, status TEXT NOT NULL, sdk_session_id TEXT, total_token_usage INTEGER NOT NULL,
          total_cost_usd REAL NOT NULL, context_tokens INTEGER NOT NULL, context_window INTEGER NOT NULL,
          fast_mode INTEGER NOT NULL, plan_mode_enabled INTEGER NOT NULL, agent_kind TEXT NOT NULL,
          orca_role TEXT, source TEXT NOT NULL, extra_dirs TEXT NOT NULL,
          codex_history_has_product_prompt INTEGER, cleared_at INTEGER, user_send_at INTEGER,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
          content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
          created_at INTEGER NOT NULL, rewind_at INTEGER
        );
        CREATE TABLE session_imports (
          session_id TEXT PRIMARY KEY, source TEXT NOT NULL, source_session_id TEXT NOT NULL,
          source_fingerprint TEXT, source_version TEXT, mode TEXT NOT NULL, status TEXT NOT NULL,
          issue TEXT, original_cwd TEXT, request_id TEXT, imported_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
      `);
      db.close();
      transport = new WorkerThreadTransport({
        useInlineWorker: true,
        dbPath,
        drizzleDir,
        betterSqliteModulePath: require.resolve('better-sqlite3'),
      });
      await transport.send('tx', {
        name: 'session.importShare',
        args: {
        session: {
          id: 'share-session-1',
          title: '分享来的会话',
          workingDir: '/Users/b/proj',
          workspaceKind: 'project',
          worktreePath: null,
          model: 'claude-sonnet-4-6',
          effort: 'high',
          permissionMode: 'ask',
          providerId: null,
          status: 'active',
          sdkSessionId: 'sdk-abc',
          totalTokenUsage: 0,
          totalCostUsd: 0,
          contextTokens: 0,
          contextWindow: 200000,
          fastMode: false,
          planModeEnabled: false,
          agentKind: 'cc',
          source: 'shared',
          extraDirs: '[]',
          codexHistoryHasProductPrompt: null,
          clearedAt: null,
          userSendAt: null,
          createdAt: 1700000000000,
          updatedAt: 1700000000000,
        },
        messages: [],
        },
      });
      const watermark = await transport.send('query', {
        sql: 'SELECT source, source_session_id FROM session_imports WHERE session_id = ?',
        params: ['share-session-1'],
      });
      expect(watermark).toEqual([{ source: 'cshare', source_session_id: 'share-session-1' }]);
    } finally {
      if (transport) await transport.close();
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
});
