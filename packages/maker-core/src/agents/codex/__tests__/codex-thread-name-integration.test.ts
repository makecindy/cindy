import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';

const { MockCodexTransport, createdTransports, control } = vi.hoisted(() => {
  type LineHandler = (line: string) => void;
  type StderrHandler = (line: string) => void;
  type CloseHandler = (info: { reason: string }) => void;

  const control = {
    resumeThreadNames: new Map<string, string>(),
    failNameSetError: null as { code: number; message: string } | null,
    onThreadStart: null as (() => Promise<void> | void) | null,
  };

  class MockCodexTransport {
    static threadSeq = 1;
    readonly requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
    closed = false;

    private readonly lineHandlers = new Set<LineHandler>();
    private readonly stderrHandlers = new Set<StderrHandler>();
    private readonly closeHandlers = new Set<CloseHandler>();

    async writeLine(line: string): Promise<void> {
      const req = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      if (req.method) this.requests.push({ method: req.method, params: req.params });
      if (req.id === undefined) return;
      if (req.method === 'initialize') {
        this.emitLine({
          id: req.id,
          result: {
            userAgent: 'mock-codex',
            codexHome: '/tmp/mock-codex-home',
            platformOs: 'macos',
            defaultModel: 'gpt-5.4',
            logFile: '/tmp/mock-codex.log',
          },
        });
        return;
      }
      if (req.method === 'thread/start') {
        await control.onThreadStart?.();
        this.emitLine({
          id: req.id,
          result: {
            thread: { id: `01900000-0000-7000-8000-00000000000${MockCodexTransport.threadSeq++}` },
            model: 'gpt-5.4',
            modelProvider: 'openai',
            cwd: '/repo',
          },
        });
        return;
      }
      if (req.method === 'thread/resume') {
        const requestedId = typeof req.params?.threadId === 'string'
          ? req.params.threadId
          : `01900000-0000-7000-8000-00000000000${MockCodexTransport.threadSeq++}`;
        const existingName = control.resumeThreadNames.get(requestedId);
        this.emitLine({
          id: req.id,
          result: {
            thread: {
              id: requestedId,
              ...(existingName !== undefined ? { name: existingName } : {}),
            },
            model: 'gpt-5.4',
            modelProvider: 'openai',
            cwd: '/repo',
          },
        });
        return;
      }
      if (req.method === 'thread/name/set') {
        if (control.failNameSetError) {
          this.emitLine({ id: req.id, error: control.failNameSetError });
          return;
        }
        const tid = typeof req.params?.threadId === 'string' ? req.params.threadId : '';
        const name = typeof req.params?.name === 'string' ? req.params.name : '';
        if (tid && name) control.resumeThreadNames.set(tid, name);
        this.emitLine({ id: req.id, result: {} });
        return;
      }
      if (req.method === 'thread/unsubscribe') {
        this.emitLine({ id: req.id, result: { status: 'unsubscribed' } });
        return;
      }
      if (req.method === 'skills/list') {
        this.emitLine({ id: req.id, result: { data: [] } });
        return;
      }
      if (req.method === 'model/list') {
        this.emitLine({ id: req.id, result: { data: [], nextCursor: null } });
        return;
      }
      if (req.method === 'mcpServerStatus/list') {
        this.emitLine({ id: req.id, result: { data: [], nextCursor: null } });
        return;
      }
      if (req.method === 'config/read') {
        this.emitLine({ id: req.id, result: { config: { cli_auth_credentials_store: 'file' } } });
        return;
      }
      this.emitLine({ id: req.id, result: {} });
    }

    onLine(handler: LineHandler): () => void {
      this.lineHandlers.add(handler);
      return () => this.lineHandlers.delete(handler);
    }

    onStderr(handler: StderrHandler): () => void {
      this.stderrHandlers.add(handler);
      return () => this.stderrHandlers.delete(handler);
    }

    onClose(handler: CloseHandler): () => void {
      this.closeHandlers.add(handler);
      return () => this.closeHandlers.delete(handler);
    }

    async close(reason = 'mock-close'): Promise<void> {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this.closeHandlers) handler({ reason });
    }

    private emitLine(message: unknown): void {
      const line = JSON.stringify(message);
      queueMicrotask(() => {
        for (const handler of this.lineHandlers) handler(line);
      });
    }
  }

  const createdTransports: MockCodexTransport[] = [];
  return { MockCodexTransport, createdTransports, control };
});

vi.mock('../app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: {
    onProcessSpawned?: (pid: number, child: ChildProcessWithoutNullStreams) => void | (() => void);
  }) => {
    const pid = 9_000 + createdTransports.length;
    opts.onProcessSpawned?.(pid, { pid } as ChildProcessWithoutNullStreams);
    const transport = new MockCodexTransport();
    createdTransports.push(transport);
    return transport;
  },
}));

import { CodexAgent } from '../index.js';

const tempDirs: string[] = [];

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() { return logger; },
  };
  return logger;
}

function createAuth(home: string): AuthAdapter {
  return {
    async getState() { return { authenticated: true }; },
    async triggerLogin() { return { authenticated: true }; },
    async logout() {},
    async getAuthEnv() { return { CODEX_HOME: home, OPENAI_API_KEY: 'sk-test' }; },
  };
}

function nameSetCalls() {
  return createdTransports.flatMap((t) =>
    t.requests.filter((r) => r.method === 'thread/name/set').map((r) => r.params),
  );
}

beforeEach(() => {
  createdTransports.length = 0;
  MockCodexTransport.threadSeq = 1;
  control.resumeThreadNames.clear();
  control.failNameSetError = null;
  control.onThreadStart = null;
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe('CodexAgent thread/name/set integration (#16538)', () => {
  it('syncs latest non-empty title on thread/start, dedupes live renames, and converges concurrent rename during thread/start', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-thread-name-'));
    tempDirs.push(root);
    let latestTitle = 'Initial Task';
    control.onThreadStart = () => {
      latestTitle = 'Renamed During Start';
    };

    const agent = new CodexAgent({
      auth: createAuth(root),
      logger: createNoopLogger(),
      runtimeConfig: {},
      binaryPath: process.execPath,
    });

    try {
      const handle = await agent.startSession({
        sessionId: 'sess-1',
        workingDir: root,
        model: 'gpt-5.4',
        sessionTitle: 'Initial Task',
        readSessionTitle: async () => latestTitle,
      });

      expect(nameSetCalls()).toEqual([
        { threadId: handle.id, name: 'Renamed During Start' },
      ]);

      await handle.syncTitle?.('Renamed During Start');
      await handle.syncTitle?.('   ');
      await handle.syncTitle?.('Live Renamed Task');
      await handle.syncTitle?.('Live Renamed Task');

      expect(nameSetCalls()).toEqual([
        { threadId: handle.id, name: 'Renamed During Start' },
        { threadId: handle.id, name: 'Live Renamed Task' },
      ]);

      await handle.close();
      await handle.syncTitle?.('After Close Should Be Ignored');
      expect(nameSetCalls()).toHaveLength(2);
    } finally {
      await agent.dispose();
    }
  });

  it('skips thread/name/set on thread/resume when native name already matches and updates when renamed while closed', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-thread-name-resume-'));
    tempDirs.push(root);
    const threadId = '01900000-0000-7000-8000-000000000099';
    control.resumeThreadNames.set(threadId, 'Already Synced');

    const agent = new CodexAgent({
      auth: createAuth(root),
      logger: createNoopLogger(),
      runtimeConfig: {},
      binaryPath: process.execPath,
    });

    try {
      const unchanged = await agent.startSession({
        sessionId: 'sess-resume',
        workingDir: root,
        model: 'gpt-5.4',
        resumeSessionId: threadId,
        readSessionTitle: async () => 'Already Synced',
      });
      expect(nameSetCalls()).toEqual([]);
      await unchanged.close();

      const renamed = await agent.startSession({
        sessionId: 'sess-resume',
        workingDir: root,
        model: 'gpt-5.4',
        resumeSessionId: threadId,
        readSessionTitle: async () => 'Renamed Offline',
      });
      expect(nameSetCalls()).toEqual([{ threadId, name: 'Renamed Offline' }]);
      await renamed.close();
    } finally {
      await agent.dispose();
    }
  });

  it('swallows unsupported/failing thread/name/set errors without failing thread/start or subsequent title sync', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-thread-name-err-'));
    tempDirs.push(root);
    control.failNameSetError = { code: -32601, message: 'Method not found: thread/name/set' };

    const agent = new CodexAgent({
      auth: createAuth(root),
      logger: createNoopLogger(),
      runtimeConfig: {},
      binaryPath: process.execPath,
    });

    try {
      const handle = await agent.startSession({
        sessionId: 'sess-old-codex',
        workingDir: root,
        model: 'gpt-5.4',
        sessionTitle: 'Old Binary Task',
      });
      expect(handle.id).toBeTruthy();
      expect(nameSetCalls()).toHaveLength(1);

      await expect(handle.syncTitle?.('Second Title')).resolves.toBeUndefined();
      expect(nameSetCalls()).toHaveLength(1);

      const siblingHandle = await agent.startSession({
        sessionId: 'sess-old-codex-2',
        workingDir: root,
        model: 'gpt-5.4',
        sessionTitle: 'Sibling Same Process Task',
      });
      expect(siblingHandle.id).toBeTruthy();
      expect(createdTransports).toHaveLength(1);
      expect(nameSetCalls()).toHaveLength(1);

      await handle.close();
      await siblingHandle.close();

      const reopenedHandle = await agent.startSession({
        sessionId: 'sess-old-codex-3',
        workingDir: root,
        model: 'gpt-5.4',
        sessionTitle: 'Reopened Same Process Task',
      });
      expect(reopenedHandle.id).toBeTruthy();
      expect(createdTransports).toHaveLength(1);
      expect(nameSetCalls()).toHaveLength(1);
      await reopenedHandle.close();

      control.failNameSetError = null;
      await createdTransports[0]!.close('mock-restart');
      const restartedHandle = await agent.startSession({
        sessionId: 'sess-new-codex',
        workingDir: root,
        model: 'gpt-5.4',
        sessionTitle: 'After App Server Restart',
      });
      expect(createdTransports).toHaveLength(2);
      expect(nameSetCalls()).toEqual([
        { threadId: handle.id, name: 'Old Binary Task' },
        { threadId: restartedHandle.id, name: 'After App Server Restart' },
      ]);
      await restartedHandle.close();
    } finally {
      await agent.dispose();
    }
  });

  it('emits zero thread/name/set RPCs when session title is empty or omitted', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-thread-name-empty-'));
    tempDirs.push(root);

    const agent = new CodexAgent({
      auth: createAuth(root),
      logger: createNoopLogger(),
      runtimeConfig: {},
      binaryPath: process.execPath,
    });

    try {
      const handle = await agent.startSession({
        sessionId: 'sess-empty',
        workingDir: root,
        model: 'gpt-5.4',
        sessionTitle: '   ',
      });
      expect(nameSetCalls()).toEqual([]);
      await handle.close();
    } finally {
      await agent.dispose();
    }
  });
});
