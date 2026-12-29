import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from '../../interfaces/logger.js';

const { MockTransport, createdBinaryPaths, createdTransports } = vi.hoisted(() => {
  type LineHandler = (line: string) => void;
  type StderrHandler = (line: string) => void;
  type CloseHandler = (info: { reason: string }) => void;

  class MockTransport {
    closed = false;
    private readonly lineHandlers = new Set<LineHandler>();
    private readonly stderrHandlers = new Set<StderrHandler>();
    private readonly closeHandlers = new Set<CloseHandler>();

    constructor(readonly binaryPath: string | undefined) {}

    async writeLine(line: string): Promise<void> {
      const req = JSON.parse(line) as { id?: number | string; method?: string };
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
      if (req.method === 'model/list') {
        const models = this.binaryPath?.includes('0.177.1')
          ? [{ id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' }]
          : [{ id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'GPT-5.4' }];
        this.emitLine({ id: req.id, result: { data: models, nextCursor: null } });
        return;
      }
      if (req.method === 'thread/start') {
        this.emitLine({
          id: req.id,
          result: {
            thread: { id: 'thread-1' },
            model: 'gpt-5.4',
            modelProvider: 'openai',
            cwd: '/repo',
          },
        });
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

    async close(reason = 'mock close'): Promise<void> {
      if (this.closed) return;
      this.closed = true;
      for (const handler of this.closeHandlers) handler({ reason });
    }

    private emitLine(message: unknown): void {
      const payload = JSON.stringify(message);
      queueMicrotask(() => {
        for (const handler of this.lineHandlers) handler(payload);
      });
    }
  }

  const createdBinaryPaths: Array<string | undefined> = [];
  const createdTransports: MockTransport[] = [];
  return { MockTransport, createdBinaryPaths, createdTransports };
});

vi.mock('./app-server/stdioTransport.js', () => ({
  createStdioTransport: (opts: {
    binaryPath?: string;
    onProcessSpawned?: (pid: number, child: ChildProcessWithoutNullStreams) => void;
  }) => {
    createdBinaryPaths.push(opts.binaryPath);
    const pid = 9_000 + createdBinaryPaths.length;
    opts.onProcessSpawned?.(pid, { pid } as ChildProcessWithoutNullStreams);
    const transport = new MockTransport(opts.binaryPath);
    createdTransports.push(transport);
    return transport;
  },
}));

import { CodexAgent } from './index.js';

const logger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child: () => logger,
};

describe('CodexAgent control-plane binary hot reload', () => {
  beforeEach(() => {
    createdBinaryPaths.length = 0;
    createdTransports.length = 0;
  });

  it('recycles a cached control-plane host when binaryPath changes and queries models from the new binary', async () => {
    let activeBinaryPath = '/userData/codex-package/0.175.0/bin/codex';
    const syncedBatches: string[][] = [];

    const agent = new CodexAgent({
      get binaryPath() {
        return activeBinaryPath;
      },
      logger,
      runtimeConfig: {},
      onCodexLocalModelsListed: (models) => {
        syncedBatches.push(models.map((item) => item.id));
      },
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
    });

    try {
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(createdBinaryPaths).toEqual(['/userData/codex-package/0.175.0/bin/codex']);
      expect(syncedBatches).toEqual([['gpt-5.4']]);

      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(createdBinaryPaths).toEqual(['/userData/codex-package/0.175.0/bin/codex']);

      activeBinaryPath = '/userData/codex-package/0.177.1/bin/codex';
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(createdBinaryPaths).toEqual([
        '/userData/codex-package/0.175.0/bin/codex',
        '/userData/codex-package/0.177.1/bin/codex',
      ]);
      expect(createdTransports[0]?.closed).toBe(true);
      expect(createdTransports[1]?.closed).toBe(false);
      expect(syncedBatches).toEqual([['gpt-5.4'], ['gpt-5.4'], ['gpt-6.3-astra']]);
    } finally {
      await agent.dispose();
    }
  });

  it('keeps an active task host running while recycling the control-plane host for a hot-updated binary', async () => {
    let activeBinaryPath = '/userData/codex-package/0.175.0/bin/codex';

    const agent = new CodexAgent({
      get binaryPath() {
        return activeBinaryPath;
      },
      logger,
      runtimeConfig: {},
      onCodexLocalModelsListed: () => {},
      auth: {
        getState: async () => ({ authenticated: true }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
    });

    try {
      const handle = await agent.startSession({
        sessionId: 'sess-task-1',
        providerId: 'openai',
        model: 'gpt-5.4',
        workingDir: '/repo',
      });
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      const taskTransport = createdTransports[0];
      const oldControlPlaneTransport = createdTransports[1];
      expect(taskTransport?.closed).toBe(false);
      expect(oldControlPlaneTransport?.closed).toBe(false);

      activeBinaryPath = '/userData/codex-package/0.177.1/bin/codex';
      await expect(agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).resolves.toBe(true);
      expect(taskTransport?.closed).toBe(false);
      expect(oldControlPlaneTransport?.closed).toBe(true);
      expect(createdTransports[2]?.binaryPath).toBe('/userData/codex-package/0.177.1/bin/codex');
      await handle.close();
    } finally {
      await agent.dispose();
    }
  });
});
