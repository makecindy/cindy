import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { build } from 'esbuild';
import { expect, it, vi } from 'vitest';
import { createBackgroundCommandService, type BackgroundCommandStartResult } from '../background-commands.js';
import { createTestLogDir, removeTestLogDir, noopLogger } from './backgroundCommandsTestHarness.js';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.js';
import { createBackgroundCommandInbox } from '../../maker-ipc/backgroundCommandInbox.js';
import { createSchedulerQueueBridge } from '../../maker-ipc/schedulerQueueBridge.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  loadAgentInputQueueSnapshot,
  saveAgentInputQueueSnapshot,
} from '../../localDb/agentInputQueueSnapshots.js';

const mocks = vi.hoisted(() => ({ getDbClient: vi.fn() }));
vi.mock('../../localDb/client/current', () => ({
  getDbClient: mocks.getDbClient,
  getCurrentDbClientSnapshot: () => ({ client: mocks.getDbClient(), userId: 'test', clientEpoch: 1 }),
}));

const sessionId = 'crashed-background-task';

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

it.runIf(process.platform === 'win32')('kills an actual command tree on host crash and durably queues an explicitly unconfirmed release on restart', async () => {
  const logDir = await createTestLogDir();
  const databasePath = path.join(logDir, 'queue.db');
  const childScript = path.join(logDir, 'command.cjs');
  const hostScript = path.join(logDir, 'host.mjs');
  let host: ChildProcess | undefined;
  let db: Database.Database | undefined;
  let service: ReturnType<typeof createBackgroundCommandService> | undefined;
  let inbox: ReturnType<typeof createBackgroundCommandInbox> | undefined;
  let pids: number[] = [];
  try {
    await writeFile(childScript, `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      if (process.argv[2] === 'descendant') {
        fs.writeFileSync('descendant-ready', String(process.pid));
      } else {
        spawn(process.execPath, [__filename, 'descendant'], { stdio: 'ignore' });
        fs.writeFileSync('command-ready', String(process.pid));
        console.log('before-host-crash');
      }
      setInterval(() => {}, 1000);
    `);
    await build({
      entryPoints: [fileURLToPath(new URL('./fixtures/backgroundCommandsCrashHost.mts', import.meta.url))],
      outfile: hostScript,
      bundle: true,
      platform: 'node',
      format: 'esm',
      alias: { '@cindy/maker-core': path.resolve(process.cwd(), '../../packages/maker-core/src/agents/shared/desktop-input-shell.ts') },
    });
    host = fork(hostScript,
      [logDir, `${JSON.stringify(process.execPath)} ${JSON.stringify(childScript)}`],
      { execArgv: [] });
    const hostExited = once(host, 'exit');
    const started = await Promise.race([
      once(host, 'message').then(([message]) => message as BackgroundCommandStartResult),
      hostExited.then(([code]) => { throw new Error(`Fixture host exited before starting: ${code}`); }),
    ]);
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.message);
    const metaPath = `${started.logPath}.meta.json`;
    await vi.waitFor(async () => {
      pids = [started.pid!, Number(await readFile(path.join(logDir, 'command-ready'), 'utf8')),
        Number(await readFile(path.join(logDir, 'descendant-ready'), 'utf8'))];
      expect(pids.every(processAlive)).toBe(true);
      expect(await readFile(started.logPath, 'utf8')).toContain('before-host-crash');
      await expect(access(metaPath)).resolves.toBeUndefined();
    }, { timeout: 10_000 });

    expect(host.kill('SIGKILL')).toBe(true);
    await hostExited;
    await vi.waitFor(() => expect(pids.filter(processAlive)).toEqual([]), { timeout: 15_000 });

    db = new Database(databasePath);
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, status TEXT DEFAULT 'active');
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));
      INSERT INTO sessions (id) VALUES ('${sessionId}');`);
    db.exec(await readFile(new URL('../../../../drizzle/0183_task_inbox_ingress.sql', import.meta.url), 'utf8'));
    db.exec("CREATE TRIGGER fail_save BEFORE INSERT ON agent_input_queue_snapshots BEGIN SELECT RAISE(FAIL, 'snapshot temporarily unavailable'); END");
    const conn = db;
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(conn),
      query: async (sql: string, params: unknown[] = []) => conn.prepare(sql).all(...params),
      queryOne: async (sql: string, params: unknown[] = []) => conn.prepare(sql).get(...params),
      exec: async (sql: string, params: unknown[] = [], preSend?: () => void) => { preSend?.(); return conn.prepare(sql).run(...params); },
    });
    const coordinator = new AgentInputCoordinator({
      isTurnRunning: () => true,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'pi',
      getSdkSessionId: async () => undefined,
      mayStartQueuedDispatch: () => false,
      sendToAgent: vi.fn(async () => { throw new Error('unexpected dispatch'); }),
      steerToAgent: vi.fn(async () => {}),
      abortSession: vi.fn(async () => {}),
      closeSessionForRebuild: vi.fn(async () => {}),
      createUserMessage: vi.fn(async () => { throw new Error('unexpected history write'); }),
      touchUserSend: vi.fn(async () => { throw new Error('unexpected touch'); }),
      emitProjection: () => {},
      loadQueueSnapshot: loadAgentInputQueueSnapshot,
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
    });
    const queue = createSchedulerQueueBridge({
      coordinator,
      isSessionBusy: () => true,
      getSessionMeta: async () => ({}),
      getSessionRowSnapshot: async () => ({
        status: 'active', title: null, userSendAt: null, workingDir: logDir, workspaceKind: null, providerId: null,
      }),
      createId: () => 'crash-report',
      enqueue: async req => {
        const settings = { model: 'test', effort: 'medium', permissionMode: 'default', workingDir: logDir };
        coordinator.enqueue(req.targetSessionId, {
          ...settings,
          clientId: req.clientId,
          text: req.message,
          persistedContent: req.persistedContent,
          chatMessage: { clientId: req.clientId, role: 'user', content: req.persistedContent },
          createOpts: { agentKind: 'pi', ...settings },
          origin: req.origin,
        });
      },
    });
    inbox = createBackgroundCommandInbox({ authority: 'test', assertCurrent: () => {}, restoreArchived: async () => {},
      enqueue: queue.enqueuePrompt, persist: async session => {
        coordinator.retryQueueSnapshotPersistence(session);
        await awaitAgentInputQueueSnapshotPersistence(session);
      }, log: noopLogger,
    });
    service = createBackgroundCommandService({
      resolveLogDir: () => logDir,
      enqueueReport: inbox.retain,
      logger: noopLogger,
      reportRetryDelayMs: 50,
      reportRetryMaxDelayMs: 100,
    });
    await vi.waitFor(() => expect(service?.getStatusSnapshot().pendingReports).toMatchObject([
      { runId: started.runId, state: 'failed' },
    ]), { timeout: 15_000 });
    await expect(access(metaPath)).resolves.toBeUndefined();
    expect(await loadAgentInputQueueSnapshot(sessionId)).toEqual([]);
    db.exec('DROP TRIGGER fail_save');
    await vi.waitFor(async () => {
      await expect(access(metaPath)).rejects.toThrow();
      expect(await loadAgentInputQueueSnapshot(sessionId)).toHaveLength(1);
    }, { timeout: 15_000 });
    expect(service.runningCount()).toBe(0);
    inbox.close();
    db.close();
    db = new Database(databasePath);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(db) });
    const [report] = await loadAgentInputQueueSnapshot(sessionId);
    expect(report.origin).toMatchObject({ kind: 'scheduler', scheduleId: `bgcmd:${started.runId}` });
    expect(report.text).toContain('后台命令观察中断');
    expect(report.text).toContain('进程树终止未确认');
    expect(report.text).toContain('before-host-crash');
    expect(report.text).not.toContain('完整日志：');
    expect(report.persistedContent).toContain('资源释放未确认');
    expect(pids.filter(processAlive)).toEqual([]);
  } finally {
    if (host && host.exitCode === null && host.signalCode === null) {
      const exited = once(host, 'exit');
      host.kill('SIGKILL');
      await exited;
    }
    for (const pid of pids) if (processAlive(pid)) process.kill(pid, 'SIGKILL');
    await service?.dispose();
    inbox?.close();
    db?.close();
    await removeTestLogDir(logDir);
  }
}, 60_000);
